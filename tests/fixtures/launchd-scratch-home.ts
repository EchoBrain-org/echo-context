import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, vi } from 'vitest';
import {
  resolveContextRuntimeConfig,
  type ContextRuntimeConfig,
} from '../../src/runtime/config.js';
import { installLaunchdAgent } from '../../src/runtime/launchd.js';
import {
  restoreFromCopy,
  restoreLaunchdAgent,
  upgradeLaunchdAgent,
} from '../../src/runtime/upgrade.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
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
// every artifact the commands are given is the reviewed one. Asked about the
// release a plist names, as a return asks before it stops anything, the
// answer is what `installedRelease` holds: the digest its files have, or why
// it would refuse to start; it is gone when that file is.
vi.mock('../../src/runtime/promotion-receipt.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/runtime/promotion-receipt.js')>();
  const { fakeLaunchd: launchd } = await import('./fake-launchd.js');
  const { join: joinPath } = await import('node:path');
  const { existsSync: exists, readFileSync: read, realpathSync: realpath } = await import('node:fs');
  const { ECHO_CONTEXT_VERSION } = await import('../../src/version.js');
  return {
    ...original,
    verifyPromotionReceipt: (input: {
      expectedArtifactDigest: string;
      expectedPromotionReceiptDigest: string;
      nodeExecutable?: string;
    }) => {
      if (input.nodeExecutable !== undefined) {
        const release = joinPath(launchd.home, 'installed-release');
        if (!exists(release)) throw new Error('runtime artifact manifest not found');
        const holds = read(release, 'utf8');
        if (!/^[a-f0-9]{64}$/.test(holds)) throw new Error(holds);
        if (holds !== input.expectedArtifactDigest) {
          throw new Error('promotion receipt artifact digest mismatch');
        }
      }
      return {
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
      };
    },
  };
});

// Every plist and record write is a point a kill can fall after.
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
  /** The installed version's home, database and port. */
  readonly oldConfig: ContextRuntimeConfig;
  /** A second home on the same port, for an agent under another label. */
  readonly newConfig: ContextRuntimeConfig;
  installOld: () => Promise<unknown>;
  /** Install the old agent again over itself, with `--replace`. */
  reinstallOld: () => Promise<unknown>;
  /** Install an agent under another label on the second home, same port. */
  installAs: (label: string, replace?: boolean) => Promise<unknown>;
  plistPath: (label: string) => string;
  /** Upgrade the old agent in place, or adopt it under `label`. */
  upgrade: (options?: {
    label?: string;
    backupDir?: string;
    sameArtifact?: boolean;
    deadlineMs?: number;
    /** Name no label to adopt, whatever `label` is. */
    plain?: boolean;
  }) => ReturnType<typeof upgradeLaunchdAgent>;
  /** Go back from the upgrade of `label`. */
  restore: (label?: string, deadlineMs?: number) => ReturnType<typeof restoreLaunchdAgent>;
  /** Put the installed version on what a copy kept by a restore holds. */
  bringBack: (folder: string, label?: string) => ReturnType<typeof restoreFromCopy>;
  plistOf: (label: string) => string;
  /** Every file the commands wrote, except the databases. */
  writtenText: () => string;
  /** The file standing for the installed version's release folder. */
  readonly installedRelease: string;
}
/**
 * A scratch home under the fake launchd for each test: an installed version's
 * database, a second home for an agent under another label, and the launchd
 * commands bound to them. Import this module before anything from `src`: its
 * mocks put the fake under the commands. Every wait in the commands is
 * bounded by `deadlineMs`, so a refusal is quick.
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
    writeFileSync(join(home, 'installed-release'), ARTIFACT.expectedArtifactDigest);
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
    const store = new SqliteStorage(oldConfig.dbPath);
    await store.append({
      source: 'fs:/tmp/session.jsonl',
      timestamp: '2026-07-20T12:00:00.000Z',
      content: 'USER: hi\n\nASSISTANT: hello',
    });
    store.close();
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
    get installedRelease() {
      return join(home, 'installed-release');
    },
    installOld: () => install(OLD, oldConfig, false),
    reinstallOld: () => install(OLD, oldConfig, true),
    installAs: (label, replace = false) => install(label, newConfig, replace),
    plistPath: (label) => join(home, 'Library', 'LaunchAgents', `${label}.plist`),
    upgrade: (options = {}) =>
      upgradeLaunchdAgent({
        ...(options.sameArtifact === true ? ARTIFACT : NEXT_ARTIFACT),
        cliPath,
        label: options.label ?? OLD,
        ...(options.label !== undefined && options.label !== OLD && options.plain !== true
          ? { fromLabel: OLD }
          : {}),
        ...(options.backupDir !== undefined ? { backupDir: options.backupDir } : {}),
        healthTimeoutMs: options.deadlineMs ?? deadlineMs,
      }),
    restore: (label = OLD, deadline = deadlineMs) =>
      restoreLaunchdAgent({ label, healthTimeoutMs: deadline }),
    bringBack: (folder, label = OLD) =>
      restoreFromCopy({ label, folder, cliPath, healthTimeoutMs: deadlineMs }),
    plistOf: (label) =>
      readFileSync(join(home, 'Library', 'LaunchAgents', `${label}.plist`), 'utf8'),
    writtenText: () => textUnder(home),
  };
}
