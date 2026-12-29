import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { copyDatabaseForContext } from '../../src/migration/copy-database.js';
import {
  authorityReceiptPath,
  readAuthorityReceipt,
} from '../../src/runtime/authority-receipt.js';
import {
  resolveContextRuntimeConfig,
  type ContextRuntimeConfig,
} from '../../src/runtime/config.js';
import {
  cutoverLaunchdAgent,
  installLaunchdAgent,
  recoverLaunchdAuthority,
  rollbackLaunchdCutover,
} from '../../src/runtime/launchd.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';

vi.mock('node:child_process', async (importOriginal) => {
  const { fakeLaunchd: launchd } = await import('../fixtures/fake-launchd.js');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawnSync: launchd.spawnSync,
  };
});

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  const { fakeLaunchd: launchd } = await import('../fixtures/fake-launchd.js');
  return { ...os, homedir: () => launchd.home };
});

// The package and its promotion receipt are verified by their own tests; here
// every artifact the commands are given is the reviewed one.
vi.mock('../../src/runtime/promotion-receipt.js', async () => {
  const { fakeLaunchd: launchd } = await import('../fixtures/fake-launchd.js');
  const { join: joinPath } = await import('node:path');
  const { realpathSync: realpath } = await import('node:fs');
  const { ECHO_CONTEXT_VERSION } = await import('../../src/version.js');
  return {
    verifyPromotionReceipt: (input: {
      expectedArtifactDigest: string;
      expectedPromotionReceiptDigest: string;
    }) => ({
      receipt: {
        version: ECHO_CONTEXT_VERSION,
        artifactDigest: input.expectedArtifactDigest,
        nodeExecutable: realpath(process.execPath),
        sourceCommit: 'c'.repeat(40),
        packageRoot: launchd.home,
      },
      receiptPath: joinPath(launchd.home, 'promotion-receipt.json'),
      receiptDigest: input.expectedPromotionReceiptDigest,
      installedTree: { digest: 'd'.repeat(64) },
    }),
  };
});

const OLD = 'test.echo.context.old';
const NEW = 'test.echo.context.new';
const ARTIFACT = {
  expectedArtifactDigest: 'a'.repeat(64),
  expectedPromotionReceiptDigest: 'b'.repeat(64),
};
/** Every wait in the commands is bounded by this, so a refusal is quick. */
const DEADLINE_MS = 2_500;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function eventually(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('install, cutover, rollback and recover against a scratch home', () => {
  let home: string;
  let cliPath: string;
  let oldConfig: ContextRuntimeConfig;
  let newConfig: ContextRuntimeConfig;

  beforeEach(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'echo-context-launchd-')));
    await fakeLaunchd.reset(home);
    cliPath = join(home, 'cli.js');
    writeFileSync(cliPath, '');
    writeFileSync(join(home, 'promotion-receipt.json'), '{}');
    const port = await freePort();
    const configFor = (name: string): ContextRuntimeConfig =>
      resolveContextRuntimeConfig({
        ECHO_CONTEXT_HOME: join(home, name),
        ECHO_CONTEXT_PORT: String(port),
        ECHO_CONTEXT_CAPTURE_CODEX: 'false',
        ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
      });
    oldConfig = configFor('old-home');
    newConfig = configFor('new-home');

    // The old version's database, and the copy `migrate` makes for the new.
    const seed = join(home, 'seed.db');
    const store = new SqliteStorage(seed);
    await store.append({
      source: 'fs:/tmp/session.jsonl',
      timestamp: '2026-07-20T12:00:00.000Z',
      content: 'USER: hi\n\nASSISTANT: hello',
    });
    store.close();
    mkdirSync(oldConfig.dataDir, { recursive: true });
    await copyDatabaseForContext(seed, oldConfig.dbPath);
    await copyDatabaseForContext(oldConfig.dbPath, newConfig.dbPath);
  });

  afterEach(async () => {
    await fakeLaunchd.powerOff();
    rmSync(home, { recursive: true, force: true });
  });

  function installOld(): Promise<unknown> {
    return installLaunchdAgent({
      ...ARTIFACT,
      cliPath,
      config: oldConfig,
      label: OLD,
      healthTimeoutMs: DEADLINE_MS,
    });
  }

  function cutover(): Promise<unknown> {
    return cutoverLaunchdAgent({
      ...ARTIFACT,
      cliPath,
      config: newConfig,
      label: NEW,
      legacyLabel: OLD,
      legacyDbPath: oldConfig.dbPath,
      healthTimeoutMs: DEADLINE_MS,
    });
  }

  function recover(): ReturnType<typeof recoverLaunchdAuthority> {
    return recoverLaunchdAuthority({
      ...ARTIFACT,
      cliPath,
      config: newConfig,
      healthTimeoutMs: DEADLINE_MS,
    });
  }

  /** Rewrite the receipt's database digests as beta.11 wrote them, under a
   * device number the disk no longer has. */
  function backdateReceiptDigests(): void {
    const path = authorityReceiptPath(newConfig.home);
    const receipt = JSON.parse(readFileSync(path, 'utf8')) as {
      legacyDb: { path: string; identityDigest: string };
      nextDbBefore: { path: string; identityDigest: string };
    };
    for (const database of [receipt.legacyDb, receipt.nextDbBefore]) {
      const stat = statSync(database.path);
      database.identityDigest = createHash('sha256')
        .update(`${realpathSync(database.path)}\0${stat.dev + 4}\0${stat.ino}`)
        .digest('hex');
    }
    writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
  }

  it('installs an agent and waits for its exact health', async () => {
    await installOld();
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  });

  it('leaves one agent able to start after a cutover, and the other one after a rollback', async () => {
    await installOld();
    await cutover();
    expect(readAuthorityReceipt(newConfig.home).status).toBe('active_next');
    expect(fakeLaunchd.running()).toEqual([NEW]);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([NEW]);
    expect(fakeLaunchd.isHealthy(NEW)).toBe(true);

    // A reboot may also have renumbered the disk since the receipt was written.
    backdateReceiptDigests();
    const rolledBack = await rollbackLaunchdCutover({
      ...ARTIFACT,
      cliPath,
      config: newConfig,
      nextLabel: NEW,
      legacyLabel: OLD,
      healthTimeoutMs: DEADLINE_MS,
    });
    expect(rolledBack).toMatchObject({ legacyLabel: OLD, stateDiverged: false });
    expect(readAuthorityReceipt(newConfig.home).status).toBe('rolled_back');
    expect(fakeLaunchd.running()).toEqual([OLD]);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  }, 60_000);

  it('recovers a cutover that died after the new service had started', async () => {
    await installOld();
    await cutover();
    // What a cutover killed before its last write leaves: the old service
    // stopped and disabled, the new one running, the receipt one step behind.
    const path = authorityReceiptPath(newConfig.home);
    writeFileSync(
      path,
      JSON.stringify({ ...readAuthorityReceipt(newConfig.home), status: 'legacy_stopped' }),
    );
    expect(fakeLaunchd.running()).toEqual([NEW]);

    expect(await recover()).toMatchObject({
      status: 'cutover_failed',
      acceptedAuthority: 'legacy',
    });
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
  }, 60_000);

  it('recovers onto an old service that was slow to come back, however often recover is run', async () => {
    await installOld();
    // The new version never becomes healthy, and the old one, restarted by
    // the fail-back, needs longer than the deadline.
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 3 * DEADLINE_MS });
    await expect(cutover()).rejects.toThrow(/legacy restoration failed/);
    expect(readAuthorityReceipt(newConfig.home).status).toBe('cutover_ambiguous');
    expect(fakeLaunchd.running()).toEqual([OLD]);

    // Too early: a clear refusal that leaves the old service running.
    await expect(recover()).rejects.toThrow(/did not remain running and reachable/);
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(readAuthorityReceipt(newConfig.home).status).toBe('cutover_ambiguous');

    await eventually(() => fakeLaunchd.isHealthy(OLD));
    for (let run = 0; run < 2; run += 1) {
      expect(await recover()).toMatchObject({
        status: 'cutover_failed',
        acceptedAuthority: 'legacy',
      });
      expect(fakeLaunchd.running()).toEqual([OLD]);
      expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
    }

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
  }, 90_000);

  it('recovers after the operator stopped the old service by hand', async () => {
    await installOld();
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 3 * DEADLINE_MS });
    await expect(cutover()).rejects.toThrow(/legacy restoration failed/);
    backdateReceiptDigests();
    fakeLaunchd.bootout(OLD);
    expect(fakeLaunchd.running()).toEqual([]);

    // The old service is started again and is still starting at the deadline.
    await expect(recover()).rejects.toThrow(/did not remain running and reachable/);
    expect(fakeLaunchd.running()).toEqual([OLD]);

    await eventually(() => fakeLaunchd.isHealthy(OLD));
    expect(await recover()).toMatchObject({
      status: 'cutover_failed',
      acceptedAuthority: 'legacy',
    });
    expect(fakeLaunchd.running()).toEqual([OLD]);
  }, 90_000);
});
