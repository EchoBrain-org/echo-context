#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { assertOptions } from './runtime/cli-options.js';
import { resolveContextRuntimeConfig } from './runtime/config.js';
import { runContextDaemon } from './runtime/context-runtime.js';
import {
  DEFAULT_LAUNCHD_LABEL,
  installLaunchdAgent,
  uninstallLaunchdAgent,
} from './runtime/launchd.js';
import {
  assertNoUnfinishedUpgrade,
  restoreLaunchdAgent,
  upgradeLaunchdAgent,
} from './runtime/upgrade.js';
import { ECHO_CONTEXT_VERSION } from './version.js';

function print(value: unknown): void {
  process.stdout.write(`${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}\n`);
}

function option(args: readonly string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const value = args[at + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new Error(`${name} requires a value`);
  }
  return value;
}

function has(args: readonly string[], name: string): boolean {
  return args.includes(name);
}

const RUNTIME_VALUE_OPTIONS = ['--home', '--db', '--host', '--port'] as const;
const CAPTURE_VALUE_OPTIONS = [
  '--codex-sessions-dir',
  '--claude-projects-dir',
] as const;
const CAPTURE_FLAG_OPTIONS = [
  '--capture-codex',
  '--no-capture-codex',
  '--capture-claude',
  '--no-capture-claude',
] as const;

function applyToggle(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  enabledFlag: string,
  disabledFlag: string,
  envKey: string,
): void {
  const enabled = has(args, enabledFlag);
  const disabled = has(args, disabledFlag);
  if (enabled && disabled) {
    throw new Error(`${enabledFlag} and ${disabledFlag} are mutually exclusive`);
  }
  if (enabled) env[envKey] = 'true';
  if (disabled) env[envKey] = 'false';
}

/** `--health-timeout SECONDS`: how long a started service gets to report healthy. */
function healthTimeoutMs(args: readonly string[]): number | undefined {
  const raw = option(args, '--health-timeout');
  if (raw === undefined) return undefined;
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error('--health-timeout takes a number of seconds above zero');
  }
  return seconds * 1000;
}

function digests(
  command: string,
  args: readonly string[],
): { expectedArtifactDigest: string; expectedPromotionReceiptDigest: string } {
  const expectedArtifactDigest = option(args, '--expected-artifact-digest');
  if (expectedArtifactDigest === undefined) {
    throw new Error(`${command} requires --expected-artifact-digest SHA256`);
  }
  const expectedPromotionReceiptDigest = option(args, '--expected-promotion-receipt-digest');
  if (expectedPromotionReceiptDigest === undefined) {
    throw new Error(`${command} requires --expected-promotion-receipt-digest SHA256`);
  }
  return { expectedArtifactDigest, expectedPromotionReceiptDigest };
}

function configEnvironment(args: readonly string[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  const home = option(args, '--home');
  const db = option(args, '--db');
  const host = option(args, '--host');
  const port = option(args, '--port');
  const codexSessionsDir = option(args, '--codex-sessions-dir');
  const claudeProjectsDir = option(args, '--claude-projects-dir');
  if (home !== undefined) env['ECHO_CONTEXT_HOME'] = home;
  if (db !== undefined) env['ECHO_CONTEXT_DB_PATH'] = db;
  if (host !== undefined) env['ECHO_CONTEXT_HOST'] = host;
  if (port !== undefined) env['ECHO_CONTEXT_PORT'] = port;
  if (codexSessionsDir !== undefined) {
    env['ECHO_CONTEXT_CODEX_SESSIONS_DIR'] = codexSessionsDir;
  }
  if (claudeProjectsDir !== undefined) {
    env['ECHO_CONTEXT_CLAUDE_PROJECTS_DIR'] = claudeProjectsDir;
  }
  applyToggle(args, env, '--capture-codex', '--no-capture-codex', 'ECHO_CONTEXT_CAPTURE_CODEX');
  applyToggle(args, env, '--capture-claude', '--no-capture-claude', 'ECHO_CONTEXT_CAPTURE_CLAUDE');
  return env;
}

function help(): string {
  return `echo-context ${ECHO_CONTEXT_VERSION}

Usage:
  echo-context daemon run [runtime and capture options]
  echo-context status [--host HOST] [--port PORT]
  echo-context install --expected-artifact-digest SHA256 --expected-promotion-receipt-digest SHA256 [--label LABEL] [--replace] [--no-start] [--health-timeout SECONDS] [runtime options]
  echo-context upgrade --expected-artifact-digest SHA256 --expected-promotion-receipt-digest SHA256 [--label LABEL] [--from-label OLD_LABEL] [--backup-dir PATH] [--health-timeout SECONDS]
  echo-context restore [--label LABEL] [--health-timeout SECONDS]
  echo-context uninstall [--label LABEL]
  echo-context version

Runtime options: --home PATH --db PATH --host LOOPBACK_HOST --port PORT
Capture options: --[no-]capture-codex --[no-]capture-claude
  --codex-sessions-dir PATH --claude-projects-dir PATH
`;
}

async function status(args: readonly string[]): Promise<void> {
  const config = resolveContextRuntimeConfig(configEnvironment(args));
  const host = config.host === '::1' ? '[::1]' : config.host;
  const url = `http://${host}:${config.port}/healthz`;
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
  } catch (err) {
    print({ status: 'unreachable', url, message: (err as Error).message });
    process.exitCode = 1;
    return;
  }
  const body = (await response.json()) as unknown;
  print({ url, http_status: response.status, health: body });
  if (!response.ok) process.exitCode = 1;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const command = args[0];
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    print(help());
    return;
  }
  if (command === 'version' || command === '--version' || command === '-v') {
    if (args.length !== 1) throw new Error(`unknown option: ${args[1]}`);
    print(ECHO_CONTEXT_VERSION);
    return;
  }

  if (command === 'daemon' && args[1] === 'run') {
    const daemonArgs = args.slice(2);
    assertOptions(
      daemonArgs,
      [...RUNTIME_VALUE_OPTIONS, ...CAPTURE_VALUE_OPTIONS],
      CAPTURE_FLAG_OPTIONS,
    );
    await runContextDaemon(resolveContextRuntimeConfig(configEnvironment(daemonArgs)));
    return;
  }

  if (command === 'status') {
    const statusArgs = args.slice(1);
    assertOptions(statusArgs, RUNTIME_VALUE_OPTIONS);
    await status(statusArgs);
    return;
  }

  if (command === 'install') {
    const installArgs = args.slice(1);
    assertOptions(
      installArgs,
      [
        ...RUNTIME_VALUE_OPTIONS,
        ...CAPTURE_VALUE_OPTIONS,
        '--label',
        '--health-timeout',
        '--expected-artifact-digest',
        '--expected-promotion-receipt-digest',
      ],
      ['--replace', '--no-start', ...CAPTURE_FLAG_OPTIONS],
    );
    const config = resolveContextRuntimeConfig(configEnvironment(installArgs));
    const label = option(installArgs, '--label') ?? DEFAULT_LAUNCHD_LABEL;
    assertNoUnfinishedUpgrade(label);
    const result = await installLaunchdAgent({
      cliPath: fileURLToPath(import.meta.url),
      ...digests('install', installArgs),
      config,
      label,
      replace: has(installArgs, '--replace'),
      start: !has(installArgs, '--no-start'),
      healthTimeoutMs: healthTimeoutMs(installArgs),
    });
    print(result);
    return;
  }

  if (command === 'upgrade') {
    const upgradeArgs = args.slice(1);
    assertOptions(upgradeArgs, [
      '--label',
      '--from-label',
      '--backup-dir',
      '--health-timeout',
      '--expected-artifact-digest',
      '--expected-promotion-receipt-digest',
    ]);
    const upgraded = await upgradeLaunchdAgent({
      cliPath: fileURLToPath(import.meta.url),
      ...digests('upgrade', upgradeArgs),
      label: option(upgradeArgs, '--label'),
      fromLabel: option(upgradeArgs, '--from-label'),
      backupDir: option(upgradeArgs, '--backup-dir'),
      healthTimeoutMs: healthTimeoutMs(upgradeArgs),
    });
    print(upgraded);
    if (upgraded.outcome === 'restored') {
      process.stderr.write(
        `echo-context: the upgrade failed and ${upgraded.label} was put back: ${upgraded.error}\n`,
      );
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'restore') {
    const restoreArgs = args.slice(1);
    assertOptions(restoreArgs, ['--label', '--health-timeout']);
    print(
      await restoreLaunchdAgent({
        label: option(restoreArgs, '--label'),
        healthTimeoutMs: healthTimeoutMs(restoreArgs),
      }),
    );
    return;
  }

  if (command === 'uninstall') {
    const uninstallArgs = args.slice(1);
    assertOptions(uninstallArgs, ['--label']);
    const label = option(uninstallArgs, '--label') ?? DEFAULT_LAUNCHD_LABEL;
    print({ removed: uninstallLaunchdAgent(label), label });
    return;
  }

  throw new Error(`unknown command: ${args.join(' ')}`);
}

main().catch((err: unknown) => {
  process.stderr.write(`echo-context: ${(err as Error).message}\n`);
  process.exitCode = 1;
});
