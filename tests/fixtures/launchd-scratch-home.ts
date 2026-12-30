import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import { copyDatabaseForContext } from '../../src/migration/copy-database.js';
import { authorityReceiptPath } from '../../src/runtime/authority-receipt.js';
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
import { restoreLaunchdAgent, upgradeLaunchdAgent } from '../../src/runtime/upgrade.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { leaveUnmergedLog } from './database-files.js';
import { fakeLaunchd } from './fake-launchd.js';

vi.mock('node:child_process', async (importOriginal) => {
  const { fakeLaunchd: launchd } = await import('./fake-launchd.js');
  return {
    ...(await importOriginal<typeof import('node:child_process')>()),
    spawnSync: launchd.spawnSync,
  };
});

vi.mock('node:os', async (importOriginal) => {
  const os = await importOriginal<typeof import('node:os')>();
  const { fakeLaunchd: launchd } = await import('./fake-launchd.js');
  return { ...os, homedir: () => launchd.home };
});

// The package and its promotion receipt are verified by their own tests; here
// every artifact the commands are given is the reviewed one.
vi.mock('../../src/runtime/promotion-receipt.js', async () => {
  const { fakeLaunchd: launchd } = await import('./fake-launchd.js');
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

// Every plist and receipt write is a point a kill can fall after.
vi.mock('../../src/echo-home/adapters/atomic-write.js', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('../../src/echo-home/adapters/atomic-write.js')>();
  const { fakeLaunchd: launchd } = await import('./fake-launchd.js');
  const { basename: fileName } = await import('node:path');
  return {
    ...original,
    atomicWrite: (input: Parameters<typeof original.atomicWrite>[0]) => {
      // The work of an upgrade step is done and its record is not yet written.
      if (input.filePath.endsWith('.upgrade.json')) {
        launchd.onChange?.(`before write ${fileName(input.filePath)}`);
      }
      original.atomicWrite(input);
      launchd.onChange?.(`write ${fileName(input.filePath)}`);
    },
  };
});

/** The artifact an upgrade installs, where `ARTIFACT` is the one installed. */
const NEXT_ARTIFACT = {
  expectedArtifactDigest: 'e'.repeat(64),
  expectedPromotionReceiptDigest: 'f'.repeat(64),
};
export const OLD = 'test.echo.context.old';
export const NEW = 'test.echo.context.new';
const ARTIFACT = {
  expectedArtifactDigest: 'a'.repeat(64),
  expectedPromotionReceiptDigest: 'b'.repeat(64),
};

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

export async function eventually(condition: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition was not met in time');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function textUnder(dir: string): string {
  return readdirSync(dir, { withFileTypes: true })
    .map((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return textUnder(path);
      return /\.db(-wal|-shm)?$/.test(entry.name) ? '' : readFileSync(path, 'utf8');
    })
    .join('\n');
}

export interface ScratchHome {
  readonly home: string;
  readonly oldConfig: ContextRuntimeConfig;
  readonly newConfig: ContextRuntimeConfig;
  installOld: () => Promise<unknown>;
  /** Install the old agent again over itself, with `--replace`. */
  reinstallOld: () => Promise<unknown>;
  installNew: () => Promise<unknown>;
  /** Install the new version's agent under another label, same port. */
  installAs: (label: string, replace?: boolean) => Promise<unknown>;
  plistPath: (label: string) => string;
  cutover: (options?: {
    replace?: boolean;
    deadlineMs?: number;
    legacyDbPath?: string;
  }) => Promise<unknown>;
  rollback: () => ReturnType<typeof rollbackLaunchdCutover>;
  recover: () => ReturnType<typeof recoverLaunchdAuthority>;
  backdateReceiptDigests: () => void;
  plistOf: (label: string) => string;
  /** Upgrade the old agent in place, or adopt it under `label`. */
  upgrade: (options?: {
    label?: string;
    backupDir?: string;
    sameArtifact?: boolean;
  }) => ReturnType<typeof upgradeLaunchdAgent>;
  /** Go back from the upgrade of `label`. */
  restore: (label?: string) => ReturnType<typeof restoreLaunchdAgent>;
  /** Every file the commands wrote, except the databases. */
  writtenText: () => string;
  /** Leave the old database as a daemon killed without closing does, with a
   * fresh copy of it for the new version. */
  crashOldDatabase: () => Promise<void>;
}

/**
 * A scratch home under the fake launchd for each test: the old version's
 * database, the copy `migrate` makes for the new one, and the launchd commands
 * bound to them. Import this module before anything from `src`: its mocks
 * put the fake under the commands. Every wait in the commands is bounded by
 * `deadlineMs`, so a refusal is quick.
 */
export function useScratchHome(deadlineMs: number): ScratchHome {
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

  const install = (label: string, config: ContextRuntimeConfig, replace: boolean) =>
    installLaunchdAgent({
      ...ARTIFACT,
      cliPath,
      config,
      label,
      replace,
      healthTimeoutMs: deadlineMs,
    });

  return {
    get home() {
      return home;
    },
    get oldConfig() {
      return oldConfig;
    },
    get newConfig() {
      return newConfig;
    },
    installOld: () => install(OLD, oldConfig, false),
    reinstallOld: () => install(OLD, oldConfig, true),
    installNew: () => install(NEW, newConfig, true),
    installAs: (label, replace = false) => install(label, newConfig, replace),
    plistPath: (label) => join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    cutover: (options = {}) =>
      cutoverLaunchdAgent({
        ...ARTIFACT,
        cliPath,
        config: newConfig,
        label: NEW,
        legacyLabel: OLD,
        legacyDbPath: options.legacyDbPath ?? oldConfig.dbPath,
        healthTimeoutMs: options.deadlineMs ?? deadlineMs,
        replace: options.replace ?? false,
      }),
    rollback: () =>
      rollbackLaunchdCutover({
        ...ARTIFACT,
        cliPath,
        config: newConfig,
        nextLabel: NEW,
        legacyLabel: OLD,
        healthTimeoutMs: deadlineMs,
      }),
    recover: () =>
      recoverLaunchdAuthority({
        ...ARTIFACT,
        cliPath,
        config: newConfig,
        healthTimeoutMs: deadlineMs,
      }),
    /** Rewrite the receipt's database digests as beta.11 wrote them, under a
     * device number the disk no longer has. */
    backdateReceiptDigests: () => {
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
    },
    upgrade: (options = {}) =>
      upgradeLaunchdAgent({
        ...(options.sameArtifact === true ? ARTIFACT : NEXT_ARTIFACT),
        cliPath,
        label: options.label ?? OLD,
        ...(options.label !== undefined && options.label !== OLD ? { fromLabel: OLD } : {}),
        ...(options.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
        healthTimeoutMs: deadlineMs,
      }),
    restore: (label = OLD) => restoreLaunchdAgent({ label, healthTimeoutMs: deadlineMs }),
    plistOf: (label) =>
      readFileSync(join(home, 'Library', 'LaunchAgents', `${label}.plist`), 'utf8'),
    writtenText: () => textUnder(home),
    crashOldDatabase: async () => {
      leaveUnmergedLog(oldConfig.dbPath, 'only-in-wal');
      rmSync(newConfig.dataDir, { recursive: true, force: true });
      await copyDatabaseForContext(oldConfig.dbPath, newConfig.dbPath);
    },
  };
}
