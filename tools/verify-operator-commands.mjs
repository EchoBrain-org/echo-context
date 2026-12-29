#!/usr/bin/env node
// Drives the real operator commands of the package built from this commit:
// daemon run, status, migrate, install, cutover, rollback, recover, uninstall.
// Everything lives in one scratch folder: the installed package, HOME (and so
// the LaunchAgents folder and the operation lock), every database, the session
// files and a spare loopback port.
//
//   node tools/verify-operator-commands.mjs                 against tools/fake-launchctl.mjs
//   node tools/verify-operator-commands.mjs --real-launchd  against the user's launchd domain
//
// The default never calls /bin/launchctl. --real-launchd loads throwaway labels
// (com.echo.context.verify-<random>.*) from the scratch folder into gui/<uid>
// and boots them out again when it ends; it needs the owner's approval and
// skips the interrupted-cutover step, which only the stand-in can stage.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claudeFixture, codexFixture, freePort, rpc } from './smoke-portable-onboarding.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REAL_LAUNCHD = process.argv.includes('--real-launchd');
const COMMAND_TIMEOUT_MS = 120_000;
const SHELL_SECRET = 'operator-shell-secret-0d9c';

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'echo-context-operator-')));
const home = join(scratch, 'user-home');
const launchAgents = join(home, 'Library', 'LaunchAgents');
const fakeState = join(scratch, 'fake-launchd');
const codexDir = join(scratch, 'sessions', 'codex');
const claudeDir = join(scratch, 'sessions', 'claude');
const run = randomBytes(4).toString('hex');
const label = (name) => `com.echo.context.verify-${run}.${name}`;
const labels = ['a', 'b', 'c', 'd'].map(label);
const steps = [];
let foreground;

function fail(message) {
  throw new Error(message);
}

function check(condition, message) {
  if (!condition) fail(message);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function operatorEnvironment(extra = {}) {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    // A credential in the installing shell must not reach the plist.
    ANTHROPIC_API_KEY: SHELL_SECRET,
    ...(REAL_LAUNCHD
      ? {}
      : {
          NODE_OPTIONS: `--import=${join(ROOT, 'tools', 'fake-launchctl.mjs')}`,
          FAKE_LAUNCHD_STATE: fakeState,
        }),
    ...extra,
  };
}

let cliPath;
function cli(args, { env = {}, expectFailure = false } = {}) {
  const result = spawnSync(cliPath, args, {
    encoding: 'utf8',
    env: operatorEnvironment(env),
    timeout: COMMAND_TIMEOUT_MS,
  });
  const failed = result.status !== 0;
  if (failed !== expectFailure) {
    fail(
      `echo-context ${args.join(' ')} ${failed ? 'failed' : 'succeeded unexpectedly'} ` +
        `(status ${result.status}, signal ${result.signal}):\n${result.stderr}${result.stdout}`,
    );
  }
  return result;
}

function runtimeOptions(runtimeHome, port) {
  return [
    '--home',
    runtimeHome,
    '--port',
    String(port),
    '--codex-sessions-dir',
    codexDir,
    '--claude-projects-dir',
    claudeDir,
  ];
}

const database = (runtimeHome) => join(runtimeHome, 'data', 'context.db');

function health(port) {
  const result = spawnSync(cliPath, ['status', '--port', String(port)], {
    encoding: 'utf8',
    env: operatorEnvironment(),
    timeout: COMMAND_TIMEOUT_MS,
  });
  if (result.status !== 0) return undefined;
  const body = JSON.parse(result.stdout).health;
  return body.status === 'healthy' ? body.components.runtime.details : undefined;
}

async function until(description, probe, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 200));
  }
  fail(`timed out waiting for ${description}`);
}

async function stored(port, marker) {
  try {
    const result = await rpc(`http://127.0.0.1:${port}`, 'tools/call', {
      name: 'search_memories',
      arguments: { query: marker, limit: 5 },
    });
    return JSON.parse(result.content[0].text).matches.some((match) =>
      match.content.includes(marker),
    );
  } catch {
    return false;
  }
}

function writeSession(provider, marker) {
  const lines = (provider === 'codex' ? codexFixture : claudeFixture)(marker, scratch);
  // Logs name session files, so the file name must not contain the marker.
  const file = createHash('sha256').update(marker).digest('hex').slice(0, 12);
  const path =
    provider === 'codex'
      ? join(codexDir, '2026', '08', '03', `rollout-2026-08-03T20-00-00-${file}.jsonl`)
      : join(claudeDir, 'project', `${file}.jsonl`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`);
}

function plistPath(name) {
  return join(launchAgents, `${name}.plist`);
}

function plistValue(name, key) {
  return new RegExp(`<key>${key}</key>\\s*<string>([^<]+)</string>`).exec(
    readFileSync(plistPath(name), 'utf8'),
  )?.[1];
}

/** The daemon answering on the port is the one launchd started from this label's plist. */
function servedBy(port, name) {
  const details = health(port);
  return (
    details !== undefined &&
    details.instance_nonce === plistValue(name, 'ECHO_CONTEXT_INSTANCE_NONCE')
  );
}

function receiptStatus(runtimeHome) {
  return JSON.parse(readFileSync(join(runtimeHome, 'state', 'cutover.json'), 'utf8')).status;
}

function liveLaunchdState() {
  const agents = join(userInfo().homedir, 'Library', 'LaunchAgents');
  const files = existsSync(agents)
    ? readdirSync(agents)
        .sort()
        .map((name) => {
          const stat = statSync(join(agents, name));
          return `${name} ${stat.size} ${stat.mtimeMs}`;
        })
    : [];
  const listed = spawnSync('/bin/launchctl', ['list'], { encoding: 'utf8' });
  const jobs = (listed.stdout ?? '')
    .split('\n')
    .map((line) => line.split('\t')[2])
    .filter((name) => name !== undefined && name.includes('echo') && !name.includes(`verify-${run}`))
    .sort();
  return JSON.stringify({ files, jobs });
}

async function step(name, body) {
  const started = Date.now();
  await body();
  steps.push({ step: name, seconds: Number(((Date.now() - started) / 1000).toFixed(1)) });
  process.stderr.write(`ok  ${name}\n`);
}

function cleanUp() {
  if (foreground !== undefined && foreground.exitCode === null) foreground.kill('SIGKILL');
  if (REAL_LAUNCHD) {
    const domain = `gui/${process.getuid()}`;
    for (const name of labels) spawnSync('/bin/launchctl', ['bootout', `${domain}/${name}`]);
  } else if (existsSync(fakeState)) {
    for (const file of readdirSync(fakeState)) {
      const { pid } = JSON.parse(readFileSync(join(fakeState, file), 'utf8'));
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  }
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

async function main() {
  const liveBefore = liveLaunchdState();
  // The session folders exist before any daemon starts, as on a machine that
  // has used both agents; a folder created later is only found by the
  // one-minute discovery pass.
  for (const dir of [home, codexDir, claudeDir]) mkdirSync(dir, { recursive: true });
  const resolvedHome = spawnSync(
    process.execPath,
    ['-e', 'process.stdout.write(require("node:os").homedir())'],
    { encoding: 'utf8', env: operatorEnvironment({ NODE_OPTIONS: '' }) },
  ).stdout;
  check(resolvedHome === home, `commands would not run in the scratch home: ${resolvedHome}`);

  let digests;
  await step('build, pack, install into a scratch prefix and promote', () => {
    const packed = spawnSync('npm', ['pack', '--json', '--pack-destination', scratch], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    if (packed.status !== 0) fail(`npm pack failed:\n${packed.stderr}`);
    const tarball = join(scratch, JSON.parse(packed.stdout)[0].filename);
    const prefix = join(scratch, 'prefix');
    const smoke = spawnSync(
      process.execPath,
      [join(ROOT, 'tools', 'smoke-package.mjs'), tarball, '--prefix', prefix],
      { cwd: ROOT, encoding: 'utf8' },
    );
    if (smoke.status !== 0) fail(`package smoke failed:\n${smoke.stderr}`);
    const receipt = JSON.parse(smoke.stdout.trim().split('\n').at(-1));
    cliPath = join(prefix, 'bin', 'echo-context');
    digests = [
      '--expected-artifact-digest',
      receipt.artifactDigest,
      '--expected-promotion-receipt-digest',
      receipt.promotionReceiptDigest,
    ];
  });

  const port = await freePort();
  const [seedHome, homeA, homeB, homeC, homeD] = ['seed', 'a', 'b', 'c', 'd'].map((name) =>
    join(scratch, 'homes', name),
  );
  const [legacy, next, stale, interrupted] = labels;

  await step('daemon run: start, healthy status, capture, clean stop', async () => {
    let log = '';
    foreground = spawn(cliPath, ['daemon', 'run', ...runtimeOptions(seedHome, port)], {
      env: operatorEnvironment({ NODE_OPTIONS: '' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    foreground.stdout.on('data', (chunk) => (log += chunk));
    foreground.stderr.on('data', (chunk) => (log += chunk));
    await until('the foreground daemon to report healthy', () => health(port));
    writeSession('codex', 'operator-codex-one');
    writeSession('claude', 'operator-claude-one');
    await until('the Codex turn to be stored', () => stored(port, 'operator-codex-one'));
    await until('the Claude turn to be stored', () => stored(port, 'operator-claude-one'));
    const exited = new Promise((resolveExit) => foreground.once('exit', resolveExit));
    foreground.kill('SIGTERM');
    check((await exited) === 0, 'the foreground daemon did not exit 0 on SIGTERM');
    check(health(port) === undefined, 'status still reports healthy after the daemon stopped');
    check(!existsSync(join(seedHome, 'daemon.pid')), 'the PID lock survived a clean stop');
    check(log.includes('"message":"ready"'), 'the daemon did not log that it was ready');
    check(!log.includes('operator-codex-one'), 'the daemon logged captured text');
  });

  await step('migrate: copies the database and leaves the source untouched', () => {
    const before = sha256(database(seedHome));
    const report = JSON.parse(
      cli(['migrate', '--from', database(seedHome), '--to', database(homeA)]).stdout,
    );
    check(report.events === 2 && report.integrity === 'ok', `unexpected report: ${JSON.stringify(report)}`);
    check(sha256(database(seedHome)) === before, 'migrate changed its source database');
  });

  await step('install: writes a plist with no credential and starts a healthy service', () => {
    cli(['install', '--label', legacy, ...runtimeOptions(homeA, port), ...digests]);
    const plist = readFileSync(plistPath(legacy), 'utf8');
    const environment = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)[1];
    const keys = [...environment.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]);
    check(keys.length > 0 && keys.every((key) => key.startsWith('ECHO_CONTEXT_')), `plist environment: ${keys}`);
    check(!plist.includes(SHELL_SECRET), 'the plist carries a credential from the installing shell');
    check(servedBy(port, legacy), 'the installed service is not the one answering');
    cli(['install', '--label', legacy, ...runtimeOptions(homeA, port), ...digests], {
      expectFailure: true,
    });
    check(servedBy(port, legacy), 'a refused second install disturbed the running service');
  });

  await step('the installed service captures new turns', async () => {
    writeSession('claude', 'operator-claude-two');
    await until('the installed service to store a new turn', () =>
      stored(port, 'operator-claude-two'),
    );
  });

  await step('install --replace: restarts the same label and is healthy again', () => {
    const before = plistValue(legacy, 'ECHO_CONTEXT_INSTANCE_NONCE');
    cli(['install', '--replace', '--label', legacy, ...runtimeOptions(homeA, port), ...digests]);
    check(plistValue(legacy, 'ECHO_CONTEXT_INSTANCE_NONCE') !== before, 'the plist was not replaced');
    check(servedBy(port, legacy), 'the replaced service is not the one answering');
  });

  const cutover = (name, runtimeHome) => [
    'cutover',
    '--legacy-label',
    legacy,
    '--legacy-db',
    database(homeA),
    '--label',
    name,
    ...runtimeOptions(runtimeHome, port),
    ...digests,
  ];
  const legacyPlist = () => sha256(plistPath(legacy));

  await step('cutover: the new service takes over and the old plist and database are kept', async () => {
    cli(['migrate', '--from', database(homeA), '--to', database(homeB)]);
    const plistBefore = legacyPlist();
    cli(cutover(next, homeB));
    check(servedBy(port, next), 'the new service is not the one answering after cutover');
    check(receiptStatus(homeB) === 'active_next', `receipt is ${receiptStatus(homeB)}`);
    check(legacyPlist() === plistBefore, 'cutover changed the old plist');
    check(existsSync(database(homeA)), 'cutover removed the old database');
    check(await stored(port, 'operator-claude-two'), 'the new service lost a copied turn');
  });

  await step('rollback: the old service serves again and the new plist and database are kept', async () => {
    cli([
      'rollback',
      '--legacy-label',
      legacy,
      '--label',
      next,
      ...runtimeOptions(homeB, port),
      ...digests,
    ]);
    check(servedBy(port, legacy), 'the old service is not the one answering after rollback');
    check(receiptStatus(homeB) === 'rolled_back', `receipt is ${receiptStatus(homeB)}`);
    check(existsSync(plistPath(next)) && existsSync(database(homeB)), 'rollback removed the new service');
    check(await stored(port, 'operator-claude-two'), 'the old service lost a turn');
  });

  await step('cutover onto a stale copy fails and the old service is serving again', async () => {
    cli(['migrate', '--from', database(homeA), '--to', database(homeC)]);
    writeSession('codex', 'operator-codex-three');
    await until('the old service to store a turn the copy lacks', () =>
      stored(port, 'operator-codex-three'),
    );
    const refused = cli(cutover(stale, homeC), { expectFailure: true });
    check(/stale or unrelated/.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
    check(servedBy(port, legacy), 'the old service was not restored after a failed cutover');
    check(receiptStatus(homeC) === 'cutover_failed', `receipt is ${receiptStatus(homeC)}`);
    check(await stored(port, 'operator-codex-three'), 'the restored service lost a turn');
  });

  if (!REAL_LAUNCHD) {
    await step('recover: finishes a cutover that died after stopping the old service', async () => {
      cli(['migrate', '--from', database(homeA), '--to', database(homeD)]);
      const killed = spawnSync(cliPath, cutover(interrupted, homeD), {
        encoding: 'utf8',
        env: operatorEnvironment({ FAKE_LAUNCHD_KILL_ON_BOOTSTRAP: interrupted }),
        timeout: COMMAND_TIMEOUT_MS,
      });
      check(killed.signal === 'SIGKILL', `the cutover was not interrupted: ${killed.stderr}`);
      check(receiptStatus(homeD) === 'legacy_stopped', `receipt is ${receiptStatus(homeD)}`);
      check(health(port) === undefined, 'something is serving after the interrupted cutover');
      const recovered = JSON.parse(cli(['recover', '--home', homeD, ...digests]).stdout);
      check(recovered.acceptedAuthority === 'legacy', `recover accepted ${recovered.acceptedAuthority}`);
      check(receiptStatus(homeD) === 'cutover_failed', `receipt is ${receiptStatus(homeD)}`);
      check(servedBy(port, legacy), 'the old service is not serving after recover');
      cli(['recover', '--home', homeD, ...digests]);
      check(servedBy(port, legacy), 'a second recover disturbed the old service');
    });
  }

  await step('uninstall: stops the service and removes its plist', () => {
    for (const name of labels) {
      if (!existsSync(plistPath(name))) continue;
      cli(['uninstall', '--label', name]);
      check(!existsSync(plistPath(name)), `uninstall left ${name}.plist`);
    }
    check(health(port) === undefined, 'a service is still answering after uninstall');
    check(readdirSync(launchAgents).length === 0, 'plists remain in the scratch LaunchAgents folder');
  });

  check(liveLaunchdState() === liveBefore, 'the real LaunchAgents folder or loaded echo jobs changed');
  return {
    status: 'passed',
    launchd: REAL_LAUNCHD ? 'real' : 'tools/fake-launchctl.mjs',
    steps,
  };
}

main()
  .then((result) => {
    cleanUp();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  })
  .catch((error) => {
    cleanUp();
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
