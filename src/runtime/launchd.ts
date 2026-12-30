import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { atomicWrite } from '../echo-home/adapters/atomic-write.js';
import { CAPTURE_OPTIONS } from '../context-adapters/registry.js';
import type { ContextRuntimeConfig } from './config.js';
import { ECHO_CONTEXT_VERSION } from '../version.js';
import { assertWalFitsDatabase } from '../storage/wal-fit.js';
import { backupDatabase, readDatabaseState } from '../storage/backup.js';
import { latestSchemaVersion, SqliteStorage } from '../storage/sqlite.js';
import { acquireDatabaseAuthority } from './database-authority.js';
import { readDatabaseId } from '../storage/database-id.js';
import { verifyPromotionReceipt } from './promotion-receipt.js';
import { acquirePidLock } from './pid-lock.js';

export const DEFAULT_LAUNCHD_LABEL = 'com.echo.context';
export const REQUIRED_AUTHORITY_SAMPLES = 3;

export function advanceAuthorityAcceptanceWindow(
  previousConsecutive: number,
  accepted: boolean,
): number {
  return accepted ? Math.min(previousConsecutive + 1, REQUIRED_AUTHORITY_SAMPLES) : 0;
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
}

export interface LaunchdInstallResult {
  label: string;
  plistPath: string;
  started: boolean;
  /** What the started service reported when it was accepted. */
  status?: ServingStatus;
  instanceNonce: string;
  artifactDigest: string;
  promotionReceiptDigest: string;
  databaseId: string;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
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

export interface LaunchIdentity {
  instanceNonce: string;
  artifactDigest: string;
  promotionReceiptDigest: string;
  databaseId: string;
}

/** Verify the package this CLI belongs to against its promotion receipt:
 * its own files, the tarball it was installed from, the Node it runs under
 * and every file of the installed prefix. */
export function verifyExpectedArtifact(
  cliPath: string,
  expectedArtifactDigest: string,
  expectedPromotionReceiptDigest: string,
): { verifiedDigest: string; verifiedPromotionReceiptDigest: string } {
  const cliRealpath = realpathSync(cliPath);
  const verified = verifyPromotionReceipt({
    startPath: cliRealpath,
    cliPath: cliRealpath,
    expectedArtifactDigest,
    expectedPromotionReceiptDigest,
  });
  return {
    verifiedDigest: verified.receipt.artifactDigest,
    verifiedPromotionReceiptDigest: verified.receiptDigest,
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

async function waitForStoppedEndpoint(
  label: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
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

/** What a daemon reports once it has opened its database and serves:
 * `catching_up` while capture still reads history, which can take far
 * longer than any deadline for a start. */
export type ServingStatus = 'healthy' | 'catching_up';

/** How long a daemon that is still catching up must have served, as one
 * process and with no component unhealthy, to count as started. Providers
 * are caught up one after another, and one that has not begun cannot yet
 * report that it fails. */
const CATCHING_UP_HOLD_MS = 30_000;

/** Wait until the service launchd started for `label` owns the port, has
 * every value in `expected` among its runtime details and no component
 * unhealthy, and either reports `healthy` three times running or has
 * reported `catching_up`, as one process, for `CATCHING_UP_HOLD_MS`. */
export async function waitForStarted(
  label: string,
  config: ContextRuntimeConfig,
  expected: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<ServingStatus> {
  const host = config.host === '::1' ? '[::1]' : config.host;
  const url = `http://${host}:${config.port}/healthz`;
  const deadline = Date.now() + timeoutMs;
  let last = 'not reachable';
  let consecutive = 0;
  let catchingUp = null as { pid: number; since: number } | null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      const body = (await response.json()) as {
        status?: unknown;
        components?: Record<string, { status?: unknown; details?: Record<string, unknown> }>;
      };
      const details = body.components?.['runtime']?.details;
      const exact = Object.entries(expected).every(([key, value]) => details?.[key] === value);
      const process = launchdProcess(label);
      const launchdAccepted =
        process.running &&
        process.pid !== null &&
        pidOwnsListeningSocket(process.pid, config.port);
      // While it catches up a daemon reports `catching_up` even when a
      // component has already failed.
      const unhealthy = Object.entries(body.components ?? {})
        .filter(([, component]) => component?.status === 'unhealthy')
        .map(([name]) => name);
      const accepted = exact && launchdAccepted && unhealthy.length === 0;
      consecutive = advanceAuthorityAcceptanceWindow(
        consecutive,
        accepted && body.status === 'healthy',
      );
      if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return 'healthy';
      if (accepted && body.status === 'catching_up' && process.pid !== null) {
        if (catchingUp?.pid !== process.pid) catchingUp = { pid: process.pid, since: Date.now() };
        if (Date.now() - catchingUp.since >= CATCHING_UP_HOLD_MS) return 'catching_up';
      } else {
        catchingUp = null;
      }
      last =
        `HTTP ${response.status}, status=${String(body.status)}, ` +
        `unhealthy=${unhealthy.join(',') || 'none'}, ` +
        `version=${String(details?.['version'])}, exact_identity=${String(exact)}, ` +
        `launchd_socket_owner=${String(launchdAccepted)}` +
        (catchingUp === null
          ? ''
          : `, catching up for ${Math.floor((Date.now() - catchingUp.since) / 1000)} s of ` +
            `${CATCHING_UP_HOLD_MS / 1000} as one process`);
    } catch (err) {
      consecutive = 0;
      catchingUp = null;
      last = (err as Error).message;
    }
    await delay(250);
  }
  throw new Error(`echo-context did not start as the expected artifact at ${url}: ${last}`);
}

/** How a command reports the status a started service was accepted with. */
export function describeServing(status: ServingStatus): string {
  return status === 'healthy'
    ? 'healthy'
    : `serving and still catching up on session history after ${CATCHING_UP_HOLD_MS / 1000} s ` +
      `with no component unhealthy; a provider that has not begun yet can still fail, so ` +
      `watch status until it says healthy`;
}

/** A start under this build's version and the identity a plist was written with. */
export function waitForExactStart(
  label: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<ServingStatus> {
  const expected = config.identity;
  if (
    expected.instanceNonce === null ||
    expected.artifactDigest === null ||
    expected.promotionReceiptDigest === null ||
    expected.databaseId === null
  ) {
    throw new Error('exact-start acceptance requires launch identity fields');
  }
  return waitForStarted(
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
    ...CAPTURE_OPTIONS.map((capture): [string, string] => [
      capture.toggleEnv,
      String(config.capture[capture.app]?.enabled ?? false),
    ]),
    ...CAPTURE_OPTIONS.map((capture): [string, string] => [
      capture.directoryEnv,
      config.capture[capture.app]?.directory ?? '',
    ]),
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
  if (!existsSync(plistPath) && options.replace === true) {
    // Without its plist there is no port, home or database to keep.
    throw new Error(
      `no launch agent ${label} is installed (${plistPath}); --replace replaces an installed ` +
        `agent and keeps its port, home and database`,
    );
  }
  assertNoOtherAgentOnPort(options.config.port, [label]);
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
      const status = await waitForExactStart(label, launchConfig, options.healthTimeoutMs ?? 300_000);
      return { label, plistPath, started: true, status, ...identity };
    }
    return { label, plistPath, started: false, ...identity };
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
          } else if (start) {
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

export async function installLaunchdAgent(
  options: LaunchdInstallOptions,
): Promise<LaunchdInstallResult> {
  const operationLock = acquireAuthorityOperationLock();
  try {
    return await installLaunchdAgentUnlocked(options);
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

/** Wait until launchd no longer runs `label` and the process it ran no
 * longer listens on the port. Another agent serving that port is no reason
 * to keep a stopped agent's plist. */
function waitForAgentGoneSync(
  label: string,
  pid: number | null,
  endpoint: { host: string; port: number },
  timeoutMs: number,
): void {
  const deadline = Date.now() + timeoutMs;
  let consecutive = 0;
  while (Date.now() < deadline) {
    const process = launchdProcess(label);
    const gone =
      !process.running &&
      process.pid === null &&
      (pid === null || !listeningSocketOwnerPids(endpoint.port).has(pid));
    consecutive = advanceAuthorityAcceptanceWindow(consecutive, gone);
    if (consecutive >= REQUIRED_AUTHORITY_SAMPLES) return;
    const wait = spawnSync('/bin/sleep', ['0.5'], { encoding: 'utf8' });
    if (wait.status !== 0) throw new Error('could not wait for launchd stop confirmation');
  }
  throw new Error(
    `launch agent ${label} did not stop and let go of ${endpoint.host}:${endpoint.port}`,
  );
}

function uninstallLaunchdAgentUnlocked(label = DEFAULT_LAUNCHD_LABEL): string {
  assertLabel(label);
  const plistPath = join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
  if (existsSync(plistPath)) {
    const endpoint = readLaunchdEndpoint(plistPath);
    const { pid } = launchdProcess(label);
    requestLaunchdStop(label);
    waitForAgentGoneSync(label, pid, endpoint, 30_000);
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

function requestLaunchdStop(label: string): void {
  // Target the loaded service identifier, not mutable plist contents.
  runLaunchctl(['bootout', `${launchDomain()}/${label}`], true);
}

export function stopLaunchdAgentAndWait(
  label: string,
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  return stopLaunchdAgentsAndWait([label], config, timeoutMs);
}

/** Boot out every label, then prove each stopped and the port unowned: one
 * label is not proven stopped while another still holds the port. */
export async function stopLaunchdAgentsAndWait(
  labels: readonly string[],
  config: ContextRuntimeConfig,
  timeoutMs: number,
): Promise<void> {
  for (const label of labels) requestLaunchdStop(label);
  for (const label of labels) await waitForStoppedEndpoint(label, config, timeoutMs);
}
