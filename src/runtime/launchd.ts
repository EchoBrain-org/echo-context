import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createConnection } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { atomicWrite } from '../echo-home/adapters/atomic-write.js';
import type { ContextRuntimeConfig } from './config.js';
import { ECHO_CONTEXT_VERSION } from '../version.js';
import { inspectSchemaCompatibility } from '../storage/migrate.js';
import { assertWalFitsDatabase } from '../storage/wal-fit.js';
import { backupDatabase, readDatabaseState } from '../storage/backup.js';
import { latestSchemaVersion, SqliteStorage } from '../storage/sqlite.js';
import { acquireDatabaseAuthority } from './database-authority.js';
import {
  authorityReceiptPath,
  createAuthorityReceipt,
  readAuthorityReceipt,
  readDatabaseWatermark,
  sha256File,
  writeAuthorityReceipt,
  type AuthorityArtifactBinding,
  type AuthorityPlistBinding,
  type AuthorityReceipt,
} from './authority-receipt.js';
import { databaseIdentityMatches } from './artifact-identity.js';
import { readDatabaseId } from '../storage/database-id.js';
import { verifyPromotionReceipt } from './promotion-receipt.js';
import { acquirePidLock } from './pid-lock.js';
import { assertCopyContainsCurrentLegacy } from '../migration/copy-lineage.js';

export const DEFAULT_LAUNCHD_LABEL = 'com.echo.context';
export const REQUIRED_AUTHORITY_SAMPLES = 3;

export function advanceAuthorityAcceptanceWindow(
  previousConsecutive: number,
  accepted: boolean,
): number {
  return accepted ? Math.min(previousConsecutive + 1, REQUIRED_AUTHORITY_SAMPLES) : 0;
}

export interface RecoveryStopSample {
  nextLoaded: boolean;
  nextRunning: boolean;
  nextPid: number | null;
  legacyRunning: boolean;
  legacyPid: number | null;
  listenerOwnerPids: ReadonlySet<number>;
  endpointReachable: boolean;
}

/** Recovery converges on the legacy service, which may already hold the
 * shared port, healthy or still starting. The next service is proven stopped
 * by an absent next label plus an endpoint that is either unowned or owned
 * by the positively identified legacy PID alone. */
export function recoveryStopAccepted(sample: RecoveryStopSample): boolean {
  const nextAbsent =
    !sample.nextLoaded && !sample.nextRunning && sample.nextPid === null;
  const endpointUnowned =
    sample.listenerOwnerPids.size === 0 && !sample.endpointReachable;
  const legacyIsSoleOwner =
    sample.legacyRunning &&
    sample.legacyPid !== null &&
    sample.listenerOwnerPids.size === 1 &&
    sample.listenerOwnerPids.has(sample.legacyPid);
  return nextAbsent && (endpointUnowned || legacyIsSoleOwner);
}

/** One per-user lock serializes every launchd authority mutation, even when
 * competing commands point at different candidate homes. */
export function acquireAuthorityOperationLock(
  root = join(homedir(), '.echo-context-authority'),
): ReturnType<typeof acquirePidLock> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(root, 0o700);
  return acquirePidLock(join(root, 'authority-operation.pid'));
}

export interface LaunchdInstallOptions {
  label?: string;
  replace?: boolean;
  start?: boolean;
  cliPath: string;
  expectedArtifactDigest: string;
  expectedPromotionReceiptDigest: string;
  config: ContextRuntimeConfig;
  healthTimeoutMs?: number;
  /** Internal transaction seam: cutover owns legacy restoration itself. */
  restorePreviousOnFailure?: boolean;
}

export interface LaunchdInstallResult {
  label: string;
  plistPath: string;
  started: boolean;
  instanceNonce: string;
  artifactDigest: string;
  promotionReceiptDigest: string;
  databaseId: string;
}

export interface LaunchdCutoverOptions extends LaunchdInstallOptions {
  legacyLabel: string;
  legacyDbPath: string;
}

export interface LaunchdCutoverResult extends LaunchdInstallResult {
  legacyLabel: string;
  rollbackPlistPath: string;
  authorityReceiptPath: string;
}

export interface LaunchdRollbackOptions {
  legacyLabel: string;
  nextLabel?: string;
  cliPath: string;
  expectedArtifactDigest: string;
  expectedPromotionReceiptDigest: string;
  config: ContextRuntimeConfig;
  healthTimeoutMs?: number;
}

export interface LaunchdRecoverOptions {
  cliPath: string;
  expectedArtifactDigest: string;
  expectedPromotionReceiptDigest: string;
  config: ContextRuntimeConfig;
  healthTimeoutMs?: number;
}

export interface AuthorityTransferOps {
  stopLegacy: () => void | Promise<void>;
  startNext: () => void | Promise<void>;
  stopNext: () => void | Promise<void>;
  restoreLegacy: () => void | Promise<void>;
  verifyLegacy: () => void | Promise<void>;
}

export interface AuthorityRollbackOps {
  stopNext: () => void | Promise<void>;
  startLegacy: () => void | Promise<void>;
  verifyLegacy: () => void | Promise<void>;
  stopLegacy: () => void | Promise<void>;
  startNext: () => void | Promise<void>;
  verifyNext: () => void | Promise<void>;
}

export interface AuthorityRecoveryOps {
  stopNext: () => void | Promise<void>;
  restoreLegacy: () => void | Promise<void>;
  verifyLegacy: () => void | Promise<void>;
}

export interface ConfirmedStopOps<T> {
  requestStop: () => void | Promise<void>;
  verifyStopped: () => void | Promise<void>;
  afterStopped: () => T | Promise<T>;
}

/** Serialize stop request, bounded stop proof, then the parity/watermark read. */
export async function executeConfirmedStop<T>(ops: ConfirmedStopOps<T>): Promise<T> {
  await ops.requestStop();
  await ops.verifyStopped();
  return ops.afterStopped();
}

export type AcceptedAuthority = 'legacy' | 'next' | 'ambiguous';

/** Callers must persist a terminal receipt only for a positively accepted
 * authority. */
export class AuthorityTransactionError extends Error {
  readonly operation: 'cutover' | 'rollback' | 'recover';
  readonly acceptedAuthority: AcceptedAuthority;
  readonly failedPhase: string;

  constructor(input: {
    operation: 'cutover' | 'rollback' | 'recover';
    acceptedAuthority: AcceptedAuthority;
    failedPhase: string;
    message: string;
  }) {
    super(input.message);
    this.name = 'AuthorityTransactionError';
    this.operation = input.operation;
    this.acceptedAuthority = input.acceptedAuthority;
    this.failedPhase = input.failedPhase;
  }
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function transactionError(
  operation: AuthorityTransactionError['operation'],
  acceptedAuthority: AcceptedAuthority,
  failedPhase: string,
  message: string,
): AuthorityTransactionError {
  return new AuthorityTransactionError({
    operation,
    acceptedAuthority,
    failedPhase,
    message,
  });
}

/**
 * One owner controls authority transfer. A failed candidate is confirmed
 * stopped before the recorded legacy state is restored, preventing two port
 * owners while preserving an initially stopped legacy service.
 */
export async function executeAuthorityTransfer(
  ops: AuthorityTransferOps,
): Promise<void> {
  try {
    await ops.stopLegacy();
  } catch (primary) {
    try {
      await ops.restoreLegacy();
      await ops.verifyLegacy();
    } catch (restoreErr) {
      throw transactionError(
        'cutover',
        'ambiguous',
        'stop_legacy',
        `${errorMessage(primary)}; legacy stop was ambiguous and restoration failed: ` +
          errorMessage(restoreErr),
      );
    }
    throw transactionError(
      'cutover',
      'legacy',
      'stop_legacy',
      `${errorMessage(primary)}; legacy stop failed and legacy was re-verified`,
    );
  }
  try {
    await ops.startNext();
  } catch (primary) {
    try {
      await ops.stopNext();
    } catch (stopErr) {
      throw transactionError(
        'cutover',
        'ambiguous',
        'stop_rejected_next',
        `${errorMessage(primary)}; candidate stop failed, so legacy state was not restored: ` +
          errorMessage(stopErr),
      );
    }
    try {
      await ops.restoreLegacy();
      await ops.verifyLegacy();
    } catch (restoreErr) {
      throw transactionError(
        'cutover',
        'ambiguous',
        'restore_legacy',
        `${errorMessage(primary)}; legacy restoration failed: ${errorMessage(restoreErr)}`,
      );
    }
    throw transactionError(
      'cutover',
      'legacy',
      'start_next',
      errorMessage(primary),
    );
  }
}

/**
 * Reverting is also transactional: if legacy acceptance fails, stop it and
 * restore the exact next service. A successful return always means legacy is
 * the sole accepted authority.
 */
export async function executeAuthorityRollback(
  ops: AuthorityRollbackOps,
): Promise<void> {
  try {
    await ops.stopNext();
  } catch (primary) {
    try {
      await ops.startNext();
      await ops.verifyNext();
    } catch (restoreErr) {
      throw transactionError(
        'rollback',
        'ambiguous',
        'stop_next',
        `${errorMessage(primary)}; next stop was ambiguous and exact-next restoration failed: ` +
          errorMessage(restoreErr),
      );
    }
    throw transactionError(
      'rollback',
      'next',
      'stop_next',
      `${errorMessage(primary)}; rollback was not attempted and next authority was re-verified`,
    );
  }
  try {
    await ops.startLegacy();
    await ops.verifyLegacy();
  } catch (primary) {
    try {
      await ops.stopLegacy();
    } catch (stopErr) {
      throw transactionError(
        'rollback',
        'ambiguous',
        'stop_rejected_legacy',
        `${errorMessage(primary)}; failed to stop rejected legacy service, so next was not ` +
          `started: ${errorMessage(stopErr)}`,
      );
    }
    try {
      await ops.startNext();
      await ops.verifyNext();
    } catch (restoreErr) {
      throw transactionError(
        'rollback',
        'ambiguous',
        'restore_next',
        `${errorMessage(primary)}; restoring the exact next service also failed: ` +
          `${errorMessage(restoreErr)}; run recover once the cause is fixed, or reinstall the ` +
          `next service with install --replace`,
      );
    }
    throw transactionError(
      'rollback',
      'next',
      'accept_legacy',
      `${errorMessage(primary)}; rollback aborted and next authority was restored`,
    );
  }
}

/** Converge an interrupted cutover on the preserved legacy authority. A
 * legacy service that is not accepted in time is left as it is: stopping it
 * would only move further from the state a later run converges on. */
export async function executeAuthorityRecovery(
  ops: AuthorityRecoveryOps,
): Promise<void> {
  try {
    await ops.stopNext();
  } catch (err) {
    throw transactionError(
      'recover',
      'ambiguous',
      'stop_next',
      `candidate stop could not be confirmed; legacy state was not restored: ${errorMessage(err)}`,
    );
  }
  try {
    await ops.restoreLegacy();
    await ops.verifyLegacy();
  } catch (primary) {
    throw transactionError(
      'recover',
      'ambiguous',
      'accept_legacy',
      `${errorMessage(primary)}; legacy was left as it is, so run recover again once it has ` +
        `settled; if it cannot start, stop and disable it and reinstall the next service ` +
        `with install --replace`,
    );
  }
}

function assertLabel(label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(label)) {
    throw new Error(`invalid launchd label: ${label}`);
  }
}

function xml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function unxml(value: string): string {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

export interface LaunchIdentity {
  instanceNonce: string;
  artifactDigest: string;
  promotionReceiptDigest: string;
  databaseId: string;
}

export function verifyExpectedArtifact(
  cliPath: string,
  expectedArtifactDigest: string,
  expectedPromotionReceiptDigest: string,
): AuthorityArtifactBinding {
  const cliRealpath = realpathSync(cliPath);
  const verified = verifyPromotionReceipt({
    startPath: cliRealpath,
    cliPath: cliRealpath,
    expectedArtifactDigest,
    expectedPromotionReceiptDigest,
  });
  return {
    expectedDigest: expectedArtifactDigest,
    verifiedDigest: verified.receipt.artifactDigest,
    expectedPromotionReceiptDigest,
    verifiedPromotionReceiptDigest: verified.receiptDigest,
    promotionReceiptPath: realpathSync(verified.receiptPath),
    installedTreeDigest: verified.installedTree.digest,
    nodeExecutableRealpath: verified.receipt.nodeExecutable,
    sourceCommit: verified.receipt.sourceCommit,
    cliRealpath,
    packageRootRealpath: verified.receipt.packageRoot,
  };
}

function createLaunchIdentity(
  cliPath: string,
  dbPath: string,
  expectedArtifactDigest: string,
  expectedPromotionReceiptDigest: string,
): LaunchIdentity {
  const verified = verifyExpectedArtifact(
    cliPath,
    expectedArtifactDigest,
    expectedPromotionReceiptDigest,
  );
  const databaseId = readDatabaseId(dbPath);
  if (databaseId === null) throw new Error(`context database has no id: ${dbPath}`);
  return {
    instanceNonce: randomUUID(),
    artifactDigest: verified.verifiedDigest,
    promotionReceiptDigest: verified.verifiedPromotionReceiptDigest,
    databaseId,
  };
}

function plistBinding(path: string): AuthorityPlistBinding {
  return { path: realpathSync(path), sha256: sha256File(path) };
}

function assertInstalledPlistMatches(
  binding: AuthorityPlistBinding,
  label: string,
  cliPath: string,
  config: ContextRuntimeConfig,
  identity: LaunchIdentity,
): void {
  const expected = renderLaunchdPlist(label, cliPath, withLaunchIdentity(config, identity));
  const expectedSha256 = createHash('sha256').update(expected).digest('hex');
  if (binding.sha256 !== expectedSha256) {
    throw new Error('installed next plist does not match the accepted launch configuration');
  }
}

function assertPlistBinding(binding: AuthorityPlistBinding, description: string): void {
  if (!existsSync(binding.path) || realpathSync(binding.path) !== binding.path) {
    throw new Error(`${description} plist path no longer resolves to the recorded file`);
  }
  if (sha256File(binding.path) !== binding.sha256) {
    throw new Error(`${description} plist changed after authority preparation`);
  }
}

function assertArtifactBinding(
  binding: AuthorityArtifactBinding,
  cliPath: string,
  expectedArtifactDigest: string,
  expectedPromotionReceiptDigest: string,
): void {
  const current = verifyExpectedArtifact(
    cliPath,
    expectedArtifactDigest,
    expectedPromotionReceiptDigest,
  );
  if (
    binding.expectedDigest !== current.expectedDigest ||
    binding.verifiedDigest !== current.verifiedDigest ||
    binding.expectedPromotionReceiptDigest !==
      current.expectedPromotionReceiptDigest ||
    binding.verifiedPromotionReceiptDigest !==
      current.verifiedPromotionReceiptDigest ||
    binding.promotionReceiptPath !== current.promotionReceiptPath ||
    binding.installedTreeDigest !== current.installedTreeDigest ||
    binding.nodeExecutableRealpath !== current.nodeExecutableRealpath ||
    binding.sourceCommit !== current.sourceCommit ||
    binding.cliRealpath !== current.cliRealpath ||
    binding.packageRootRealpath !== current.packageRootRealpath
  ) {
    throw new Error('current CLI artifact does not match the recorded authority artifact');
  }
}

function assertDatabaseBinding(path: string, expectedDigest: string, description: string): void {
  if (!databaseIdentityMatches(path, expectedDigest)) {
    throw new Error(`${description} database identity no longer matches the authority receipt`);
  }
}

export function withLaunchIdentity(
  config: ContextRuntimeConfig,
  identity: LaunchIdentity,
): ContextRuntimeConfig {
  return {
    ...config,
    identity: { ...identity },
  };
}

export function readLaunchIdentity(plistPath: string): LaunchIdentity {
  const raw = readFileSync(plistPath, 'utf8');
  const valueAfter = (key: string): string => {
    const pattern = new RegExp(
      `<key>${key}</key>\\s*<string>([A-Za-z0-9-]+)</string>`,
    );
    const value = pattern.exec(raw)?.[1];
    if (value === undefined) {
      throw new Error(`launchd plist is missing exact identity key ${key}: ${plistPath}`);
    }
    return value;
  };
  return {
    instanceNonce: valueAfter('ECHO_CONTEXT_INSTANCE_NONCE'),
    artifactDigest: valueAfter('ECHO_CONTEXT_ARTIFACT_DIGEST'),
    promotionReceiptDigest: valueAfter(
      'ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST',
    ),
    databaseId: valueAfter('ECHO_CONTEXT_DATABASE_ID'),
  };
}

export function launchDomain(): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error('launchd installation requires macOS');
  return `gui/${uid}`;
}

export function plistPathForLabel(label: string): string {
  assertLabel(label);
  return join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
}

function runLaunchctl(args: string[], allowMissing = false): void {
  const result = spawnSync('/bin/launchctl', args, { encoding: 'utf8' });
  if (result.status === 0) return;
  const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
  if (allowMissing && /could not find service|no such process|not found/i.test(detail)) return;
  throw new Error(`launchctl ${args[0] ?? ''} failed${detail.length > 0 ? `: ${detail}` : ''}`);
}

/** Load a launchd definition and explicitly request its first run:
 * `bootstrap` alone does not guarantee an immediate start on every
 * supported macOS. The label is enabled first: one disabled when authority
 * moved away cannot be loaded. */
export function bootstrapAndKickstartLaunchdAgent(
  label: string,
  plistPath: string,
  execute: (args: string[]) => void = runLaunchctl,
): void {
  assertLabel(label);
  const domain = launchDomain();
  execute(['enable', `${domain}/${label}`]);
  execute(['bootstrap', domain, plistPath]);
  // Bare kickstart starts a dormant job without killing one that raced to
  // start from RunAtLoad while bootstrap returned.
  execute(['kickstart', `${domain}/${label}`]);
}

/** launchd loads every enabled agent at login. Two agents on one port must
 * never both be enabled, so one is disabled before the other is enabled. */
export function disableLaunchdAgent(label: string): void {
  runLaunchctl(['disable', `${launchDomain()}/${label}`]);
}

function launchdAgentIsDisabled(label: string): boolean {
  assertLabel(label);
  const result = spawnSync('/bin/launchctl', ['print-disabled', launchDomain()], {
    encoding: 'utf8',
  });
  if (result.error !== undefined || result.status !== 0) {
    throw new Error(`could not read which launchd services are disabled for ${label}`);
  }
  // Older launchd prints `=> true` where current prints `=> disabled`.
  return new RegExp(`"${label.replaceAll('.', '\\.')}" => (?:disabled|true)\\b`).test(
    result.stdout ?? '',
  );
}

/** Refuse while another agent of this package names the same port and can
 * start at login or is loaded now, since launchd starts a loaded agent again
 * even when it is disabled: whichever starts first takes the port, and the
 * commands here manage only the labels they are given. */
export function assertNoOtherAgentOnPort(port: number, managed: readonly string[]): void {
  const folder = join(homedir(), 'Library', 'LaunchAgents');
  if (!existsSync(folder)) return;
  for (const file of readdirSync(folder).sort()) {
    if (!file.endsWith('.plist')) continue;
    let raw: string;
    try {
      raw = readFileSync(join(folder, file), 'utf8');
    } catch (err) {
      // A folder or a dangling link is not an agent.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EISDIR' || code === 'ENOENT') continue;
      throw new Error(
        `could not read ${join(folder, file)} to see whether that launch agent uses ` +
          `port ${port}: ${errorMessage(err)}`,
      );
    }
    const label = /<key>Label<\/key>\s*<string>([^<]+)<\/string>/.exec(raw)?.[1];
    if (
      label === undefined ||
      managed.includes(label) ||
      !new RegExp(`<key>ECHO_CONTEXT_PORT</key>\\s*<string>${port}</string>`).test(raw)
    ) {
      continue;
    }
    if (!launchdAgentIsDisabled(label) || launchdProcess(label).loaded) {
      const target = `${launchDomain()}/${label}`;
      throw new Error(
        `launch agent ${label} also uses port ${port} and can start; ` +
          `disabling it alone leaves it loaded, so run both, in this order: ` +
          `launchctl bootout ${target}; launchctl disable ${target}`,
      );
    }
  }
}

/** An agent of this package names its database in its plist. A cutover from
 * any other ledger would leave behind what that agent has stored. */
function assertLegacyDatabaseIsTheAgents(
  legacyLabel: string,
  legacyPlistPath: string,
  legacyDbPath: string,
): void {
  const recorded = /<key>ECHO_CONTEXT_DB_PATH<\/key>\s*<string>([^<]+)<\/string>/.exec(
    readFileSync(legacyPlistPath, 'utf8'),
  )?.[1];
  if (recorded === undefined) return;
  const agentsDb = unxml(recorded);
  const real = (path: string): string =>
    existsSync(path) ? realpathSync(path) : resolve(path);
  if (real(legacyDbPath) !== real(agentsDb)) {
    throw new Error(
      `--legacy-db ${legacyDbPath} is not the database ${legacyLabel} runs on: ${agentsDb}`,
    );
  }
}

export async function ensureLaunchdAgentStarted(
  label: string,
  plistPath: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  if (serviceIsRunning(label)) return;
  await stopLaunchdAgentAndWait(label, config, timeoutMs);
  bootstrapAndKickstartLaunchdAgent(label, plistPath);
}

export function assertPlistValid(content: string): void {
  const result = spawnSync('/usr/bin/plutil', ['-lint', '-'], {
    input: content,
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    throw new Error(`generated launchd plist is invalid: ${result.stderr || result.stdout}`);
  }
}

function assertContextDatabase(path: string): void {
  if (!existsSync(path)) {
    throw new Error(`context database does not exist: ${path} (run echo-context migrate first)`);
  }
  assertWalFitsDatabase(path);
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try {
    const migrationsDir = join(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      'storage',
      'migrations',
    );
    const compatibility = inspectSchemaCompatibility(db, migrationsDir);
    if (!compatibility.compatible) {
      throw new Error(
        `context database schema ${compatibility.current_version} is newer than supported ` +
          `${compatibility.latest_supported_version}`,
      );
    }
    if (compatibility.current_version !== compatibility.latest_supported_version) {
      throw new Error(
        `context database schema ${compatibility.current_version} is not fully migrated to ` +
          `${compatibility.latest_supported_version} (run echo-context migrate)`,
      );
    }
    const events = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='events'")
      .get();
    if (events === undefined) throw new Error('context database has no events table');
    const checkpoints = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='capture_checkpoints'")
      .get();
    if (checkpoints === undefined) {
      throw new Error('context database has not completed the capture-checkpoint migration');
    }
    const lineage = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='context_copy_lineage'")
      .get();
    if (lineage === undefined) {
      throw new Error('context database was not created by echo-context migrate');
    }
    const result = db.pragma('quick_check') as Array<{ quick_check: string }>;
    if (result.length !== 1 || result[0]?.quick_check !== 'ok') {
      throw new Error('context database failed SQLite quick_check');
    }
  } finally {
    db.close();
  }
}

/** `install` runs on a current database. It creates one that is missing,
 * and backs up and verifies one an older version left before migrating it. */
async function prepareContextDatabase(config: ContextRuntimeConfig): Promise<void> {
  if (!existsSync(config.dbPath)) {
    new SqliteStorage(config.dbPath).close();
    return;
  }
  assertWalFitsDatabase(config.dbPath);
  const { schemaVersion } = readDatabaseState(config.dbPath, { check: true });
  const latest = latestSchemaVersion();
  if (schemaVersion > latest) {
    throw new Error(`context database schema ${schemaVersion} is newer than supported ${latest}`);
  }
  if (schemaVersion === latest) return;
  const backupPath = join(config.home, 'backup', 'context.before-install.db');
  mkdirSync(dirname(backupPath), { recursive: true, mode: 0o700 });
  // Refused while another process writes the database.
  acquireDatabaseAuthority(config.dbPath)?.release();
  await backupDatabase(config.dbPath, backupPath);
  const writer = acquireDatabaseAuthority(config.dbPath);
  try {
    new SqliteStorage(config.dbPath).close();
  } finally {
    writer?.release();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function launchdProcess(
  label: string,
): { loaded: boolean; running: boolean; pid: number | null } {
  const result = spawnSync(
    '/bin/launchctl',
    ['print', `${launchDomain()}/${label}`],
    { encoding: 'utf8' },
  );
  if (result.error !== undefined) {
    throw new Error(`could not inspect launchd service ${label}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const detail = `${result.stderr ?? ''}${result.stdout ?? ''}`.trim();
    if (/could not find service|no such process|not found/i.test(detail)) {
      return { loaded: false, running: false, pid: null };
    }
    throw new Error(
      `could not establish launchd service state for ${label}` +
        (detail.length > 0 ? `: ${detail}` : ''),
    );
  }
  const output = result.stdout ?? '';
  const pidRaw = /\bpid\s*=\s*(\d+)\b/.exec(output)?.[1];
  return {
    loaded: true,
    running: /\bstate\s*=\s*running\b/.test(output),
    pid: pidRaw === undefined ? null : Number(pidRaw),
  };
}

function serviceIsRunning(label: string): boolean {
  return launchdProcess(label).running;
}

function listeningSocketOwnerPids(port: number): ReadonlySet<number> {
  const result = spawnSync(
    '/usr/sbin/lsof',
    ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fp'],
    { encoding: 'utf8' },
  );
  if (result.error !== undefined) {
    throw new Error(`could not inspect TCP listener ownership: ${result.error.message}`);
  }
  const pids = new Set(
    (result.stdout ?? '')
      .split('\n')
      .filter((line) => /^p\d+$/.test(line))
      .map((line) => Number(line.slice(1))),
  );
  if (result.status === 0) return pids;
  if (result.status === 1 && pids.size === 0 && (result.stderr ?? '').trim() === '') {
    return pids;
  }
  throw new Error('could not establish TCP listener ownership');
}

function pidOwnsListeningSocket(pid: number, port: number): boolean {
  return listeningSocketOwnerPids(port).has(pid);
}

function canConnect(host: string, port: number, timeoutMs = 1_000): Promise<boolean> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const settle = (connected: boolean): void => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(connected);
    };
    socket.once('connect', () => settle(true));
    socket.once('error', () => settle(false));
    socket.setTimeout(timeoutMs, () => settle(false));
  });
}

async function endpointReportsHealthy(config: ContextRuntimeConfig): Promise<boolean> {
  try {
    const host = config.host === '::1' ? '[::1]' : config.host;
    const response = await fetch(`http://${host}:${config.port}/healthz`, {
      signal: AbortSignal.timeout(2_000),
    });
    const body = (await response.json()) as { status?: unknown };
    return response.ok && (body.status === 'healthy' || body.status === 'ok');
  } catch {
    return false;
  }
}

async function waitForLegacyAuthority(
  label: string,
  expectedPlist: AuthorityPlistBinding,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
    assertPlistBinding(expectedPlist, 'legacy');
    const endpointHealthy = await endpointReportsHealthy(config);
    const process = launchdProcess(label);
    const accepted =
      process.running &&
      process.pid !== null &&
      pidOwnsListeningSocket(process.pid, config.port) &&
      endpointHealthy &&
      (await canConnect(config.host, config.port));
    consecutive = advanceAuthorityAcceptanceWindow(consecutive, accepted);
    if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return;
    await delay(500);
  }
  throw new Error(
    `legacy launch agent ${label} did not remain running and reachable on ` +
      `${config.host}:${config.port}`,
  );
}

async function waitForNextStoppedForRecovery(
  nextLabel: string,
  legacyLabel: string,
  expectedLegacyPlist: AuthorityPlistBinding,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
    assertPlistBinding(expectedLegacyPlist, 'legacy');
    const next = launchdProcess(nextLabel);
    const legacy = launchdProcess(legacyLabel);
    const listenerOwnerPids = listeningSocketOwnerPids(config.port);
    const endpointReachable = await canConnect(config.host, config.port);
    const accepted = recoveryStopAccepted({
      nextLoaded: next.loaded,
      nextRunning: next.running,
      nextPid: next.pid,
      legacyRunning: legacy.running,
      legacyPid: legacy.pid,
      listenerOwnerPids,
      endpointReachable,
    });
    consecutive = advanceAuthorityAcceptanceWindow(consecutive, accepted);
    if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return;
    await delay(500);
  }
  throw new Error(
    `launch agent ${nextLabel} was not proven absent while either the endpoint was unowned ` +
      `or recorded legacy ${legacyLabel} was its sole owner at ` +
      `${config.host}:${config.port}`,
  );
}

async function waitForStoppedEndpoint(
  label: string,
  expectedPlist: AuthorityPlistBinding | undefined,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
    if (expectedPlist !== undefined) assertPlistBinding(expectedPlist, label);
    const process = launchdProcess(label);
    const stoppedAndUnowned =
      !process.running &&
      process.pid === null &&
      listeningSocketOwnerPids(config.port).size === 0 &&
      !(await canConnect(config.host, config.port));
    consecutive = advanceAuthorityAcceptanceWindow(consecutive, stoppedAndUnowned);
    if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return;
    await delay(500);
  }
  throw new Error(
    `launch agent ${label} did not remain stopped with an unowned endpoint at ` +
      `${config.host}:${config.port}`,
  );
}

function waitForLegacyStoppedState(
  label: string,
  expectedPlist: AuthorityPlistBinding,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  return waitForStoppedEndpoint(label, expectedPlist, config, timeoutMs);
}

/** Wait until the service launchd started for `label` owns the port and
 * reports healthy with every value in `expected` among its runtime details,
 * three times running. */
export async function waitForHealth(
  label: string,
  config: ContextRuntimeConfig,
  expected: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<void> {
  const host = config.host === '::1' ? '[::1]' : config.host;
  const url = `http://${host}:${config.port}/healthz`;
  const deadline = Date.now() + timeoutMs;
  let last = 'not reachable';
  let consecutive = 0;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      const body = (await response.json()) as {
        status?: unknown;
        components?: { runtime?: { details?: Record<string, unknown> } };
      };
      const details = body.components?.runtime?.details;
      const exact = Object.entries(expected).every(([key, value]) => details?.[key] === value);
      const process = launchdProcess(label);
      const launchdAccepted =
        process.running &&
        process.pid !== null &&
        pidOwnsListeningSocket(process.pid, config.port);
      const accepted = response.ok && body.status === 'healthy' && exact && launchdAccepted;
      consecutive = advanceAuthorityAcceptanceWindow(consecutive, accepted);
      if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return;
      last =
        `HTTP ${response.status}, status=${String(body.status)}, ` +
        `version=${String(details?.['version'])}, exact_identity=${String(exact)}, ` +
        `launchd_socket_owner=${String(launchdAccepted)}`;
    } catch (err) {
      consecutive = 0;
      last = (err as Error).message;
    }
    await delay(250);
  }
  throw new Error(`echo-context did not become exact-artifact healthy at ${url}: ${last}`);
}

/** Health under this build's version and the identity a plist was written with. */
export function waitForExactHealth(
  label: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  const expected = config.identity;
  if (
    expected.instanceNonce === null ||
    expected.artifactDigest === null ||
    expected.promotionReceiptDigest === null ||
    expected.databaseId === null
  ) {
    throw new Error('exact-health acceptance requires launch identity fields');
  }
  return waitForHealth(
    label,
    config,
    {
      version: ECHO_CONTEXT_VERSION,
      instance_nonce: expected.instanceNonce,
      artifact_digest: expected.artifactDigest,
      promotion_receipt_digest: expected.promotionReceiptDigest,
      database_id: expected.databaseId,
    },
    timeoutMs,
  );
}

function environmentEntries(config: ContextRuntimeConfig): Array<[string, string]> {
  const entries: Array<[string, string]> = [
    ['ECHO_CONTEXT_HOME', config.home],
    ['ECHO_CONTEXT_DATA_DIR', config.dataDir],
    ['ECHO_CONTEXT_DB_PATH', config.dbPath],
    ['ECHO_CONTEXT_HOST', config.host],
    ['ECHO_CONTEXT_PORT', String(config.port)],
    ['ECHO_CONTEXT_CAPTURE_CODEX', String(config.capture.codex)],
    ['ECHO_CONTEXT_CAPTURE_CLAUDE', String(config.capture.claudeCode)],
    ['ECHO_CONTEXT_CODEX_SESSIONS_DIR', config.capture.codexSessionsDir],
    ['ECHO_CONTEXT_CLAUDE_PROJECTS_DIR', config.capture.claudeProjectsDir],
  ];
  if (config.identity.instanceNonce !== null) {
    entries.push(['ECHO_CONTEXT_INSTANCE_NONCE', config.identity.instanceNonce]);
  }
  if (config.identity.artifactDigest !== null) {
    entries.push(['ECHO_CONTEXT_ARTIFACT_DIGEST', config.identity.artifactDigest]);
  }
  if (config.identity.promotionReceiptDigest !== null) {
    entries.push([
      'ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST',
      config.identity.promotionReceiptDigest,
    ]);
  }
  if (config.identity.databaseId !== null) {
    entries.push(['ECHO_CONTEXT_DATABASE_ID', config.identity.databaseId]);
  }
  return entries;
}

export function renderLaunchdPlist(
  label: string,
  cliPath: string,
  config: ContextRuntimeConfig,
): string {
  assertLabel(label);
  const envXml = environmentEntries(config)
    .map(([key, value]) => `      <key>${xml(key)}</key>\n      <string>${xml(value)}</string>`)
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>${xml(label)}</string>
    <key>ProgramArguments</key>
    <array>
      <string>${xml(realpathSync(process.execPath))}</string>
      <string>${xml(realpathSync(cliPath))}</string>
      <string>daemon</string>
      <string>run</string>
    </array>
    <key>WorkingDirectory</key>
    <string>${xml(config.home)}</string>
    <key>EnvironmentVariables</key>
    <dict>
${envXml}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <!-- launchd file descriptors are never rotated safely in-process. Runtime
         state is exposed through /healthz, so prevent unbounded local logs. -->
    <key>StandardOutPath</key>
    <string>/dev/null</string>
    <key>StandardErrorPath</key>
    <string>/dev/null</string>
  </dict>
</plist>
`;
}

async function installLaunchdAgentUnlocked(
  options: LaunchdInstallOptions,
): Promise<LaunchdInstallResult> {
  const label = options.label ?? DEFAULT_LAUNCHD_LABEL;
  assertLabel(label);
  const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  if (existsSync(plistPath) && options.replace !== true) {
    throw new Error(`launch agent already exists: ${plistPath} (pass --replace to replace it)`);
  }
  if (!existsSync(options.cliPath)) throw new Error(`installed CLI entry does not exist: ${options.cliPath}`);
  await prepareContextDatabase(options.config);
  const identity = createLaunchIdentity(
    options.cliPath,
    options.config.dbPath,
    options.expectedArtifactDigest,
    options.expectedPromotionReceiptDigest,
  );
  const launchConfig = withLaunchIdentity(options.config, identity);

  mkdirSync(dirname(plistPath), { recursive: true });
  mkdirSync(options.config.home, { recursive: true });
  const previousPlist = existsSync(plistPath) ? readFileSync(plistPath, 'utf8') : null;
  const nextPlist = renderLaunchdPlist(label, options.cliPath, launchConfig);
  assertPlistValid(nextPlist);

  const start = options.start ?? true;
  const authorityStopTimeoutMs = Math.min(options.healthTimeoutMs ?? 30_000, 30_000);
  const wasDisabled = start && previousPlist !== null && launchdAgentIsDisabled(label);
  try {
    if (previousPlist !== null && options.replace === true) {
      await stopLaunchdAgentAndWait(label, options.config, authorityStopTimeoutMs);
    }
    atomicWrite({ filePath: plistPath, content: nextPlist, secretSensitive: true });
    if (start) {
      bootstrapAndKickstartLaunchdAgent(label, plistPath);
      await waitForExactHealth(label, launchConfig, options.healthTimeoutMs ?? 300_000);
    }
    return { label, plistPath, started: start, ...identity };
  } catch (err) {
    const recoveryErrors: string[] = [];
    let candidateStopped = false;
    try {
      await stopLaunchdAgentAndWait(label, options.config, authorityStopTimeoutMs);
      candidateStopped = true;
    } catch (recoveryErr) {
      recoveryErrors.push(`candidate bootout: ${errorMessage(recoveryErr)}`);
    }
    if (!candidateStopped && previousPlist === null) {
      // Its plist stays on disk, so it would start at the next login.
      try {
        disableLaunchdAgent(label);
      } catch (recoveryErr) {
        recoveryErrors.push(`candidate disable: ${errorMessage(recoveryErr)}`);
      }
    }
    if (candidateStopped) {
      try {
        if (previousPlist !== null) {
          atomicWrite({ filePath: plistPath, content: previousPlist, secretSensitive: true });
          if (wasDisabled) {
            disableLaunchdAgent(label);
          } else if (start && options.restorePreviousOnFailure !== false) {
            await ensureLaunchdAgentStarted(
              label,
              plistPath,
              options.config,
              authorityStopTimeoutMs,
            );
          }
        } else if (existsSync(plistPath)) {
          unlinkSync(plistPath);
        }
      } catch (recoveryErr) {
        recoveryErrors.push(`plist restoration: ${errorMessage(recoveryErr)}`);
      }
    }
    if (recoveryErrors.length > 0) {
      throw new Error(
        `${errorMessage(err)}; install rollback failed: ${recoveryErrors.join('; ')}`,
      );
    }
    throw err;
  }
}

/** Installing the label a cutover receipt names as next moves authority to
 * it outside a cutover. That is allowed only once the legacy agent cannot
 * start, and the receipt then records the reinstalled service as accepted. */
export async function installLaunchdAgent(
  options: LaunchdInstallOptions,
): Promise<LaunchdInstallResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    const label = options.label ?? DEFAULT_LAUNCHD_LABEL;
    const start = options.start ?? true;
    const receipt =
      start && existsSync(authorityReceiptPath(options.config.home))
        ? readAuthorityReceipt(options.config.home)
        : undefined;
    const supersedes = receipt?.nextLabel === label ? receipt : undefined;
    if (
      supersedes !== undefined &&
      existsSync(plistPathForLabel(supersedes.legacyLabel)) &&
      !launchdAgentIsDisabled(supersedes.legacyLabel)
    ) {
      const target = `${launchDomain()}/${supersedes.legacyLabel}`;
      throw new Error(
        `launch agent ${supersedes.legacyLabel} shares this endpoint and can still start; ` +
          `stop and disable it first: launchctl bootout ${target}; launchctl disable ${target}`,
      );
    }
    assertNoOtherAgentOnPort(options.config.port, [label]);
    const installed = await installLaunchdAgentUnlocked(options);
    if (supersedes !== undefined) {
      writeAuthorityReceipt(options.config.home, {
        ...supersedes,
        status: 'active_next',
        artifact: verifyExpectedArtifact(
          options.cliPath,
          options.expectedArtifactDigest,
          options.expectedPromotionReceiptDigest,
        ),
        runtime: receiptRuntime(options.config),
        nextPlist: plistBinding(installed.plistPath),
        nextDbAtRollback: undefined,
        updatedAt: new Date().toISOString(),
        lastError: undefined,
      });
    }
    return installed;
  } finally {
    operationLock.release();
  }
}

function readLaunchdEndpoint(plistPath: string): { host: string; port: number } {
  const raw = readFileSync(plistPath, 'utf8');
  const stringValue = (key: string): string | undefined =>
    new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(raw)?.[1];
  const host = stringValue('ECHO_CONTEXT_HOST');
  const port = Number(stringValue('ECHO_CONTEXT_PORT'));
  if (
    (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error(`launchd plist has no valid loopback endpoint: ${plistPath}`);
  }
  return { host, port };
}

function waitForStoppedEndpointSync(
  label: string,
  endpoint: { host: string; port: number },
  timeoutMs: number,
): void {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
    const process = launchdProcess(label);
    const stoppedAndUnowned =
      !process.running &&
      process.pid === null &&
      listeningSocketOwnerPids(endpoint.port).size === 0;
    consecutive = advanceAuthorityAcceptanceWindow(consecutive, stoppedAndUnowned);
    if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return;
    const wait = spawnSync('/bin/sleep', ['0.5'], { encoding: 'utf8' });
    if (wait.status !== 0) throw new Error('could not wait for launchd stop confirmation');
  }
  throw new Error(
    `launch agent ${label} did not remain stopped with an unowned endpoint at ` +
      `${endpoint.host}:${endpoint.port}`,
  );
}

function uninstallLaunchdAgentUnlocked(label = DEFAULT_LAUNCHD_LABEL): string {
  assertLabel(label);
  const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  if (existsSync(plistPath)) {
    const endpoint = readLaunchdEndpoint(plistPath);
    requestLaunchdStop(label);
    waitForStoppedEndpointSync(label, endpoint, 30_000);
    unlinkSync(plistPath);
  }
  return plistPath;
}

export function uninstallLaunchdAgent(label = DEFAULT_LAUNCHD_LABEL): string {
  const operationLock = acquireAuthorityOperationLock();
  try {
    return uninstallLaunchdAgentUnlocked(label);
  } finally {
    operationLock.release();
  }
}

function receiptRuntime(config: ContextRuntimeConfig): AuthorityReceipt['runtime'] {
  return {
    home: resolve(config.home),
    dbPath: realpathSync(config.dbPath),
    host: config.host,
    port: config.port,
  };
}

function assertReceiptRuntime(
  receipt: AuthorityReceipt,
  config: ContextRuntimeConfig,
): void {
  if (
    receipt.runtime.home !== resolve(config.home) ||
    receipt.runtime.dbPath !== realpathSync(config.dbPath) ||
    receipt.runtime.host !== config.host ||
    receipt.runtime.port !== config.port
  ) {
    throw new Error(
      'runtime home, database, host, and port must match the recorded accepted endpoint',
    );
  }
}

function configForReceipt(
  config: ContextRuntimeConfig,
  receipt: AuthorityReceipt,
): ContextRuntimeConfig {
  return {
    ...config,
    home: receipt.runtime.home,
    dbPath: receipt.runtime.dbPath,
    host: receipt.runtime.host,
    port: receipt.runtime.port,
  };
}

function assertReceiptBindings(input: {
  receipt: AuthorityReceipt;
  cliPath: string;
  expectedArtifactDigest: string;
  expectedPromotionReceiptDigest: string;
  legacyPlistPath: string;
  nextPlistPath?: string;
}): void {
  const { receipt } = input;
  assertArtifactBinding(
    receipt.artifact,
    input.cliPath,
    input.expectedArtifactDigest,
    input.expectedPromotionReceiptDigest,
  );
  assertPlistBinding(receipt.legacyPlist, 'legacy');
  if (receipt.legacyPlist.path !== realpathSync(input.legacyPlistPath)) {
    throw new Error('legacy plist path does not match the authority receipt');
  }
  assertDatabaseBinding(receipt.legacyDb.path, receipt.legacyDb.identityDigest, 'legacy');
  assertDatabaseBinding(
    receipt.nextDbBefore.path,
    receipt.nextDbBefore.identityDigest,
    'next',
  );
  if (receipt.runtime.dbPath !== receipt.nextDbBefore.path) {
    throw new Error('recorded runtime database does not match the prepared next database');
  }
  if (receipt.nextPlist !== undefined) {
    assertPlistBinding(receipt.nextPlist, 'next');
    if (
      input.nextPlistPath !== undefined &&
      receipt.nextPlist.path !== realpathSync(input.nextPlistPath)
    ) {
      throw new Error('next plist path does not match the authority receipt');
    }
    const identity = readLaunchIdentity(receipt.nextPlist.path);
    if (
      identity.artifactDigest !== receipt.artifact.verifiedDigest ||
      identity.promotionReceiptDigest !==
        receipt.artifact.verifiedPromotionReceiptDigest ||
      readDatabaseId(receipt.nextDbBefore.path) !== identity.databaseId
    ) {
      throw new Error('next launch identity does not match the authority receipt');
    }
  }
}

/** A stop is proven within 30 s. Becoming healthy may take a catch-up over
 * the whole history, and the legacy service gets as long for it as the next. */
function authorityTimeouts(healthTimeoutMs: number | undefined): {
  healthMs: number;
  stopMs: number;
} {
  return {
    healthMs: healthTimeoutMs ?? 300_000,
    stopMs: Math.min(healthTimeoutMs ?? 30_000, 30_000),
  };
}

function requestLaunchdStop(label: string): void {
  // Target the loaded service identifier, not mutable plist contents.
  runLaunchctl(['bootout', `${launchDomain()}/${label}`], true);
}

function stopLaunchdAgentAndThen<T>(
  label: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
  afterStopped: () => T | Promise<T>,
): Promise<T> {
  return executeConfirmedStop({
    requestStop: () => requestLaunchdStop(label),
    verifyStopped: () => waitForStoppedEndpoint(label, undefined, config, timeoutMs),
    afterStopped,
  });
}

export function stopLaunchdAgentAndWait(
  label: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  return stopLaunchdAgentAndThen(label, config, timeoutMs, () => undefined);
}

/** Boot out every label, then prove each stopped and the port unowned: one
 * label is not proven stopped while another still holds the port. */
export async function stopLaunchdAgentsAndWait(
  labels: readonly string[],
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  for (const label of labels) requestLaunchdStop(label);
  for (const label of labels) await waitForStoppedEndpoint(label, undefined, config, timeoutMs);
}

function stopNextForRecoveryAndThen<T>(
  nextLabel: string,
  legacyLabel: string,
  legacyPlist: AuthorityPlistBinding,
  config: ContextRuntimeConfig,
  timeoutMs: number,
  afterStopped: () => T | Promise<T>,
): Promise<T> {
  return executeConfirmedStop({
    requestStop: () => requestLaunchdStop(nextLabel),
    verifyStopped: () =>
      waitForNextStoppedForRecovery(
        nextLabel,
        legacyLabel,
        legacyPlist,
        config,
        timeoutMs,
      ),
    afterStopped,
  });
}

/** Put the legacy agent back as the cutover found it, running or stopped,
 * enabled or disabled. The next agent is disabled first. A receipt written
 * before enablement was recorded leaves a stopped agent's enablement alone. */
async function restoreRecordedLegacyState(
  receipt: AuthorityReceipt,
  plistPath: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  const label = receipt.legacyLabel;
  disableLaunchdAgent(receipt.nextLabel);
  if (receipt.legacyInitiallyRunning) {
    await ensureLaunchdAgentStarted(label, plistPath, config, timeoutMs);
  } else {
    await stopLaunchdAgentAndWait(label, config, timeoutMs);
  }
  if (receipt.legacyInitiallyEnabled === true) {
    runLaunchctl(['enable', `${launchDomain()}/${label}`]);
  } else if (receipt.legacyInitiallyEnabled === false) {
    disableLaunchdAgent(label);
  }
}

/** A legacy service gets as long to become healthy as a next one does; a
 * stop is proven within the shorter stop deadline. */
function verifyRecordedLegacyState(
  initiallyRunning: boolean,
  label: string,
  plist: AuthorityPlistBinding,
  config: ContextRuntimeConfig,
  timeouts: { healthMs: number; stopMs: number },
): Promise<void> {
  return initiallyRunning
    ? waitForLegacyAuthority(label, plist, config, timeouts.healthMs)
    : waitForLegacyStoppedState(label, plist, config, timeouts.stopMs);
}

/**
 * Transfer authority from a preserved legacy launch agent to the
 * echo-context artifact. The legacy plist is never deleted and is restored
 * to its recorded running or stopped state if installation or health
 * acceptance fails.
 */
async function cutoverLaunchdAgentUnlocked(
  options: LaunchdCutoverOptions,
): Promise<LaunchdCutoverResult> {
  const nextLabel = options.label ?? DEFAULT_LAUNCHD_LABEL;
  assertLabel(nextLabel);
  assertLabel(options.legacyLabel);
  if (nextLabel === options.legacyLabel) {
    throw new Error('new and legacy launchd labels must differ');
  }
  const legacyPlistPath = plistPathForLabel(options.legacyLabel);
  if (!existsSync(legacyPlistPath)) {
    throw new Error(`legacy rollback plist does not exist: ${legacyPlistPath}`);
  }
  if (resolve(options.legacyDbPath) === resolve(options.config.dbPath)) {
    throw new Error('legacy and next database paths must differ');
  }
  assertLegacyDatabaseIsTheAgents(options.legacyLabel, legacyPlistPath, options.legacyDbPath);
  assertNoOtherAgentOnPort(options.config.port, [nextLabel, options.legacyLabel]);
  assertContextDatabase(options.config.dbPath);
  const artifact = verifyExpectedArtifact(
    options.cliPath,
    options.expectedArtifactDigest,
    options.expectedPromotionReceiptDigest,
  );
  const legacyPlist = plistBinding(legacyPlistPath);
  const timeouts = authorityTimeouts(options.healthTimeoutMs);
  const authorityStopTimeoutMs = timeouts.stopMs;
  const legacyInitiallyRunning = serviceIsRunning(options.legacyLabel);
  await verifyRecordedLegacyState(
    legacyInitiallyRunning,
    options.legacyLabel,
    legacyPlist,
    options.config,
    timeouts,
  );
  let receipt: AuthorityReceipt = createAuthorityReceipt({
    home: options.config.home,
    legacyLabel: options.legacyLabel,
    nextLabel,
    legacyInitiallyRunning,
    legacyInitiallyEnabled: !launchdAgentIsDisabled(options.legacyLabel),
    artifact,
    runtime: receiptRuntime(options.config),
    legacyPlist,
    legacyDbPath: options.legacyDbPath,
    nextDbPath: options.config.dbPath,
    replaceTerminal: options.replace,
  });

  let installed: LaunchdInstallResult | undefined;
  let receiptPath: string | undefined;
  try {
    await executeAuthorityTransfer({
      stopLegacy: async () => {
        assertReceiptBindings({
          receipt,
          cliPath: options.cliPath,
          expectedArtifactDigest: options.expectedArtifactDigest,
          expectedPromotionReceiptDigest:
            options.expectedPromotionReceiptDigest,
          legacyPlistPath,
        });
        disableLaunchdAgent(nextLabel);
        await stopLaunchdAgentAndThen(
          options.legacyLabel,
          options.config,
          authorityStopTimeoutMs,
          () => {
            assertCopyContainsCurrentLegacy(options.legacyDbPath, options.config.dbPath);
            receipt = {
              ...receipt,
              status: 'legacy_stopped',
              legacyDb: readDatabaseWatermark(options.legacyDbPath),
              updatedAt: new Date().toISOString(),
            };
            writeAuthorityReceipt(options.config.home, receipt);
          },
        );
        disableLaunchdAgent(options.legacyLabel);
      },
      startNext: async () => {
        assertReceiptBindings({
          receipt,
          cliPath: options.cliPath,
          expectedArtifactDigest: options.expectedArtifactDigest,
          expectedPromotionReceiptDigest:
            options.expectedPromotionReceiptDigest,
          legacyPlistPath,
        });
        installed = await installLaunchdAgentUnlocked({
          ...options,
          label: nextLabel,
          start: true,
          restorePreviousOnFailure: false,
        });
        const nextPlist = plistBinding(installed.plistPath);
        assertInstalledPlistMatches(
          nextPlist,
          nextLabel,
          options.cliPath,
          options.config,
          installed,
        );
        receipt = {
          ...receipt,
          status: 'active_next',
          nextPlist,
          updatedAt: new Date().toISOString(),
          lastError: undefined,
        };
        receiptPath = writeAuthorityReceipt(options.config.home, receipt);
      },
      stopNext: () =>
        stopLaunchdAgentAndWait(nextLabel, options.config, authorityStopTimeoutMs),
      restoreLegacy: () =>
        restoreRecordedLegacyState(
          receipt,
          legacyPlistPath,
          options.config,
          authorityStopTimeoutMs,
        ),
      verifyLegacy: () =>
        verifyRecordedLegacyState(
          receipt.legacyInitiallyRunning,
          options.legacyLabel,
          legacyPlist,
          options.config,
          timeouts,
        ),
    });
  } catch (err) {
    const acceptance =
      err instanceof AuthorityTransactionError ? err.acceptedAuthority : 'ambiguous';
    receipt = {
      ...receipt,
      status: acceptance === 'legacy' ? 'cutover_failed' : 'cutover_ambiguous',
      updatedAt: new Date().toISOString(),
      lastError: errorMessage(err),
    };
    try {
      writeAuthorityReceipt(options.config.home, receipt);
    } catch (receiptErr) {
      throw transactionError(
        'cutover',
        acceptance,
        'persist_failure_state',
        `${errorMessage(err)}; ${acceptance === 'legacy' ? 'legacy was accepted' : 'authority is ambiguous'} ` +
          `but its receipt could not be written: ${errorMessage(receiptErr)}`,
      );
    }
    throw err;
  }
  if (installed === undefined) {
    throw new Error('authority transfer completed without an installed next agent');
  }
  if (receiptPath === undefined) {
    throw new Error('authority transfer completed without an active receipt');
  }
  return {
    ...installed,
    legacyLabel: options.legacyLabel,
    rollbackPlistPath: legacyPlistPath,
    authorityReceiptPath: receiptPath,
  };
}

export async function cutoverLaunchdAgent(
  options: LaunchdCutoverOptions,
): Promise<LaunchdCutoverResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    return await cutoverLaunchdAgentUnlocked(options);
  } finally {
    operationLock.release();
  }
}

/** Revert authority to the preserved legacy plist without deleting either
 * definition. An interrupted rollback is finished by running it again. */
async function rollbackLaunchdCutoverUnlocked(
  options: LaunchdRollbackOptions,
): Promise<{
  legacyLabel: string;
  nextLabel: string;
  reverseMerged: false;
  preservedNextDbPath: string;
  stateDiverged: boolean;
}> {
  const nextLabel = options.nextLabel ?? DEFAULT_LAUNCHD_LABEL;
  assertLabel(nextLabel);
  assertLabel(options.legacyLabel);
  const legacyPlistPath = plistPathForLabel(options.legacyLabel);
  const nextPlistPath = plistPathForLabel(nextLabel);
  if (!existsSync(legacyPlistPath)) {
    throw new Error(`legacy rollback plist does not exist: ${legacyPlistPath}`);
  }
  if (!existsSync(nextPlistPath)) {
    throw new Error(`next launchd plist does not exist: ${nextPlistPath}`);
  }
  let receipt = readAuthorityReceipt(options.config.home);
  if (receipt.status !== 'active_next' && receipt.status !== 'rollback_ambiguous') {
    throw new Error(
      `rollback requires an active_next authority receipt, found ${receipt.status}`,
    );
  }
  if (receipt.legacyLabel !== options.legacyLabel || receipt.nextLabel !== nextLabel) {
    throw new Error('rollback labels do not match the recorded authority receipt');
  }
  assertReceiptRuntime(receipt, options.config);
  assertReceiptBindings({
    receipt,
    cliPath: options.cliPath,
    expectedArtifactDigest: options.expectedArtifactDigest,
    expectedPromotionReceiptDigest: options.expectedPromotionReceiptDigest,
    legacyPlistPath,
    nextPlistPath,
  });
  if (receipt.nextPlist === undefined) {
    throw new Error('active_next receipt has no accepted next plist binding');
  }
  const nextConfig = withLaunchIdentity(options.config, readLaunchIdentity(nextPlistPath));
  const timeouts = authorityTimeouts(options.healthTimeoutMs);
  const authorityStopTimeoutMs = timeouts.stopMs;
  let nextAtRollback: ReturnType<typeof readDatabaseWatermark> | undefined;
  receipt = {
    ...receipt,
    status: 'rollback_ambiguous',
    nextDbAtRollback: undefined,
    updatedAt: new Date().toISOString(),
    lastError: undefined,
  };
  writeAuthorityReceipt(options.config.home, receipt);
  try {
    await executeAuthorityRollback({
      stopNext: async () => {
        nextAtRollback = await stopNextForRecoveryAndThen(
          nextLabel,
          options.legacyLabel,
          receipt.legacyPlist,
          options.config,
          authorityStopTimeoutMs,
          () => readDatabaseWatermark(options.config.dbPath),
        );
        disableLaunchdAgent(nextLabel);
      },
      startLegacy: () =>
        ensureLaunchdAgentStarted(
          options.legacyLabel,
          legacyPlistPath,
          options.config,
          authorityStopTimeoutMs,
        ),
      verifyLegacy: () =>
        waitForLegacyAuthority(
          options.legacyLabel,
          receipt.legacyPlist,
          options.config,
          timeouts.healthMs,
        ),
      stopLegacy: async () => {
        await stopLaunchdAgentAndWait(
          options.legacyLabel,
          options.config,
          authorityStopTimeoutMs,
        );
        disableLaunchdAgent(options.legacyLabel);
      },
      startNext: () =>
        ensureLaunchdAgentStarted(
          nextLabel,
          nextPlistPath,
          options.config,
          authorityStopTimeoutMs,
        ),
      verifyNext: () =>
        waitForExactHealth(nextLabel, nextConfig, timeouts.healthMs),
    });
  } catch (err) {
    const acceptance =
      err instanceof AuthorityTransactionError ? err.acceptedAuthority : 'ambiguous';
    receipt = {
      ...receipt,
      status: acceptance === 'next' ? 'active_next' : 'rollback_ambiguous',
      nextDbAtRollback: nextAtRollback,
      updatedAt: new Date().toISOString(),
      lastError: errorMessage(err),
    };
    try {
      writeAuthorityReceipt(options.config.home, receipt);
    } catch (receiptErr) {
      throw transactionError(
        'rollback',
        acceptance,
        'persist_failure_state',
        `${errorMessage(err)}; ${acceptance === 'next' ? 'next was accepted' : 'authority is ambiguous'} ` +
          `but its receipt could not be written: ${errorMessage(receiptErr)}`,
      );
    }
    throw err;
  }
  if (nextAtRollback === undefined) {
    throw transactionError(
      'rollback',
      'legacy',
      'snapshot_stopped_next',
      'legacy was accepted, but the stopped next database watermark was not captured; run recover',
    );
  }
  receipt = {
    ...receipt,
    status: 'rolled_back',
    nextDbAtRollback: nextAtRollback,
    updatedAt: new Date().toISOString(),
  };
  try {
    writeAuthorityReceipt(options.config.home, receipt);
  } catch (err) {
    throw transactionError(
      'rollback',
      'legacy',
      'persist_rolled_back',
      `legacy was accepted, but rolled_back receipt persistence failed; run recover: ` +
        errorMessage(err),
    );
  }
  return {
    legacyLabel: options.legacyLabel,
    nextLabel,
    reverseMerged: false,
    preservedNextDbPath: nextAtRollback.path,
    stateDiverged: nextAtRollback.lastRowid !== receipt.nextDbBefore.lastRowid,
  };
}

export interface LaunchdRecoverResult {
  status: AuthorityReceipt['status'];
  acceptedAuthority: 'legacy' | 'next';
  legacyLabel: string;
  nextLabel: string;
  authorityReceiptPath: string;
  /** Why an interrupted rollback could not be finished, when recover went
   * back to the next service the operator was leaving. */
  rollbackNotFinished?: string;
}

/** recover exits with this when it settled on the service an interrupted
 * rollback was leaving, so a script does not go on as if it had rolled back. */
export const RECOVER_RETURNED_TO_NEXT_EXIT_CODE = 2;

async function recoverLaunchdAuthorityUnlocked(
  options: LaunchdRecoverOptions,
): Promise<LaunchdRecoverResult> {
  let receipt = readAuthorityReceipt(options.config.home);
  if (receipt.runtime.home !== resolve(options.config.home)) {
    throw new Error('recovery home does not match the recorded authority home');
  }
  const legacyPlistPath = plistPathForLabel(receipt.legacyLabel);
  const nextPlistPath = plistPathForLabel(receipt.nextLabel);
  if (!existsSync(legacyPlistPath)) {
    throw new Error(`legacy rollback plist does not exist: ${legacyPlistPath}`);
  }
  assertReceiptBindings({
    receipt,
    cliPath: options.cliPath,
    expectedArtifactDigest: options.expectedArtifactDigest,
    expectedPromotionReceiptDigest: options.expectedPromotionReceiptDigest,
    legacyPlistPath,
    nextPlistPath,
  });
  const runtimeConfig = configForReceipt(options.config, receipt);
  const receiptPath = authorityReceiptPath(options.config.home);

  if (receipt.status === 'active_next') {
    if (receipt.nextPlist === undefined) {
      throw new Error('active_next receipt has no accepted next plist binding');
    }
    const nextConfig = withLaunchIdentity(
      runtimeConfig,
      readLaunchIdentity(receipt.nextPlist.path),
    );
    await waitForExactHealth(
      receipt.nextLabel,
      nextConfig,
      authorityTimeouts(options.healthTimeoutMs).healthMs,
    );
    return {
      status: receipt.status,
      acceptedAuthority: 'next',
      legacyLabel: receipt.legacyLabel,
      nextLabel: receipt.nextLabel,
      authorityReceiptPath: receiptPath,
    };
  }

  const timeouts = authorityTimeouts(options.healthTimeoutMs);
  if (receipt.status === 'cutover_failed' || receipt.status === 'rolled_back') {
    await verifyRecordedLegacyState(
      receipt.status === 'rolled_back' || receipt.legacyInitiallyRunning,
      receipt.legacyLabel,
      receipt.legacyPlist,
      runtimeConfig,
      timeouts,
    );
    return {
      status: receipt.status,
      acceptedAuthority: 'legacy',
      legacyLabel: receipt.legacyLabel,
      nextLabel: receipt.nextLabel,
      authorityReceiptPath: receiptPath,
    };
  }

  if (receipt.status === 'rollback_ambiguous') {
    let rollbackNotFinished: string | undefined;
    try {
      await rollbackLaunchdCutoverUnlocked({
        legacyLabel: receipt.legacyLabel,
        nextLabel: receipt.nextLabel,
        cliPath: options.cliPath,
        expectedArtifactDigest: options.expectedArtifactDigest,
        expectedPromotionReceiptDigest: options.expectedPromotionReceiptDigest,
        config: runtimeConfig,
        healthTimeoutMs: options.healthTimeoutMs,
      });
    } catch (err) {
      // A rollback that restored and re-verified the next service has settled.
      const settledOnNext =
        err instanceof AuthorityTransactionError &&
        err.acceptedAuthority === 'next' &&
        err.failedPhase !== 'persist_failure_state';
      if (!settledOnNext) throw err;
      rollbackNotFinished = errorMessage(err);
    }
    const settled = readAuthorityReceipt(options.config.home);
    return {
      status: settled.status,
      acceptedAuthority: settled.status === 'active_next' ? 'next' : 'legacy',
      legacyLabel: receipt.legacyLabel,
      nextLabel: receipt.nextLabel,
      authorityReceiptPath: receiptPath,
      ...(rollbackNotFinished !== undefined ? { rollbackNotFinished } : {}),
    };
  }

  const authorityStopTimeoutMs = timeouts.stopMs;
  // Keep the phase until authority is terminally accepted.
  receipt = { ...receipt, updatedAt: new Date().toISOString() };
  writeAuthorityReceipt(options.config.home, receipt);

  try {
    await executeAuthorityRecovery({
      stopNext: () =>
        stopNextForRecoveryAndThen(
          receipt.nextLabel,
          receipt.legacyLabel,
          receipt.legacyPlist,
          runtimeConfig,
          authorityStopTimeoutMs,
          () => undefined,
        ),
      restoreLegacy: () =>
        restoreRecordedLegacyState(
          receipt,
          legacyPlistPath,
          runtimeConfig,
          authorityStopTimeoutMs,
        ),
      verifyLegacy: () =>
        verifyRecordedLegacyState(
          receipt.legacyInitiallyRunning,
          receipt.legacyLabel,
          receipt.legacyPlist,
          runtimeConfig,
          timeouts,
        ),
    });
  } catch (err) {
    receipt = {
      ...receipt,
      updatedAt: new Date().toISOString(),
      lastError: errorMessage(err),
    };
    try {
      writeAuthorityReceipt(options.config.home, receipt);
    } catch (receiptErr) {
      throw transactionError(
        'recover',
        'ambiguous',
        'persist_ambiguity',
        `${errorMessage(err)}; recovery receipt also failed: ${errorMessage(receiptErr)}`,
      );
    }
    throw err;
  }

  receipt = {
    ...receipt,
    status: 'cutover_failed',
    updatedAt: new Date().toISOString(),
    lastError: undefined,
  };
  try {
    writeAuthorityReceipt(options.config.home, receipt);
  } catch (err) {
    throw transactionError(
      'recover',
      'legacy',
      'persist_recovery',
      `legacy was accepted, but recovery receipt persistence failed; retry recover: ` +
        errorMessage(err),
    );
  }
  return {
    status: receipt.status,
    acceptedAuthority: 'legacy',
    legacyLabel: receipt.legacyLabel,
    nextLabel: receipt.nextLabel,
    authorityReceiptPath: receiptPath,
  };
}

export async function recoverLaunchdAuthority(
  options: LaunchdRecoverOptions,
): Promise<LaunchdRecoverResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    return await recoverLaunchdAuthorityUnlocked(options);
  } finally {
    operationLock.release();
  }
}

export async function rollbackLaunchdCutover(
  options: LaunchdRollbackOptions,
): ReturnType<typeof rollbackLaunchdCutoverUnlocked> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    return await rollbackLaunchdCutoverUnlocked(options);
  } finally {
    operationLock.release();
  }
}
