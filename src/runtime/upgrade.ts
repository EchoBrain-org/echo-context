import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { atomicWrite } from '../echo-home/adapters/atomic-write.js';
import {
  backupDatabase,
  copyDatabaseFiles,
  eventsMissingFrom,
  isInUse,
  readDatabaseState,
  restoreDatabase,
  type DatabaseState,
} from '../storage/backup.js';
import { latestSchemaVersion, SqliteStorage } from '../storage/sqlite.js';
import { assertWalFitsDatabase, realDatabasePath } from '../storage/wal-fit.js';
import { ECHO_CONTEXT_VERSION } from '../version.js';
import { resolveContextRuntimeConfig, type ContextRuntimeConfig } from './config.js';
import {
  acquireDatabaseAuthority,
  assertNoLiveWriter,
  LiveWriterError,
} from './database-authority.js';
import {
  acquireAuthorityOperationLock,
  assertNoOtherAgentOnPort,
  assertPlistValid,
  DEFAULT_LAUNCHD_LABEL,
  disableLaunchdAgent,
  ensureLaunchdAgentStarted,
  errorMessage,
  plistPathForLabel,
  readLaunchIdentity,
  renderLaunchdPlist,
  stopLaunchdAgentsAndWait,
  verifyExpectedArtifact,
  describeServing,
  waitForExactStart,
  waitForStarted,
  withLaunchIdentity,
} from './launchd.js';
import { digestRegularFile, verifyPromotionReceipt } from './promotion-receipt.js';

/** The steps of an upgrade in order, then those of going back. The record
 * names the last one finished. */
const FORWARD = ['recorded', 'stopped', 'backed_up', 'migrated', 'installed', 'done'] as const;
/** `returned`: the database holds what the backup holds, or was never
 * written. From then on no command writes the backup over it again. */
const BACKWARD = ['restoring', 'returned', 'restored'] as const;
export type UpgradeStep = (typeof FORWARD)[number] | (typeof BACKWARD)[number];

/** Everything needed to finish an upgrade or to go back from it, written
 * before the service is stopped and after every step. */
export interface UpgradeRecord {
  schemaVersion: 1;
  /** The label the new version runs under. */
  label: string;
  step: UpgradeStep;
  startedAt: string;
  updatedAt: string;
  previous: {
    /** Differs from `label` only when an older, versioned label is adopted. */
    label: string;
    /** The whole plist, so going back needs no other file. */
    plist: string;
    version: string | null;
  };
  next: {
    version: string;
    artifactDigest: string;
    promotionReceiptDigest: string;
  };
  databasePath: string;
  backup: {
    path: string;
    /** Set once the backup is verified: only then was the database written,
     * and only then does going back restore it. */
    holds: DatabaseState | null;
    /** Of the backup file as it was verified. */
    sha256: string | null;
  };
  /** Every copy made of the database's files before a return wrote over
   * them, oldest first, carried from one upgrade's record to the next. No
   * command removes or reuses one. */
  putAside?: PutAside[];
  error?: string;
}

/** The database's files as they were immediately before they were replaced. */
export interface PutAside {
  /** The folder that holds them. It is recorded before it is made, so a
   * folder that is on disk is always named. */
  path: string;
  /** The database file they are a copy of, with any symlink followed. */
  of: string;
  at: string;
  /** Events the copy holds that what was written over the database does
   * not; null when the copy could not be read as a database. */
  notInReplacement: number | null;
}

export interface UpgradeOptions {
  label?: string;
  /** The label of an installation made before there was one label. */
  fromLabel?: string;
  cliPath: string;
  expectedArtifactDigest: string;
  expectedPromotionReceiptDigest: string;
  backupDir?: string;
  healthTimeoutMs?: number;
}

export interface UpgradeResult {
  outcome: 'upgraded' | 'restored' | 'unchanged' | 'brought_back';
  label: string;
  version: string | null;
  previousVersion: string | null;
  databasePath: string;
  backupPath: string;
  recordPath: string;
  /** What the command did, in order. */
  did: string[];
  /** Why an upgrade went back, when it did. */
  error?: string;
  /** The copies kept of a database that was replaced and still on disk, with
   * the commands that read one and that put the new version on it. */
  putAside?: Array<PutAside & { lookInside: string; bringBack: string }>;
  undo?: string;
}

const DEFAULT_HEALTH_TIMEOUT_MS = 300_000;
/** A stop is proven within 30 s, or within the health deadline if shorter. */
const stopTimeoutMs = (healthTimeoutMs: number): number => Math.min(healthTimeoutMs, 30_000);

export function upgradeRecordPath(label: string): string {
  return join(homedir(), '.echo-context-authority', `${label}.upgrade.json`);
}

function syncDirectory(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeRecord(record: UpgradeRecord, step: UpgradeStep): void {
  record.step = step;
  record.updatedAt = new Date().toISOString();
  const path = upgradeRecordPath(record.label);
  // What a run killed between writing and renaming left; this run holds the lock.
  for (const name of readdirSync(dirname(path))) {
    if (name.startsWith(`${basename(path)}.`) && name.endsWith('.tmp')) {
      rmSync(join(dirname(path), name), { force: true });
    }
  }
  atomicWrite({
    filePath: path,
    content: `${JSON.stringify(record, null, 2)}\n`,
    secretSensitive: true,
  });
  syncDirectory(dirname(path));
}

export function readUpgradeRecord(label: string): UpgradeRecord | undefined {
  const path = upgradeRecordPath(label);
  if (!existsSync(path)) return undefined;
  // The record is the only thing lost: the backup and the copies stay on disk.
  const wayOut =
    `to go on without it, set it aside under another name; install --replace then takes ` +
    `the installed agent as it is`;
  let record: UpgradeRecord;
  try {
    record = JSON.parse(readFileSync(path, 'utf8')) as UpgradeRecord;
  } catch (err) {
    throw new Error(`the upgrade record is not readable: ${path}: ${errorMessage(err)}; ${wayOut}`);
  }
  if (
    record.schemaVersion !== 1 ||
    record.label !== label ||
    typeof record.previous?.plist !== 'string' ||
    typeof record.databasePath !== 'string' ||
    typeof record.backup?.path !== 'string' ||
    !([...FORWARD, ...BACKWARD] as string[]).includes(record.step)
  ) {
    throw new Error(`the upgrade record is not one this version wrote: ${path}; ${wayOut}`);
  }
  return record;
}

/** Whether the upgrade has finished `step`. False once it is going back. */
function reached(record: UpgradeRecord, step: (typeof FORWARD)[number]): boolean {
  return FORWARD.indexOf(record.step as (typeof FORWARD)[number]) >= FORWARD.indexOf(step);
}

const unfinished = (record: UpgradeRecord): boolean =>
  record.step !== 'done' && record.step !== 'restored';

const goingBack = (record: UpgradeRecord): boolean =>
  record.step === 'restoring' || record.step === 'returned';

const samePath = (left: string, right: string): boolean => {
  const real = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));
  return real(left) === real(right);
};

function unxml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

const LAUNCH_IDENTITY_KEYS = [
  'ECHO_CONTEXT_INSTANCE_NONCE',
  'ECHO_CONTEXT_ARTIFACT_DIGEST',
  'ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST',
  'ECHO_CONTEXT_DATABASE_ID',
];

/** The configuration a plist gives its daemon, as environment entries,
 * without the identity of one launch: the plist is the one place an
 * installation's configuration is kept. */
function plistEnvironment(plist: string): Record<string, string> {
  const block = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
  if (block === undefined) throw new Error('the launch agent plist has no environment');
  const env: Record<string, string> = {};
  for (const [, key, value] of block.matchAll(/<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g)) {
    env[unxml(key!)] = unxml(value!);
  }
  if (env['ECHO_CONTEXT_DB_PATH'] === undefined || env['ECHO_CONTEXT_PORT'] === undefined) {
    throw new Error('the launch agent plist names no database or port; it is not one of this package');
  }
  for (const key of LAUNCH_IDENTITY_KEYS) delete env[key];
  return env;
}

export function configFromPlist(plist: string): ContextRuntimeConfig {
  return resolveContextRuntimeConfig(plistEnvironment(plist));
}

/** What `install --replace` configures the agent with: what its plist says,
 * changed only by the options the operator passed, given as environment
 * entries. The shell's environment and the defaults play no part, so the
 * agent stays on its port and its database unless told otherwise. */
export function replacementEnvironment(
  installedPlist: string,
  options: Readonly<Record<string, string>>,
  switchDatabase: boolean,
): Record<string, string> {
  const installed = plistEnvironment(installedPlist);
  const env = { ...installed, ...options };
  if (options['ECHO_CONTEXT_HOME'] !== undefined) {
    // The data folder and the database follow a new home unless named.
    for (const key of ['ECHO_CONTEXT_DATA_DIR', 'ECHO_CONTEXT_DB_PATH']) {
      if (options[key] === undefined) delete env[key];
    }
  }
  const before = resolveContextRuntimeConfig(installed);
  const after = resolveContextRuntimeConfig(env);
  if (!switchDatabase && (after.home !== before.home || after.dbPath !== before.dbPath)) {
    throw new Error(
      `the installed agent's history is in ${before.dbPath} (home ${before.home}); ` +
        `install --replace would start it on ${after.dbPath} (home ${after.home}) and leave ` +
        `that history behind. Pass --switch-database to do that.`,
    );
  }
  return env;
}

/** The receipt digest the installed plist of `label` starts its daemon
 * with: which release is installed now, whatever a record says. */
function installedReceipt(label: string): string | undefined {
  const path = plistPathForLabel(label);
  if (!existsSync(path)) return undefined;
  return /<key>ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST<\/key>\s*<string>([^<]+)<\/string>/.exec(
    readFileSync(path, 'utf8'),
  )?.[1];
}

function previousNonce(plist: string): string | undefined {
  return /<key>ECHO_CONTEXT_INSTANCE_NONCE<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
}

/** The labels of this package's agents in the LaunchAgents folder. */
function installedAgents(): string[] {
  const folder = dirname(plistPathForLabel(DEFAULT_LAUNCHD_LABEL));
  if (!existsSync(folder)) return [];
  return readdirSync(folder)
    .filter((name) => name.endsWith('.plist'))
    .flatMap((name) => {
      try {
        const plist = readFileSync(join(folder, name), 'utf8');
        const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
        return label !== undefined && plist.includes('<key>ECHO_CONTEXT_DB_PATH</key>')
          ? [unxml(label)]
          : [];
      } catch {
        return [];
      }
    })
    .sort();
}

/** The Node and the CLI a plist runs. */
function programOf(plist: string): Array<string | undefined> {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plist)?.[1] ?? '';
  return [...block.matchAll(/<string>([^<]*)<\/string>/g)].map((match) => unxml(match[1]!));
}

/** Why the version a plist runs would not start again, or null: its program
 * must be there and pass the check that release makes of itself at every
 * start, against the receipt its plist names. */
export function programObstacle(label: string, plist: string): string | null {
  const [node, cli] = programOf(plist);
  if (node === undefined || cli === undefined) return `the plist of ${label} names no program`;
  for (const path of [node, cli]) {
    if (!existsSync(path)) return `${path}, which ${label} runs, is gone`;
  }
  const named = (key: string): string | undefined =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(plist)?.[1];
  const artifactDigest = named('ECHO_CONTEXT_ARTIFACT_DIGEST');
  const receiptDigest = named('ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST');
  // A plist without them starts its program unverified.
  if (artifactDigest === undefined || receiptDigest === undefined) return null;
  try {
    verifyPromotionReceipt({
      startPath: cli,
      expectedArtifactDigest: artifactDigest,
      expectedPromotionReceiptDigest: receiptDigest,
      nodeExecutable: node,
      // Releases from before the database id check their tarball at every start.
      tarball: named('ECHO_CONTEXT_DATABASE_ID') === undefined,
    });
    return null;
  } catch (err) {
    return `the release at ${cli} would refuse to start: ${errorMessage(err)}`;
  }
}

/** Why the previous version cannot be returned to, or null. Everything here
 * is read, so it is asked while the service still runs. */
function whyNotBack(record: UpgradeRecord): string | null {
  if (record.step !== 'returned' && record.backup.holds !== null) {
    const { path, sha256 } = record.backup;
    if (!existsSync(path)) return `the backup ${path} is gone`;
    if (digestRegularFile(path).digest !== sha256) {
      return `${path} is not the backup this upgrade took: it was replaced or changed`;
    }
    // The copy of the database's files, and the write of the backup into it.
    const room =
      unwritable(dirname(path)) ??
      roomObstacle(
        [
          { folder: dirname(path), bytes: sizeOfFiles(record.databasePath) },
          { folder: dirname(record.databasePath), bytes: statSync(path).size },
        ],
        'the return needs',
      );
    if (room !== null) return room;
  }
  return programObstacle(record.previous.label, record.previous.plist);
}

async function runningVersion(config: ContextRuntimeConfig): Promise<string | null> {
  try {
    const host = config.host === '::1' ? '[::1]' : config.host;
    const response = await fetch(`http://${host}:${config.port}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    });
    const body = (await response.json()) as {
      components?: { runtime?: { details?: { version?: unknown } } };
    };
    const version = body.components?.runtime?.details?.version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** The bytes of a database's file, log and log index, whichever exist. */
function sizeOfFiles(path: string): number {
  const dbPath = realDatabasePath(path);
  return ['', '-wal', '-shm']
    .map((suffix) => `${dbPath}${suffix}`)
    .reduce((bytes, path) => bytes + (existsSync(path) ? statSync(path).size : 0), 0);
}

/** Why nothing can be written into the folder, or null. It is made if it is
 * not there. */
function unwritable(folder: string): string | null {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const probe = join(folder, `.writable-${randomUUID()}`);
    writeFileSync(probe, '');
    rmSync(probe);
    return null;
  } catch (err) {
    return `the backup folder ${folder} cannot be written: ${errorMessage(err)}`;
  }
}

/** Why the folders lack room for what is to be written into them, or null.
 * Folders on one volume share its room. */
function roomObstacle(
  writes: ReadonlyArray<{ folder: string; bytes: number }>,
  purpose: string,
): string | null {
  const volumes = new Map<number, { folder: string; bytes: number }>();
  for (const { folder, bytes } of writes) {
    const { dev } = statSync(folder);
    volumes.set(dev, { folder, bytes: (volumes.get(dev)?.bytes ?? 0) + bytes });
  }
  for (const { folder, bytes } of volumes.values()) {
    const { bavail, bsize } = statfsSync(folder);
    if (bavail * bsize < bytes) {
      return `the volume of ${folder} has ${bavail * bsize} bytes free and ${purpose} ${bytes}`;
    }
  }
  return null;
}

/** Refuse, while the service is still running, a backup folder that cannot
 * be written, or volumes without room for the upgrade and for a return from
 * it: the backup and the copy a return keeps, each the size of the database,
 * beside each other, and the write of the backup back into the database. */
function assertBackupCanBeTaken(dbPath: string, backupPath: string): void {
  const folder = dirname(backupPath);
  if (existsSync(folder) && realpathSync(folder) === dirname(realDatabasePath(dbPath))) {
    throw new Error(
      `the backup folder ${folder} is the database's own folder, where the backup would be ` +
        `written over the database; name another folder with --backup-dir`,
    );
  }
  const size = sizeOfFiles(dbPath);
  const obstacle =
    unwritable(folder) ??
    roomObstacle(
      [
        { folder, bytes: 2 * size },
        { folder: dirname(dbPath), bytes: size },
      ],
      'the upgrade and a return from it need',
    );
  if (obstacle !== null) throw new Error(obstacle);
}

/** Check everything that can be checked while the service still runs, then
 * put the record on disk. Nothing has been stopped or written before it. */
async function recordUpgrade(
  options: UpgradeOptions,
  label: string,
  artifact: ReturnType<typeof verifyExpectedArtifact>,
  putAside: PutAside[],
): Promise<UpgradeRecord> {
  const previousLabel = options.fromLabel ?? label;
  const previousPlistPath = plistPathForLabel(previousLabel);
  if (!existsSync(previousPlistPath)) {
    const found = installedAgents();
    throw new Error(
      `no launch agent ${previousLabel} is installed (${previousPlistPath}); ` +
        (found.length === 0
          ? `a first installation is made with install`
          : `found ${found.join(', ')}: adopt one into ${label}, on its own database and ` +
            `port, with upgrade --from-label ${found.length === 1 ? found[0] : 'ITS_LABEL'}`),
    );
  }
  if (previousLabel !== label && existsSync(plistPathForLabel(label))) {
    throw new Error(
      `launch agent ${label} is already installed; upgrade it without --from-label, ` +
        `or uninstall it first`,
    );
  }
  const plist = readFileSync(previousPlistPath, 'utf8');
  const config = configFromPlist(plist);
  const obstacle = programObstacle(previousLabel, plist);
  if (obstacle !== null) {
    throw new Error(
      `an upgrade of ${previousLabel} that failed could not be undone: ${obstacle}; ` +
        `put that release back, or replace it without a way back with install --replace`,
    );
  }
  assertNoOtherAgentOnPort(config.port, [label, previousLabel]);
  if (!existsSync(config.dbPath)) {
    throw new Error(`the database ${config.dbPath} named by ${previousPlistPath} does not exist`);
  }
  assertWalFitsDatabase(config.dbPath);
  const { schemaVersion } = readDatabaseState(config.dbPath, { check: false });
  if (schemaVersion > latestSchemaVersion()) {
    throw new Error(
      `the database is at schema ${schemaVersion}, newer than the ${latestSchemaVersion()} ` +
        `this version supports; an older version is not installed over a newer one`,
    );
  }
  const backupPath = join(resolve(options.backupDir ?? join(config.home, 'backup')), 'context.db');
  assertBackupCanBeTaken(config.dbPath, backupPath);
  const now = new Date().toISOString();
  const record: UpgradeRecord = {
    schemaVersion: 1,
    label,
    step: 'recorded',
    startedAt: now,
    updatedAt: now,
    previous: { label: previousLabel, plist, version: await runningVersion(config) },
    next: {
      version: ECHO_CONTEXT_VERSION,
      artifactDigest: artifact.verifiedDigest,
      promotionReceiptDigest: artifact.verifiedPromotionReceiptDigest,
    },
    databasePath: config.dbPath,
    backup: { path: backupPath, holds: null, sha256: null },
    ...(putAside.length > 0 ? { putAside } : {}),
  };
  mkdirSync(dirname(upgradeRecordPath(label)), { recursive: true, mode: 0o700 });
  writeRecord(record, 'recorded');
  return record;
}

/** Carry an upgrade from the step its record names to a healthy new service.
 * Every step can be run again after a kill: the backup is taken only while
 * the database is still as the old version left it. */
async function goForward(
  record: UpgradeRecord,
  cliPath: string,
  artifact: ReturnType<typeof verifyExpectedArtifact>,
  healthTimeoutMs: number,
  did: string[],
): Promise<void> {
  const config = configFromPlist(record.previous.plist);
  const plistPath = plistPathForLabel(record.label);

  if (!reached(record, 'installed')) {
    await stopLaunchdAgentsAndWait(
      [...new Set([record.previous.label, record.label])],
      config,
      stopTimeoutMs(healthTimeoutMs),
    );
    // A login during the upgrade must not start the old version on a
    // database the new one has migrated.
    disableLaunchdAgent(record.previous.label);
    if (!reached(record, 'stopped')) {
      did.push(`stopped ${record.previous.label} and proved the port free`);
      writeRecord(record, 'stopped');
    }
  }

  if (!reached(record, 'migrated')) {
    if (!reached(record, 'backed_up')) {
      assertWalFitsDatabase(record.databasePath);
      // Refused while another process writes the database. The row is given
      // up before the copy: a backup that named this process as its writer
      // would be refused by the old version for as long as this command runs.
      acquireDatabaseAuthority(record.databasePath)?.release();
      record.backup.holds = await backupDatabase(record.databasePath, record.backup.path);
      record.backup.sha256 = digestRegularFile(record.backup.path).digest;
      did.push(
        `backed up the database to ${record.backup.path}: schema ` +
          `${record.backup.holds.schemaVersion}, ${record.backup.holds.events} events, ` +
          `quick_check ok`,
      );
      writeRecord(record, 'backed_up');
    }
    const writer = acquireDatabaseAuthority(record.databasePath);
    try {
      new SqliteStorage(record.databasePath).close();
      did.push(
        `migrated the database from schema ${record.backup.holds?.schemaVersion ?? '?'} to ` +
          `${latestSchemaVersion()}`,
      );
      writeRecord(record, 'migrated');
    } finally {
      writer?.release();
    }
  }

  if (!reached(record, 'installed')) {
    const databaseId = readDatabaseState(record.databasePath, { check: false }).id;
    if (databaseId === null) throw new Error(`the migrated database has no id: ${record.databasePath}`);
    const launchConfig = withLaunchIdentity(config, {
      instanceNonce: randomUUID(),
      artifactDigest: artifact.verifiedDigest,
      promotionReceiptDigest: artifact.verifiedPromotionReceiptDigest,
      databaseId,
    });
    const plist = renderLaunchdPlist(record.label, cliPath, launchConfig);
    assertPlistValid(plist);
    atomicWrite({ filePath: plistPath, content: plist, secretSensitive: true });
    if (record.previous.label !== record.label) {
      rmSync(plistPathForLabel(record.previous.label), { force: true });
    }
    did.push(`wrote ${plistPath} for ${ECHO_CONTEXT_VERSION}`);
    writeRecord(record, 'installed');
  }

  await ensureLaunchdAgentStarted(record.label, plistPath, config, stopTimeoutMs(healthTimeoutMs));
  const status = await waitForExactStart(
    record.label,
    withLaunchIdentity(config, readLaunchIdentity(plistPath)),
    healthTimeoutMs,
  );
  did.push(`started ${record.label} as ${ECHO_CONTEXT_VERSION} and found it ${describeServing(status)}`);
  writeRecord(record, 'done');
}

/** What changes whenever a database's file or its log is written. Neither
 * is opened to ask. */
function writeMarks(dbPath: string): string {
  return ['', '-wal']
    .map((suffix) => {
      const file = statSync(`${dbPath}${suffix}`, { bigint: true, throwIfNoEntry: false });
      return file === undefined ? 'none' : `${file.ino} ${file.size} ${file.mtimeNs}`;
    })
    .join(', ');
}

/** Copy the database's files aside, exactly as they are, into a new folder
 * that the record names before it is made. */
function putAside(record: UpgradeRecord): PutAside {
  const at = new Date().toISOString();
  const copy: PutAside = {
    path: join(
      dirname(record.backup.path),
      `context.before-restore.${at.replace(/[-:]|\.\d+/g, '')}.${randomUUID().slice(0, 8)}`,
    ),
    of: realDatabasePath(record.databasePath),
    at,
    notInReplacement: null,
  };
  record.putAside = [...(record.putAside ?? []), copy];
  writeRecord(record, record.step);
  copyDatabaseFiles(copy.of, copy.path);
  return copy;
}

/** The database file in a copy, or null when there is none to open: SQLite
 * makes a file that is not there and deletes the log of an empty one. */
function copiedDatabase(copy: PutAside): string | null {
  const file = join(copy.path, basename(copy.of));
  return existsSync(file) && statSync(file).size > 0 ? file : null;
}

/** How many events a copy holds that the database at `otherPath` does not,
 * or null when the copy cannot be read as a database. Refused when the
 * copy's writer row names a running process, or SQLite says another
 * connection has the copy open. Every other error goes on with null: it is
 * an error of reading the copy, whose bytes are on disk whatever SQLite
 * makes of them, and the database itself has not been opened. */
function onlyInCopy(copy: PutAside, otherPath: string): number | null {
  const file = copiedDatabase(copy);
  if (file === null) return null;
  try {
    assertNoLiveWriter(file, copy.of);
    return eventsMissingFrom(file, otherPath);
  } catch (err) {
    if (err instanceof LiveWriterError || isInUse(err)) throw err;
    return null;
  }
}

/** The one way a database is written over, with its service proven stopped:
 * `source`, a database file that held `holds`, is written into it. The copy
 * of the database's files is the first thing that touches them: nothing
 * opens the database before it, and what is known of the database is read
 * from the copy. The database is written only if no running process is its
 * writer and, looked at once more after the source is checked, its file and
 * log are as they were when they were copied; `writing` is called then. */
async function replaceDatabase(
  record: UpgradeRecord,
  source: { path: string; holds: DatabaseState; name: string },
  did: string[],
  writing?: () => void,
): Promise<DatabaseState> {
  const dbPath = realDatabasePath(record.databasePath);
  const asCopied = writeMarks(dbPath);
  if (['', '-wal', '-shm'].some((suffix) => existsSync(`${dbPath}${suffix}`))) {
    const copy = putAside(record);
    copy.notInReplacement = onlyInCopy(copy, source.path);
    writeRecord(record, record.step);
    did.push(
      `kept the files of the database being replaced, as they were, in ${copy.path}: ` +
        (copy.notInReplacement === null
          ? 'the copy could not be read as a database, so what only it holds is not known'
          : `it holds ${copy.notInReplacement} events that ${source.name} does not`),
    );
  } else {
    did.push(`found no database file at ${dbPath} to keep`);
  }
  return restoreDatabase(source.path, dbPath, source.holds, () => {
    if (writeMarks(dbPath) !== asCopied) {
      throw new Error(
        `${dbPath} was written after it was copied: another process has it open, ` +
          `so it was left as it is`,
      );
    }
    writing?.();
  });
}

/** The other database the installed agent was moved to since the upgrade,
 * with `install --replace --switch-database`, or null. Only for the telling:
 * a plist that cannot be read says nothing. */
function switchedTo(record: UpgradeRecord): string | null {
  try {
    const { dbPath } = configFromPlist(readFileSync(plistPathForLabel(record.label), 'utf8'));
    return samePath(dbPath, record.databasePath) ? null : dbPath;
  } catch {
    return null;
  }
}

/** Return to the previous version on the database as it was backed up. The
 * record says `restoring` first, so a kill here is finished as a restore, and
 * `returned` once the database is back, so that is done once. Every write of
 * the backup over the database has its own copy of what it replaces. */
async function goBack(
  record: UpgradeRecord,
  healthTimeoutMs: number,
  did: string[],
): Promise<void> {
  if (!goingBack(record)) writeRecord(record, 'restoring');
  const config = configFromPlist(record.previous.plist);
  const labels = [...new Set([record.label, record.previous.label])];
  const previousPlistPath = plistPathForLabel(record.previous.label);
  const previousPlistInPlace =
    existsSync(previousPlistPath) &&
    readFileSync(previousPlistPath, 'utf8') === record.previous.plist;

  const elsewhere = switchedTo(record);
  if (elsewhere !== null) {
    did.push(
      `left ${elsewhere} as it is: ${record.label} was switched to it after the upgrade, ` +
        `and the return is to ${record.databasePath}`,
    );
  }

  // The previous version may already be serving a database that is back.
  if (record.step === 'restoring' || !previousPlistInPlace) {
    await stopLaunchdAgentsAndWait(labels, config, stopTimeoutMs(healthTimeoutMs));
    // A login during the return must not start either version on a database
    // that is about to be replaced.
    for (const label of labels) disableLaunchdAgent(label);
    did.push(`stopped ${record.label} and proved the port free`);
  }

  if (record.step === 'restoring') {
    if (record.backup.holds !== null) {
      const restored = await replaceDatabase(
        record,
        { path: record.backup.path, holds: record.backup.holds, name: 'the backup' },
        did,
      );
      did.push(
        `restored the database from ${record.backup.path}: schema ${restored.schemaVersion}, ` +
          `${restored.events} events, quick_check ok`,
      );
    } else {
      did.push('left the database alone: it was never written');
    }
    writeRecord(record, 'returned');
  } else {
    did.push('left the database alone: it was returned to its backup before');
  }

  if (!previousPlistInPlace) {
    atomicWrite({ filePath: previousPlistPath, content: record.previous.plist, secretSensitive: true });
    did.push(`put back ${previousPlistPath}`);
  }
  if (record.previous.label !== record.label) {
    rmSync(plistPathForLabel(record.label), { force: true });
  }

  await ensureLaunchdAgentStarted(record.previous.label, previousPlistPath, config, stopTimeoutMs(healthTimeoutMs));
  const nonce = previousNonce(record.previous.plist);
  const status = await waitForStarted(
    record.previous.label,
    config,
    nonce === undefined ? {} : { instance_nonce: nonce },
    healthTimeoutMs,
  );
  did.push(
    `started ${record.previous.label}` +
      (record.previous.version === null ? '' : ` as ${record.previous.version}`) +
      ` and found it ${describeServing(status)}`,
  );
  writeRecord(record, 'restored');
}

/** The copies a record names whose folders are still there. */
function outstanding(record: UpgradeRecord | undefined): PutAside[] {
  return (record?.putAside ?? []).filter((copy) => existsSync(copy.path));
}

/** For a command that fails: the copies it leaves behind, or nothing. */
function copiesKept(record: UpgradeRecord): string {
  const copies = outstanding(record).map(
    (copy) => `${copy.path} (the files of ${copy.of} as they were at ${copy.at})`,
  );
  return copies.length === 0 ? '' : `; kept, and never removed by a command: ${copies.join(', ')}`;
}

/** The command that puts the new version on what a copy holds. After a
 * return the new version is installed first: the previous one has no such
 * command, and may not read the copy. */
function bringBack(record: UpgradeRecord, copy: PutAside): string {
  const label = record.label === DEFAULT_LAUNCHD_LABEL ? '' : ` --label ${record.label}`;
  const fromCopy = `echo-context restore --from-copy '${copy.path}'${label}`;
  if (record.step !== 'restored') return fromCopy;
  const from = record.previous.label === record.label ? '' : ` --from-label ${record.previous.label}`;
  return (
    `echo-context upgrade${label}${from}` +
    ` --expected-artifact-digest ${record.next.artifactDigest}` +
    ` --expected-promotion-receipt-digest ${record.next.promotionReceiptDigest}` +
    ` && ${fromCopy}`
  );
}

function result(
  record: UpgradeRecord,
  outcome: UpgradeResult['outcome'],
  did: string[],
): UpgradeResult {
  const upgraded = outcome !== 'restored';
  return {
    outcome,
    label: upgraded ? record.label : record.previous.label,
    version: upgraded ? record.next.version : record.previous.version,
    previousVersion: upgraded ? record.previous.version : record.next.version,
    databasePath: record.databasePath,
    backupPath: record.backup.path,
    recordPath: upgradeRecordPath(record.label),
    did,
    ...(record.error !== undefined && !upgraded ? { error: record.error } : {}),
    ...(outstanding(record).length > 0
      ? {
          putAside: outstanding(record).map((copy) => ({
            ...copy,
            lookInside:
              `sqlite3 -readonly '${join(copy.path, basename(copy.of))}' ` +
              `"SELECT count(*) FROM events"`,
            bringBack: bringBack(record, copy),
          })),
        }
      : {}),
    ...(upgraded
      ? {
          undo: `echo-context restore${record.label === DEFAULT_LAUNCHD_LABEL ? '' : ` --label ${record.label}`}`,
        }
      : {}),
  };
}

/** `forward` is false when the caller is itself the way forward. */
async function restoreInterrupted(
  record: UpgradeRecord,
  healthTimeoutMs: number,
  did: string[],
  forward = true,
): Promise<UpgradeResult> {
  // Asked before anything is stopped or written.
  const obstacle = whyNotBack(record);
  if (obstacle !== null) {
    throw new Error(
      `${record.previous.label} cannot be returned to: ${obstacle}; ` +
        (did.length === 0
          ? `this command stopped and changed nothing`
          : `what was done: ${did.join('; ')}`) +
        (record.step === 'done' || !forward
          ? ''
          : `; run upgrade to go forward to ${record.next.version}`) +
        copiesKept(record),
    );
  }
  try {
    await goBack(record, healthTimeoutMs, did);
  } catch (err) {
    throw new Error(
      `the return to ${record.previous.label} is not finished: ${errorMessage(err)}; ` +
        `what was done: ${did.join('; ') || 'nothing'}; run restore again once the cause is ` +
        `fixed` +
        (forward ? `, or run upgrade to go forward to ${record.next.version}` : '') +
        copiesKept(record),
    );
  }
  return result(record, 'restored', did);
}

/** Turn a return that cannot be finished into an upgrade to `artifact` from
 * where the database stands: as its backup left it, or as the new version did. */
function goForwardInstead(
  record: UpgradeRecord,
  artifact: ReturnType<typeof verifyExpectedArtifact>,
  noWayBack: string,
): void {
  let schemaVersion: number;
  try {
    ({ schemaVersion } = readDatabaseState(record.databasePath, { check: true }));
  } catch (err) {
    throw new Error(
      `cannot go forward to ${ECHO_CONTEXT_VERSION}: the database does not pass SQLite's ` +
        `check (${errorMessage(err)}), and ${noWayBack}`,
    );
  }
  if (schemaVersion > latestSchemaVersion()) {
    throw new Error(
      `the database is at schema ${schemaVersion}, newer than the ${latestSchemaVersion()} ` +
        `this version supports; go forward with the version that migrated it`,
    );
  }
  if (record.step === 'returned') record.backup = { ...record.backup, holds: null, sha256: null };
  record.next = {
    version: ECHO_CONTEXT_VERSION,
    artifactDigest: artifact.verifiedDigest,
    promotionReceiptDigest: artifact.verifiedPromotionReceiptDigest,
  };
  delete record.error;
  record.startedAt = new Date().toISOString();
  writeRecord(record, record.backup.holds === null ? 'recorded' : 'backed_up');
}

/**
 * Replace the installed version with this one, in place: stop it, back the
 * database up, migrate, swap the plist, start, wait for health. If any of
 * that fails the previous version is put back on the backed-up database.
 */
export async function upgradeLaunchdAgent(options: UpgradeOptions): Promise<UpgradeResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    const label = options.label ?? DEFAULT_LAUNCHD_LABEL;
    const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    const did: string[] = [];
    let record = readUpgradeRecord(label);
    let noWayBack: string | undefined;
    if (record !== undefined && goingBack(record)) {
      try {
        return await restoreInterrupted(record, healthTimeoutMs, did, false);
      } catch (err) {
        noWayBack = errorMessage(err);
      }
    }

    const artifact = verifyExpectedArtifact(
      options.cliPath,
      options.expectedArtifactDigest,
      options.expectedPromotionReceiptDigest,
    );
    const sameArtifact =
      record?.next.promotionReceiptDigest === artifact.verifiedPromotionReceiptDigest;
    if (record !== undefined && noWayBack !== undefined) {
      goForwardInstead(record, artifact, noWayBack);
      did.length = 0;
      did.push(`could not return to ${record.previous.label} (${noWayBack}); going forward instead`);
    } else if (record !== undefined && unfinished(record)) {
      if (!sameArtifact) {
        throw new Error(
          `an upgrade of ${label} to ${record.next.version} was interrupted at "${record.step}"; ` +
            `finish it by running upgrade with that version's artifact, or return to ` +
            `${record.previous.label} with restore`,
        );
      }
      did.push(`found the upgrade interrupted after "${record.step}" and went on from there`);
    } else {
      if (record?.step === 'done' && sameArtifact && installedReceipt(label) === artifact.verifiedPromotionReceiptDigest) {
        return result(record, 'unchanged', [
          `nothing: ${label} was upgraded to this artifact at ${record.updatedAt}`,
        ]);
      }
      record = await recordUpgrade(options, label, artifact, outstanding(record));
      did.push(`recorded the upgrade in ${upgradeRecordPath(label)}`);
    }

    try {
      await goForward(record, options.cliPath, artifact, healthTimeoutMs, did);
    } catch (err) {
      record.error = errorMessage(err);
      did.push(`the upgrade failed: ${record.error}`);
      return await restoreInterrupted(record, healthTimeoutMs, did);
    }
    return result(record, 'upgraded', did);
  } finally {
    operationLock.release();
  }
}

/** Return to the version and database a completed or interrupted upgrade
 * replaced. */
export async function restoreLaunchdAgent(options: {
  label?: string;
  healthTimeoutMs?: number;
}): Promise<UpgradeResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    const label = options.label ?? DEFAULT_LAUNCHD_LABEL;
    const record = readUpgradeRecord(label);
    if (record === undefined) {
      throw new Error(`no upgrade of ${label} is recorded (${upgradeRecordPath(label)})`);
    }
    if (record.step === 'restored') {
      return result(record, 'restored', [
        `nothing: ${record.previous.label} was restored at ${record.updatedAt}`,
      ]);
    }
    return await restoreInterrupted(
      record,
      options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
      [],
    );
  } finally {
    operationLock.release();
  }
}

/** Put the installed version on what a copy kept of the database holds,
 * through the one write path: what the database holds now is copied aside
 * first. Run again after a kill, it does the same from the start. */
export async function restoreFromCopy(options: {
  label?: string;
  folder: string;
  cliPath: string;
  healthTimeoutMs?: number;
}): Promise<UpgradeResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    const label = options.label ?? DEFAULT_LAUNCHD_LABEL;
    const healthTimeoutMs = options.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    const record = readUpgradeRecord(label);
    const copy = outstanding(record).find((each) => samePath(each.path, options.folder));
    if (record === undefined || copy === undefined) {
      throw new Error(
        `${options.folder} is not a copy that the record of ${label} names ` +
          `(${upgradeRecordPath(label)})`,
      );
    }
    if (record.step !== 'done') {
      throw new Error(
        record.step === 'restored'
          ? `${record.previous.label} is on the version the upgrade replaced; run upgrade ` +
            `first, then this command: a copy is brought back onto the new version`
          : `an upgrade of ${record.previous.label} was interrupted at "${record.step}"; ` +
            `finish it first with restore or upgrade`,
      );
    }
    const plistPath = plistPathForLabel(label);
    const plist = readFileSync(plistPath, 'utf8');
    const [, cli] = programOf(plist);
    if (cli !== realpathSync(options.cliPath)) {
      throw new Error(`${label} runs ${cli}; bring a copy back with that release's CLI`);
    }
    const config = configFromPlist(plist);
    const dbPath = realDatabasePath(config.dbPath);
    if (copy.of !== dbPath || !samePath(record.databasePath, dbPath)) {
      throw new Error(`${copy.path} is a copy of ${copy.of}, and ${label} serves ${dbPath}`);
    }
    // Everything that can be checked is, while the service still runs.
    const source = copiedDatabase(copy);
    let holds: DatabaseState;
    try {
      if (source === null) throw new Error('it holds no database file');
      holds = readDatabaseState(source, { check: true });
    } catch (err) {
      throw new Error(
        `the copy in ${copy.path} cannot be brought back: ${errorMessage(err)}; a copy of a ` +
          `damaged database is kept for SQLite's own recovery tools`,
      );
    }
    if (holds.schemaVersion > latestSchemaVersion()) {
      throw new Error(
        `the copy is at schema ${holds.schemaVersion}, newer than the ` +
          `${latestSchemaVersion()} this version supports`,
      );
    }
    const backupFolder = dirname(record.backup.path);
    const room =
      unwritable(backupFolder) ??
      roomObstacle(
        [
          { folder: backupFolder, bytes: sizeOfFiles(dbPath) },
          { folder: dirname(dbPath), bytes: sizeOfFiles(source!) },
        ],
        'bringing the copy back needs',
      );
    if (room !== null) throw new Error(room);

    const did: string[] = [];
    let stopped = false;
    let replaced = false;
    try {
      await stopLaunchdAgentsAndWait([label], config, stopTimeoutMs(healthTimeoutMs));
      // A login must not start the service on a database that is being replaced.
      disableLaunchdAgent(label);
      did.push(`stopped ${label} and proved the port free`);
      stopped = true;
      const restored = await replaceDatabase(
        record,
        { path: source!, holds, name: 'the copy brought back' },
        did,
        () => {
          replaced = true;
        },
      );
      did.push(
        `wrote ${source} over the database: schema ${restored.schemaVersion}, ` +
          `${restored.events} events, quick_check ok`,
      );
      if (restored.schemaVersion < latestSchemaVersion()) {
        const writer = acquireDatabaseAuthority(dbPath);
        try {
          new SqliteStorage(dbPath).close();
          did.push(`migrated the database from schema ${restored.schemaVersion} to ${latestSchemaVersion()}`);
        } finally {
          writer?.release();
        }
      }
      const databaseId = readDatabaseState(dbPath, { check: false }).id;
      if (databaseId === null) throw new Error(`the database has no id: ${dbPath}`);
      const launchConfig = withLaunchIdentity(config, {
        ...readLaunchIdentity(plistPath),
        instanceNonce: randomUUID(),
        databaseId,
      });
      const next = renderLaunchdPlist(label, options.cliPath, launchConfig);
      assertPlistValid(next);
      atomicWrite({ filePath: plistPath, content: next, secretSensitive: true });
      did.push(`wrote ${plistPath} with the database's id`);
      await ensureLaunchdAgentStarted(label, plistPath, config, stopTimeoutMs(healthTimeoutMs));
      const status = await waitForExactStart(label, launchConfig, healthTimeoutMs);
      did.push(`started ${label} and found it ${describeServing(status)}`);
      return result(record, 'brought_back', did);
    } catch (err) {
      let left = 'run the same command again once the cause is fixed';
      if (stopped && !replaced) {
        left = `the database was not replaced, and ${label} was started again`;
        try {
          await ensureLaunchdAgentStarted(label, plistPath, config, stopTimeoutMs(healthTimeoutMs));
        } catch (startErr) {
          left = `the database was not replaced; ${label} could not be started again: ${errorMessage(startErr)}`;
        }
      }
      throw new Error(
        `the copy in ${copy.path} was not brought back: ${errorMessage(err)}; ` +
          `what was done: ${did.join('; ') || 'nothing'}; ${left}${copiesKept(record)}`,
      );
    }
  } finally {
    operationLock.release();
  }
}

/** Refuse an installation under a label, in a home or on a database that an
 * unfinished upgrade names: it would start a service on a database that
 * `restore` or `upgrade` is still to write. */
export function assertNoUnfinishedUpgrade(
  label: string,
  config: Pick<ContextRuntimeConfig, 'home' | 'dbPath'>,
): void {
  const folder = dirname(upgradeRecordPath(label));
  if (!existsSync(folder)) return;
  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith('.upgrade.json')) continue;
    const record = readUpgradeRecord(name.slice(0, -'.upgrade.json'.length));
    if (record === undefined || !unfinished(record)) continue;
    const named =
      label === record.label || label === record.previous.label
        ? `label ${label}`
        : samePath(config.dbPath, record.databasePath)
          ? `database ${record.databasePath}`
          : samePath(config.home, configFromPlist(record.previous.plist).home)
            ? `home ${config.home}`
            : null;
    if (named === null) continue;
    const of = record.label === DEFAULT_LAUNCHD_LABEL ? '' : ` --label ${record.label}`;
    const from =
      record.previous.label === record.label ? '' : ` --from-label ${record.previous.label}`;
    throw new Error(
      `an upgrade of ${record.previous.label} was interrupted at "${record.step}" and its ` +
        `record, ${upgradeRecordPath(record.label)}, names ${named}; finish it first: ` +
        `echo-context restore${of} returns to ${record.previous.label}, and ` +
        `echo-context upgrade${of}${from} with the two digests of ${record.next.version} ` +
        `goes on to it`,
    );
  }
}
