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
import { afterEach, beforeEach } from 'vitest';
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
} from '../../src/runtime/launchd.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { leaveUnmergedLog } from './database-files.js';
import { fakeLaunchd } from './fake-launchd.js';

export const OLD = 'test.echo.context.old';
export const NEW = 'test.echo.context.new';
export const ARTIFACT = {
  expectedArtifactDigest: 'a'.repeat(64),
  expectedPromotionReceiptDigest: 'b'.repeat(64),
};
/** Every wait in the commands is bounded by this, so a refusal is quick. */
export const DEADLINE_MS = 2_500;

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

export interface LaunchdScratch {
  home: string;
  cliPath: string;
  oldConfig: ContextRuntimeConfig;
  newConfig: ContextRuntimeConfig;
  installOld: () => Promise<unknown>;
  /** Every wait of the cutover is bounded by `deadlineMs`. */
  cutover: (deadlineMs?: number) => Promise<unknown>;
  recover: () => ReturnType<typeof recoverLaunchdAuthority>;
  backdateReceiptDigests: () => void;
  plistOf: (label: string) => string;
  writtenText: (dir?: string) => string;
  crashOldDatabase: () => Promise<void>;
}

/** For each test of the calling file: a scratch home under the fake launchd,
 * an old version's database with one turn, and the copy `migrate` makes of it
 * for the new version. The file must mock child_process, os and the promotion
 * receipt with the factories in launchd-mocks.ts. */
export function useLaunchdScratch(): LaunchdScratch {
  const scratch = {} as LaunchdScratch;


  beforeEach(async () => {
    scratch.home = realpathSync(mkdtempSync(join(tmpdir(), 'echo-context-launchd-')));
    await fakeLaunchd.reset(scratch.home);
    scratch.cliPath = join(scratch.home, 'cli.js');
    writeFileSync(scratch.cliPath, '');
    writeFileSync(join(scratch.home, 'promotion-receipt.json'), '{}');
    const port = await freePort();
    const configFor = (name: string): ContextRuntimeConfig =>
      resolveContextRuntimeConfig({
        ECHO_CONTEXT_HOME: join(scratch.home, name),
        ECHO_CONTEXT_PORT: String(port),
        ECHO_CONTEXT_CAPTURE_CODEX: 'false',
        ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
      });
    scratch.oldConfig = configFor('old-scratch.home');
    scratch.newConfig = configFor('new-scratch.home');

    // The old version's database, and the copy `migrate` makes for the new.
    const seed = join(scratch.home, 'seed.db');
    const store = new SqliteStorage(seed);
    await store.append({
      source: 'fs:/tmp/session.jsonl',
      timestamp: '2026-07-20T12:00:00.000Z',
      content: 'USER: hi\n\nASSISTANT: hello',
    });
    store.close();
    mkdirSync(scratch.oldConfig.dataDir, { recursive: true });
    await copyDatabaseForContext(seed, scratch.oldConfig.dbPath);
    await copyDatabaseForContext(scratch.oldConfig.dbPath, scratch.newConfig.dbPath);
  });

  afterEach(async () => {
    await fakeLaunchd.powerOff();
    rmSync(scratch.home, { recursive: true, force: true });
  });

  scratch.installOld = function installOld(): Promise<unknown> {
    return installLaunchdAgent({
      ...ARTIFACT,
      cliPath: scratch.cliPath,
      config: scratch.oldConfig,
      label: OLD,
      healthTimeoutMs: DEADLINE_MS,
    });
  }

  scratch.cutover = function cutover(deadlineMs = DEADLINE_MS): Promise<unknown> {
    return cutoverLaunchdAgent({
      ...ARTIFACT,
      cliPath: scratch.cliPath,
      config: scratch.newConfig,
      label: NEW,
      legacyLabel: OLD,
      legacyDbPath: scratch.oldConfig.dbPath,
      healthTimeoutMs: deadlineMs,
    });
  }

  scratch.recover = function recover(): ReturnType<typeof recoverLaunchdAuthority> {
    return recoverLaunchdAuthority({
      ...ARTIFACT,
      cliPath: scratch.cliPath,
      config: scratch.newConfig,
      healthTimeoutMs: DEADLINE_MS,
    });
  }

  /** Rewrite the receipt's database digests as beta.11 wrote them, under a
   * device number the disk no longer has. */
  scratch.backdateReceiptDigests = function backdateReceiptDigests(): void {
    const path = authorityReceiptPath(scratch.newConfig.home);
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

  scratch.plistOf = (label: string): string =>
    readFileSync(join(scratch.home, 'Library', 'LaunchAgents', `${label}.plist`), 'utf8');

  /** Every file the commands wrote, except the databases. */
  scratch.writtenText = function writtenText(dir = scratch.home): string {
    return readdirSync(dir, { withFileTypes: true })
      .map((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return scratch.writtenText(path);
        return /\.db(-wal|-shm)?$/.test(entry.name) ? '' : readFileSync(path, 'utf8');
      })
      .join('\n');
  }

  /** The old database as a daemon killed without closing leaves it, and a
   * fresh copy of it for the new version. */
  scratch.crashOldDatabase = async function crashOldDatabase(): Promise<void> {
    leaveUnmergedLog(scratch.oldConfig.dbPath, 'only-in-wal');
    rmSync(scratch.newConfig.dataDir, { recursive: true, force: true });
    await copyDatabaseForContext(scratch.oldConfig.dbPath, scratch.newConfig.dbPath);
  }

  return scratch;
}
