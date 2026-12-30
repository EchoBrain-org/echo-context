#!/usr/bin/env node
// Drives the real operator commands of the package built from this commit:
// daemon run, status, migrate, install, cutover, rollback, recover, uninstall.
// Everything lives in one scratch folder: the installed package, HOME (and so
// the LaunchAgents folder and the operation lock), every database, the session
// files and a spare loopback port.
//
//   node tools/verify-operator-commands.mjs                  against tools/fake-launchctl.mjs
//   node tools/verify-operator-commands.mjs --never-healthy  also a cutover and a replacement
//                                                            whose daemon never answers; the CLI
//                                                            waits five minutes for each
//   node tools/verify-operator-commands.mjs --real-launchd   against the user's launchd domain
//   node tools/verify-operator-commands.mjs --previous PREFIX
//                                                            upgrade from the release installed
//                                                            and promoted in PREFIX, which is
//                                                            only read. Without it the previous
//                                                            version is this build promoted into
//                                                            a second prefix, and the step that
//                                                            needs an older schema is skipped.
//
// The default never calls /bin/launchctl. An interrupted run stops what it
// started and removes its folder; a killed one is cleaned up by the next run.
//
// --real-launchd loads throwaway labels (com.echo.context.verify-<random>.*)
// from the scratch folder into gui/<uid> and boots them out again when it
// ends. It needs the owner's approval, skips every step that stages a failure
// (only the stand-in can), and leaves one enabled/disabled entry per label in
// launchd's own store, which launchd offers no way to remove.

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
import Database from 'better-sqlite3';
import { claudeFixture, codexFixture, freePort, rpc } from './smoke-portable-onboarding.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const REAL_LAUNCHD = process.argv.includes('--real-launchd');
const NEVER_HEALTHY = process.argv.includes('--never-healthy');
const PREVIOUS_PREFIX = process.argv.includes('--previous')
  ? process.argv[process.argv.indexOf('--previous') + 1]
  : undefined;
const COMMAND_TIMEOUT_MS = 120_000;
// The CLI gives a new service five minutes to become healthy.
const HEALTH_WAIT_TIMEOUT_MS = 420_000;
const SHELL_SECRET = 'operator-shell-secret-0d9c';
const SCRATCH_PREFIX = 'echo-context-operator-';
const STAND_IN = join(ROOT, 'tools', 'fake-launchctl.mjs');

const steps = [];
const children = new Set();
let scratch;
let home;
let launchAgents;
let fakeState;
let codexDir;
let claudeDir;
let labels = [];
let cliPath;

function fail(message) {
  throw new Error(message);
}

function check(condition, message) {
  if (!condition) fail(message);
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function commandLine(pid) {
  return spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout ?? '';
}

/** Kill the processes a run recorded in `dir`, if they are still its own:
 * a recorded pid may since have been given to an unrelated program. */
function stopProcessesOf(dir) {
  const pids = [];
  const state = join(dir, 'fake-launchd');
  if (existsSync(state)) {
    for (const file of readdirSync(state).filter((name) => name.endsWith('.json'))) {
      pids.push(JSON.parse(readFileSync(join(state, file), 'utf8')).pid);
    }
  }
  if (existsSync(join(dir, 'foreground.pid'))) {
    pids.push(Number(readFileSync(join(dir, 'foreground.pid'), 'utf8')));
  }
  for (const pid of pids) {
    if (Number.isInteger(pid) && pid > 0 && alive(pid) && commandLine(pid).includes(dir)) {
      process.kill(pid, 'SIGKILL');
    }
  }
}

/** Remove what a run killed outright left behind. A folder is stale when the
 * process that made it is gone; one without an owner is not this tool's to judge. */
function removeStaleRuns() {
  const base = realpathSync(tmpdir());
  for (const name of readdirSync(base).filter((entry) => entry.startsWith(SCRATCH_PREFIX))) {
    const dir = join(base, name);
    const ownerFile = join(dir, 'owner.pid');
    if (!existsSync(ownerFile)) continue;
    const owner = Number(readFileSync(ownerFile, 'utf8'));
    if (alive(owner) && commandLine(owner).includes('verify-operator-commands')) continue;
    if (existsSync(join(dir, 'real-launchd'))) {
      process.stderr.write(`left alone: ${dir} holds launch agents loaded into the real launchd\n`);
      continue;
    }
    stopProcessesOf(dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    process.stderr.write(`removed what an earlier killed run left: ${dir}\n`);
  }
}

function operatorEnvironment(extra = {}) {
  return {
    PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
    HOME: home,
    // A credential in the installing shell must not reach the plist or a receipt.
    ANTHROPIC_API_KEY: SHELL_SECRET,
    ...(REAL_LAUNCHD
      ? {}
      : { NODE_OPTIONS: `--import=${STAND_IN}`, FAKE_LAUNCHD_STATE: fakeState }),
    ...extra,
  };
}

/** Run a program to its end without blocking this process, so a signal sent
 * to this script is handled while the program runs. */
function run(command, args, { env, timeoutMs = COMMAND_TIMEOUT_MS, cwd } = {}) {
  return new Promise((resolveRun) => {
    const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      children.delete(child);
      resolveRun({ status: null, signal: null, stdout, stderr: `${stderr}${error.message}` });
    });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      children.delete(child);
      resolveRun({ status, signal, stdout, stderr });
    });
  });
}

async function cli(args, { env = {}, expectFailure = false, timeoutMs, bin = cliPath } = {}) {
  const result = await run(bin, args, { env: operatorEnvironment(env), timeoutMs });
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

/** The schema and every event of a database, read without writing to it. */
function contents(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return createHash('sha256')
      .update(
        JSON.stringify([
          db.prepare('SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name').all(),
          db.prepare('SELECT rowid, * FROM events ORDER BY rowid').all(),
        ]),
      )
      .digest('hex');
  } finally {
    db.close();
  }
}

async function health(port) {
  const result = await run(cliPath, ['status', '--port', String(port)], {
    env: operatorEnvironment(),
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

/** What a database holds, read without writing to it: its schema version,
 * whether SQLite finds it sound, and a digest of every event. */
function ledger(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const rows = db
      .prepare('SELECT id, source, timestamp, content, metadata FROM events ORDER BY rowid')
      .all();
    return {
      schema: db.pragma('user_version', { simple: true }),
      sound: db.pragma('quick_check', { simple: true }) === 'ok',
      events: rows.length,
      digest: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
      holding: (marker) => rows.filter((row) => row.content.includes(marker)).length,
    };
  } finally {
    db.close();
  }
}

/** The result a command printed, or what it said instead of one. */
function printed(result) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    return fail(`the command printed no result:\n${result.stderr}${result.stdout}`);
  }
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
async function servedBy(port, name) {
  const details = await health(port);
  return (
    details !== undefined &&
    details.instance_nonce === plistValue(name, 'ECHO_CONTEXT_INSTANCE_NONCE')
  );
}

/** Every address a TCP socket is listening on at this port, as the operating
 * system reports it: `127.0.0.1:PORT`, or `*:PORT` for every interface. */
function listeners(port) {
  const listed = spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-Fn'], {
    encoding: 'utf8',
  });
  return [
    ...new Set(
      (listed.stdout ?? '')
        .split('\n')
        .filter((line) => line.startsWith('n'))
        .map((line) => line.slice(1)),
    ),
  ];
}

/** `launchctl` as the operator types it, answered by launchd or its stand-in. */
function launchctl(args) {
  return REAL_LAUNCHD
    ? run('/bin/launchctl', args, { env: operatorEnvironment() })
    : run(
        process.execPath,
        [
          '-e',
          'const { status, stdout, stderr } = require("node:child_process").spawnSync("/bin/launchctl", process.argv.slice(1), { encoding: "utf8" }); process.stdout.write(stdout); process.stderr.write(stderr); process.exitCode = status;',
          ...args,
        ],
        { env: operatorEnvironment() },
      );
}

function receiptStatus(runtimeHome) {
  return JSON.parse(readFileSync(join(runtimeHome, 'state', 'cutover.json'), 'utf8')).status;
}

/** Whether launchd, or its stand-in, has the label loaded. */
function loaded(name) {
  if (!REAL_LAUNCHD) return existsSync(join(fakeState, `${name}.json`));
  return (
    spawnSync('/bin/launchctl', ['print', `gui/${process.getuid()}/${name}`], { encoding: 'utf8' })
      .status === 0
  );
}

/** No file the commands wrote, receipts included, holds the shell's credential. */
function checkNoCredentialWritten() {
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (statSync(path).size < 1024 * 1024 && readFileSync(path).includes(SHELL_SECRET)) {
        fail(`${path} holds a credential from the installing shell`);
      }
    }
  };
  for (const dir of [join(scratch, 'homes'), home]) if (existsSync(dir)) visit(dir);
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
    .filter(
      (name) => name !== undefined && name.includes('echo') && !name.includes('.verify-'),
    )
    .sort();
  return JSON.stringify({ files, jobs });
}

async function step(name, body) {
  const started = Date.now();
  await body();
  steps.push({ step: name, seconds: Number(((Date.now() - started) / 1000).toFixed(1)) });
  process.stderr.write(`ok  ${name}\n`);
}

let cleaned = false;
function cleanUp() {
  if (cleaned || scratch === undefined) return;
  cleaned = true;
  for (const child of children) child.kill('SIGKILL');
  if (REAL_LAUNCHD) {
    const domain = `gui/${process.getuid()}`;
    for (const name of labels) spawnSync('/bin/launchctl', ['bootout', `${domain}/${name}`]);
    const remaining = labels.filter((name) => {
      for (let waited = 0; waited < 10_000 && loaded(name); waited += 250) {
        spawnSync('/bin/sleep', ['0.25']);
      }
      return loaded(name);
    });
    if (remaining.length > 0) {
      process.stderr.write(
        `STILL LOADED in ${domain}: ${remaining.join(' ')}\n` +
          `Their files are kept in ${scratch}. To remove them:\n` +
          remaining.map((name) => `  launchctl bootout ${domain}/${name}\n`).join('') +
          `  rm -rf ${scratch}\n`,
      );
      return;
    }
  }
  stopProcessesOf(scratch);
  if (process.env.ECHO_VERIFY_KEEP === '1') return;
  rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

for (const [signal, code] of [
  ['SIGINT', 130],
  ['SIGTERM', 143],
  ['SIGHUP', 129],
]) {
  process.on(signal, () => {
    process.stderr.write(`${signal}: stopping what this run started\n`);
    cleanUp();
    process.exit(code);
  });
}

/** The stand-in must refuse every way of running launchctl but the one it
 * answers, or a change to the CLI could reach the user's real launchd domain. */
const ROUTES_PROBE = `
import cp, { exec, execFile, execFileSync, execSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
const label = 'gui/' + process.getuid() + '/com.echo.context.verify-not-loaded';
const routes = {
  "spawnSync('launchctl')": () => spawnSync('launchctl', ['print', label]),
  "spawnSync('/bin/sh -c launchctl')": () => spawnSync('/bin/sh', ['-c', 'launchctl print ' + label]),
  "spawnSync('/usr/bin/env launchctl')": () => spawnSync('/usr/bin/env', ['launchctl', 'print', label]),
  execFileSync: () => execFileSync('/bin/launchctl', ['print', label]),
  execFile: () => execFile('/bin/launchctl', ['print', label], () => undefined),
  'promisify(execFile)': () => promisify(execFile)('/bin/launchctl', ['print', label]),
  exec: () => exec('/bin/launchctl print ' + label, () => undefined),
  'promisify(exec)': () => promisify(exec)('launchctl print ' + label),
  execSync: () => execSync('launchctl print ' + label),
  spawn: () => spawn('/bin/launchctl', ['print', label]),
  'default export': () => cp.execFileSync('launchctl', ['print', label]),
};
const reached = [];
for (const [name, route] of Object.entries(routes)) {
  try {
    await route();
    reached.push(name);
  } catch (error) {
    if (!/would reach the real launchctl/.test(error.message)) reached.push(name + ': ' + error.message);
  }
}
const other = await promisify(execFile)('/bin/echo', ['still works']);
process.stdout.write(JSON.stringify({
  reached,
  standIn: spawnSync('/bin/launchctl', ['print', label]).status,
  otherPrograms: other.stdout.trim(),
}));
`;

/** upgrade and restore, from a previous release to the package built here. */
async function upgradeSteps({ tarball, digests, port, label }) {
  const [one, versioned, stale] = ['one', 'versioned', 'stale'].map(label);
  const [homeOne, homeAdopted, homeSeed] = ['one', 'adopted', 'previous-seed'].map((name) =>
    join(scratch, 'homes', name),
  );
  const domain = `gui/${process.getuid()}`;
  const upgrade = (name, extra = []) => ['upgrade', '--label', name, ...extra, ...digests];
  const record = (name) =>
    JSON.parse(readFileSync(join(home, '.echo-context-authority', `${name}.upgrade.json`), 'utf8'));
  const backupOf = (runtimeHome) => join(runtimeHome, 'backup', 'context.db');
  const daemonPid = (name) => JSON.parse(readFileSync(join(fakeState, `${name}.json`), 'utf8')).pid;

  let previous;
  await step('a previous release to upgrade from', async () => {
    let prefix = PREVIOUS_PREFIX;
    if (prefix === undefined) {
      prefix = join(scratch, 'previous-prefix');
      const smoke = await run(
        process.execPath,
        [join(ROOT, 'tools', 'smoke-package.mjs'), tarball, '--prefix', prefix],
        { cwd: ROOT, env: process.env },
      );
      if (smoke.status !== 0) fail(`package smoke of the previous prefix failed:\n${smoke.stderr}`);
    }
    const receiptPath = join(prefix, 'share', 'echo-context', 'promotion-receipt.json');
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
    const bin = join(prefix, 'bin', 'echo-context');
    const usage = (await run(bin, ['help'], { env: operatorEnvironment({ NODE_OPTIONS: '' }) })).stdout;
    previous = {
      bin,
      version: receipt.version,
      // Releases through 0.1.0-beta.11 install only on a copy `migrate` made.
      copies: /\bmigrate --from\b/.test(usage),
      digests: [
        '--expected-artifact-digest',
        receipt.artifactDigest,
        '--expected-promotion-receipt-digest',
        sha256(receiptPath),
      ],
    };
    if (previous.copies) {
      const seed = spawn(bin, ['daemon', 'run', ...runtimeOptions(homeSeed, port)], {
        env: operatorEnvironment({ NODE_OPTIONS: '' }),
        stdio: 'ignore',
      });
      children.add(seed);
      writeFileSync(join(scratch, 'foreground.pid'), String(seed.pid));
      await until('the previous release to create a database', () => health(port));
      const exited = new Promise((resolveExit) => seed.once('exit', resolveExit));
      seed.kill('SIGTERM');
      await exited;
      children.delete(seed);
      rmSync(join(scratch, 'foreground.pid'), { force: true });
    }
  });

  /** The previous release installed under `name`, serving `runtimeHome`. */
  const installPrevious = async (name, runtimeHome) => {
    if (previous.copies) {
      await cli(['migrate', '--from', database(homeSeed), '--to', database(runtimeHome)], {
        bin: previous.bin,
      });
    }
    await cli(
      ['install', '--label', name, ...runtimeOptions(runtimeHome, port), ...previous.digests],
      { bin: previous.bin },
    );
    check(await servedBy(port, name), `the previous release is not serving under ${name}`);
  };

  const captured = (runtimeHome, marker) => () => ledger(database(runtimeHome)).holding(marker) > 0;

  /** Exactly one of this run's agents is loaded, it is the one serving, and
   * its database is sound and at the schema its binary writes. */
  const expectServing = async (name, runtimeHome, version) => {
    await until(`${name} to serve`, () => servedBy(port, name));
    const details = await health(port);
    check(details.version === version, `${name} serves ${details.version}, not ${version}`);
    const others = labels.filter((other) => other !== name && loaded(other));
    check(others.length === 0, `also loaded: ${others.join(' ')}`);
    check(listeners(port).length === 1, `listeners on the port: ${listeners(port).join(', ')}`);
    check(ledger(database(runtimeHome)).sound, 'the database fails quick_check');
  };
  const newVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

  let before;
  let newSchema;
  await step('the previous release is installed under the one label and has captured turns', async () => {
    await installPrevious(one, homeOne);
    writeSession('codex', 'upgrade-codex-before');
    writeSession('claude', 'upgrade-claude-before');
    await until('the previous release to store the Codex turn', captured(homeOne, 'upgrade-codex-before'));
    await until('the previous release to store the Claude turn', captured(homeOne, 'upgrade-claude-before'));
    before = ledger(database(homeOne));
  });

  if (!REAL_LAUNCHD) {
    await step('upgrade is refused, with the service still running, when the backup cannot be written', async () => {
      const readOnly = join(scratch, 'read-only');
      mkdirSync(readOnly, { mode: 0o500 });
      const pid = daemonPid(one);
      const refused = await cli(upgrade(one, ['--backup-dir', readOnly]), { expectFailure: true });
      check(/cannot be written/.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
      check(daemonPid(one) === pid && alive(pid), 'the refused upgrade stopped the service');
      check(!existsSync(join(home, '.echo-context-authority', `${one}.upgrade.json`)), 'a refused upgrade left a record');
    });
  }

  await step('upgrade: rows unchanged, the new version healthy, capture resumes without re-reading', async () => {
    const result = printed(await cli(upgrade(one)));
    check(result.outcome === 'upgraded', `outcome ${result.outcome}`);
    await expectServing(one, homeOne, newVersion);
    const after = ledger(database(homeOne));
    newSchema = after.schema;
    check(after.digest === before.digest, `the upgrade changed the stored events: ${before.events} before, ${after.events} after`);
    check(record(one).step === 'done', `the record says ${record(one).step}`);
    const backup = ledger(backupOf(homeOne));
    check(backup.sound && backup.digest === before.digest && backup.schema === before.schema, 'the backup is not the database as the previous release left it');
    writeSession('claude', 'upgrade-claude-after');
    await until('the new version to store a new turn', captured(homeOne, 'upgrade-claude-after'));
    const resumed = ledger(database(homeOne));
    check(
      resumed.events === before.events + resumed.holding('upgrade-claude-after') &&
        resumed.holding('upgrade-codex-before') === before.holding('upgrade-codex-before'),
      `capture re-read history: ${before.events} events before, ${resumed.events} after one new turn`,
    );
    const again = printed(await cli(upgrade(one)));
    check(again.outcome === 'unchanged', `a second upgrade did ${again.outcome}`);
    check(ledger(backupOf(homeOne)).digest === before.digest, 'a second upgrade replaced the backup');
    checkNoCredentialWritten();
  });

  await step('restore: the previous release on its backup, and the turns captured since are captured again', async () => {
    const result = printed(await cli(['restore', '--label', one]));
    check(result.outcome === 'restored', `outcome ${result.outcome}`);
    await expectServing(one, homeOne, previous.version);
    await until('the previous release to capture the later turn again', captured(homeOne, 'upgrade-claude-after'));
    const restored = ledger(database(homeOne));
    check(restored.schema === before.schema, `schema ${restored.schema} after the restore`);
    check(
      restored.events === before.events + restored.holding('upgrade-claude-after') &&
        restored.holding('upgrade-codex-before') === before.holding('upgrade-codex-before') &&
        restored.holding('upgrade-claude-before') === before.holding('upgrade-claude-before'),
      `the restore lost or repeated history: ${before.events} before, ${restored.events} after`,
    );
    before = restored;
  });

  if (!REAL_LAUNCHD) {
    /** Kill the upgrade when it has done the work of `at` and not yet recorded it. */
    const killedUpgrade = async (at) => {
      const killed = await run(cliPath, upgrade(one), {
        env: operatorEnvironment({ FAKE_LAUNCHD_FAULT: `kill-at-${at}:${one}` }),
      });
      check(killed.signal === 'SIGKILL', `the upgrade was not killed at ${at}: ${killed.stderr}`);
    };
    const finishByUpgrade = async () => {
      const result = printed(await cli(upgrade(one)));
      check(result.outcome === 'upgraded', `outcome ${result.outcome}: ${result.error}`);
      await expectServing(one, homeOne, newVersion);
      check(ledger(database(homeOne)).digest === before.digest, 'the finished upgrade changed the stored events');
      check(record(one).step === 'done', `the record says ${record(one).step}`);
    };
    const backToPrevious = async (options) => {
      const result = printed(await cli(['restore', '--label', one], options));
      check(result.outcome === 'restored', `outcome ${result.outcome}`);
      await expectServing(one, homeOne, previous.version);
      const restored = ledger(database(homeOne));
      check(restored.schema === before.schema && restored.digest === before.digest, 'the restore did not return the database as the previous release left it');
    };

    await step('upgrade killed after the stop: run again, it finishes', async () => {
      await killedUpgrade('stopped');
      check((await health(port)) === undefined, 'something serves after the kill');
      await finishByUpgrade();
      await backToPrevious();
    });

    await step('upgrade killed after the backup: restore returns to the previous release', async () => {
      await killedUpgrade('backed_up');
      check(ledger(backupOf(homeOne)).digest === before.digest, 'the backup was not complete at the kill');
      await backToPrevious();
    });

    await step('upgrade killed after the migration: run again, it finishes', async () => {
      await killedUpgrade('migrated');
      await finishByUpgrade();
      await backToPrevious();
    });

    await step('upgrade killed after the new plist: restore returns to the previous release', async () => {
      await killedUpgrade('installed');
      await backToPrevious();
    });

    await step('upgrade killed after the start, and the restore after it killed too: each run again finishes', async () => {
      await killedUpgrade('done');
      check((await health(port)) !== undefined, 'the new version was not serving at the kill');
      await finishByUpgrade();
      const killed = await run(cliPath, ['restore', '--label', one], {
        env: operatorEnvironment({ FAKE_LAUNCHD_FAULT: `kill-at-restored:${one}` }),
      });
      check(killed.signal === 'SIGKILL', `the restore was not killed: ${killed.stderr}`);
      check(record(one).step === 'restoring', `the record says ${record(one).step}`);
      await backToPrevious();
    });

    await step('upgrade whose new version never becomes healthy returns to the previous release', async () => {
      const failed = await cli(upgrade(one, ['--health-timeout', '20']), {
        env: { FAKE_LAUNCHD_FAULT: `never-answers:${one}` },
        expectFailure: true,
      });
      const result = printed(failed);
      check(result.outcome === 'restored' && /did not become exact-artifact healthy/.test(result.error), `unexpected result: ${failed.stdout}`);
      await expectServing(one, homeOne, previous.version);
      check(ledger(database(homeOne)).digest === before.digest, 'the failed upgrade lost or changed a row');
    });

    if (before.schema < newSchema) {
      await step('upgrade whose migration fails returns to the previous release on its backup', async () => {
        // The table the next migration creates is already there, as when
        // 0.1.0-beta.9 met a table it meant to create.
        const live = new Database(database(homeOne));
        live.exec('CREATE TABLE context_database (unexpected)');
        live.close();
        const failed = await cli(upgrade(one), { expectFailure: true });
        const result = printed(failed);
        check(result.outcome === 'restored' && /context_database already exists/.test(result.error), `unexpected result: ${failed.stdout}`);
        await expectServing(one, homeOne, previous.version);
        const restored = ledger(database(homeOne));
        check(restored.schema === before.schema && restored.digest === before.digest, 'the failed migration lost or changed a row');
        const cleared = new Database(database(homeOne));
        cleared.exec('DROP TABLE context_database');
        cleared.close();
      });
    } else {
      steps.push({ step: 'SKIPPED: a failing migration needs --previous with an older schema', seconds: 0 });
    }
  }

  await step('a backup restored by hand with the documented commands, after the daemon was killed mid-write, is accepted', async () => {
    await cli(upgrade(one));
    await expectServing(one, homeOne, newVersion);
    const byHand = join(scratch, 'by-hand.db');
    const sqlite = (args) => run('/usr/bin/sqlite3', args, { env: operatorEnvironment({ NODE_OPTIONS: '' }) });
    check((await sqlite([database(homeOne), `.backup '${byHand}'`])).status === 0, 'sqlite3 .backup failed');
    const backedUp = ledger(byHand);
    writeSession('codex', 'upgrade-codex-by-hand');
    if (!REAL_LAUNCHD) process.kill(daemonPid(one), 'SIGKILL');
    await launchctl(['bootout', `${domain}/${one}`]);
    await until('the service to stop', async () => (await health(port)) === undefined);
    check((await sqlite([database(homeOne), `.restore '${byHand}'`])).status === 0, 'sqlite3 .restore failed');
    check(ledger(database(homeOne)).digest === backedUp.digest, 'the restored database is not the backup');
    await launchctl(['bootstrap', domain, plistPath(one)]);
    await expectServing(one, homeOne, newVersion);
    await until('the turn written at the kill to be captured', captured(homeOne, 'upgrade-codex-by-hand'));
    const after = ledger(database(homeOne));
    check(after.sound, 'the database fails quick_check after the restore');
    check(after.events === backedUp.events + after.holding('upgrade-codex-by-hand'), 'the restore lost or repeated history');
    await cli(['uninstall', '--label', one]);
  });

  await step('adoption: a versioned label, with another old agent on the port, becomes the one label', async () => {
    await installPrevious(versioned, homeAdopted);
    writeSession('claude', 'upgrade-claude-adopted');
    await until('the previous release to store a turn', captured(homeAdopted, 'upgrade-claude-adopted'));
    const adopted = ledger(database(homeAdopted));
    // An agent an earlier upgrade left behind: enabled, not loaded, same port.
    writeFileSync(
      plistPath(stale),
      readFileSync(plistPath(versioned), 'utf8')
        .replaceAll(versioned, stale)
        .replaceAll(homeAdopted, join(scratch, 'homes', 'stale')),
    );
    const adopt = upgrade(one, ['--from-label', versioned]);
    const refused = await cli(adopt, { expectFailure: true });
    check(
      refused.stderr.includes(`launchctl bootout ${domain}/${stale}; launchctl disable ${domain}/${stale}`),
      `the refusal does not name the two commands: ${refused.stderr}`,
    );
    check(await servedBy(port, versioned), 'the refused adoption disturbed the running service');
    await launchctl(['bootout', `${domain}/${stale}`]);
    await launchctl(['disable', `${domain}/${stale}`]);

    if (!REAL_LAUNCHD) {
      const killed = await run(cliPath, adopt, {
        env: operatorEnvironment({ FAKE_LAUNCHD_FAULT: `kill-at-installed:${one}` }),
      });
      check(killed.signal === 'SIGKILL', `the adoption was not killed: ${killed.stderr}`);
      check(existsSync(plistPath(one)) && !existsSync(plistPath(versioned)), 'the kill did not fall between the two plists');
    }
    const result = printed(await cli(adopt));
    check(result.outcome === 'upgraded' && result.label === one, `unexpected result: ${JSON.stringify(result)}`);
    await expectServing(one, homeAdopted, newVersion);
    check(!existsSync(plistPath(versioned)), 'the versioned plist is still there');
    check(existsSync(plistPath(stale)), 'the other old agent was removed');
    check(plistValue(one, 'ECHO_CONTEXT_DB_PATH') === database(homeAdopted), 'the adoption moved the database');
    check(ledger(database(homeAdopted)).digest === adopted.digest, 'the adoption changed the stored events');

    const back = printed(await cli(['restore', '--label', one]));
    check(back.outcome === 'restored' && back.label === versioned, `unexpected result: ${JSON.stringify(back)}`);
    await expectServing(versioned, homeAdopted, previous.version);
    check(!existsSync(plistPath(one)), 'the restore left the new plist');
    check(ledger(database(homeAdopted)).digest === adopted.digest, 'the restore changed the stored events');

    for (const name of [versioned, stale]) await cli(['uninstall', '--label', name]);
    check((await health(port)) === undefined, 'a service is still answering');
  });
}

async function main() {
  removeStaleRuns();
  scratch = realpathSync(mkdtempSync(join(tmpdir(), SCRATCH_PREFIX)));
  writeFileSync(join(scratch, 'owner.pid'), String(process.pid));
  if (REAL_LAUNCHD) writeFileSync(join(scratch, 'real-launchd'), '');
  home = join(scratch, 'user-home');
  launchAgents = join(home, 'Library', 'LaunchAgents');
  fakeState = join(scratch, 'fake-launchd');
  codexDir = join(scratch, 'sessions', 'codex');
  claudeDir = join(scratch, 'sessions', 'claude');
  const runId = randomBytes(4).toString('hex');
  const label = (name) => `com.echo.context.verify-${runId}.${name}`;
  labels = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'one', 'versioned', 'stale'].map(label);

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

  if (!REAL_LAUNCHD) {
    await step('the launchctl stand-in refuses every other route to launchctl', async () => {
      const probe = await run(
        process.execPath,
        ['--import', STAND_IN, '--input-type=module', '-e', ROUTES_PROBE],
        { env: { ...operatorEnvironment({ NODE_OPTIONS: '' }) } },
      );
      check(probe.status === 0, `the probe failed:\n${probe.stderr}`);
      const answer = JSON.parse(probe.stdout);
      check(answer.reached.length === 0, `reached the real launchctl: ${answer.reached.join('; ')}`);
      check(answer.standIn === 113, `the stand-in did not answer: status ${answer.standIn}`);
      check(answer.otherPrograms === 'still works', 'the stand-in broke other programs');
    });
  }

  let digests;
  let tarball;
  await step('build, pack, install into a scratch prefix and promote', async () => {
    const packed = await run('npm', ['pack', '--json', '--pack-destination', scratch], {
      cwd: ROOT,
      env: process.env,
    });
    if (packed.status !== 0) fail(`npm pack failed:\n${packed.stderr}`);
    tarball = join(scratch, JSON.parse(packed.stdout)[0].filename);
    const prefix = join(scratch, 'prefix');
    const smoke = await run(
      process.execPath,
      [join(ROOT, 'tools', 'smoke-package.mjs'), tarball, '--prefix', prefix],
      { cwd: ROOT, env: process.env },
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
  const [seedHome, homeA, homeB, homeC, homeD, homeE, homeF, homeG] = [
    'seed',
    'a',
    'b',
    'c',
    'd',
    'e',
    'f',
    'g',
  ].map((name) => join(scratch, 'homes', name));
  const [legacy, next, stale, interrupted, unstartable, lateFailure, silent] = labels;

  if (process.env.ECHO_VERIFY_UPGRADE_ONLY !== '1') {
  await step('daemon run: start, healthy status, capture, clean stop', async () => {
    let log = '';
    const foreground = spawn(cliPath, ['daemon', 'run', ...runtimeOptions(seedHome, port)], {
      env: operatorEnvironment({ NODE_OPTIONS: '' }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.add(foreground);
    writeFileSync(join(scratch, 'foreground.pid'), String(foreground.pid));
    foreground.stdout.on('data', (chunk) => (log += chunk));
    foreground.stderr.on('data', (chunk) => (log += chunk));
    await until('the foreground daemon to report healthy', () => health(port));
    const sockets = listeners(port);
    check(
      sockets.length === 1 && sockets[0] === `127.0.0.1:${port}`,
      `the daemon listens on ${sockets.join(', ')}, not on loopback alone`,
    );
    writeSession('codex', 'operator-codex-one');
    writeSession('claude', 'operator-claude-one');
    await until('the Codex turn to be stored', () => stored(port, 'operator-codex-one'));
    await until('the Claude turn to be stored', () => stored(port, 'operator-claude-one'));
    const exited = new Promise((resolveExit) => foreground.once('exit', resolveExit));
    foreground.kill('SIGTERM');
    check((await exited) === 0, 'the foreground daemon did not exit 0 on SIGTERM');
    children.delete(foreground);
    rmSync(join(scratch, 'foreground.pid'), { force: true });
    check((await health(port)) === undefined, 'status still reports healthy after the daemon stopped');
    check(!existsSync(join(seedHome, 'daemon.pid')), 'the PID lock survived a clean stop');
    check(log.includes('"message":"ready"'), 'the daemon did not log that it was ready');
    check(!log.includes('operator-codex-one'), 'the daemon logged captured text');
  });

  await step('migrate: copies the database and leaves the source untouched', async () => {
    const before = sha256(database(seedHome));
    const report = JSON.parse(
      (await cli(['migrate', '--from', database(seedHome), '--to', database(homeA)])).stdout,
    );
    check(report.events === 2 && report.integrity === 'ok', `unexpected report: ${JSON.stringify(report)}`);
    check(sha256(database(seedHome)) === before, 'migrate changed its source database');
  });

  const install = (extra = []) => [
    'install',
    ...extra,
    '--label',
    legacy,
    ...runtimeOptions(homeA, port),
    ...digests,
  ];

  await step('install: a plist with no credential that restarts the service, listening on loopback only', async () => {
    await cli(install());
    const converted = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath(legacy)], {
      encoding: 'utf8',
    });
    check(converted.status === 0, `the plist is not valid: ${converted.stderr}${converted.stdout}`);
    const plist = JSON.parse(converted.stdout);
    const keys = Object.keys(plist.EnvironmentVariables);
    check(keys.length > 0 && keys.every((key) => key.startsWith('ECHO_CONTEXT_')), `plist environment: ${keys}`);
    check(!readFileSync(plistPath(legacy), 'utf8').includes(SHELL_SECRET), 'the plist carries a credential from the installing shell');
    check(plist.RunAtLoad === true, 'the plist does not start the service at login (RunAtLoad)');
    check(
      plist.KeepAlive === true || plist.KeepAlive?.SuccessfulExit === false,
      'the plist does not restart the service after a crash (KeepAlive)',
    );
    check(
      plist.StandardOutPath === '/dev/null' && plist.StandardErrorPath === '/dev/null',
      'the plist sends output to a file nothing rotates',
    );
    check(await servedBy(port, legacy), 'the installed service is not the one answering');
    const sockets = listeners(port);
    check(
      sockets.length === 1 && sockets[0] === `127.0.0.1:${port}`,
      `the installed service listens on ${sockets.join(', ')}, not on loopback alone`,
    );
    await cli(install(), { expectFailure: true });
    check(await servedBy(port, legacy), 'a refused second install disturbed the running service');
  });

  await step('the installed service captures new turns', async () => {
    writeSession('claude', 'operator-claude-two');
    await until('the installed service to store a new turn', () =>
      stored(port, 'operator-claude-two'),
    );
  });

  await step('install --replace: restarts the same label and is healthy again', async () => {
    const before = plistValue(legacy, 'ECHO_CONTEXT_INSTANCE_NONCE');
    await cli(install(['--replace']));
    check(plistValue(legacy, 'ECHO_CONTEXT_INSTANCE_NONCE') !== before, 'the plist was not replaced');
    check(await servedBy(port, legacy), 'the replaced service is not the one answering');
  });

  const legacyPlist = () => sha256(plistPath(legacy));

  /** A replacement that fails must leave the plist and the service as they were. */
  const replacementFails = async (fault, timeoutMs) => {
    const plistBefore = legacyPlist();
    await cli(install(['--replace']), {
      env: { FAKE_LAUNCHD_FAULT: `${fault}:${legacy}` },
      expectFailure: true,
      timeoutMs,
    });
    check(legacyPlist() === plistBefore, 'a failed replacement did not put the old plist back');
    // The command restarts the old service and does not wait for it.
    await until('the old service to serve again after a failed replacement', () =>
      servedBy(port, legacy),
    );
    check(await stored(port, 'operator-claude-two'), 'the restored service lost a turn');
  };

  if (!REAL_LAUNCHD) {
    await step('install --replace that cannot start its service puts the old plist and service back', () =>
      replacementFails('fail-bootstrap'),
    );
  }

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

  /** A cutover that fails must stop the new service and leave the old one
   * serving from an unchanged plist and database. */
  const cutoverFails = async (name, runtimeHome, fault, timeoutMs) => {
    await cli(['migrate', '--from', database(homeA), '--to', database(runtimeHome)]);
    const plistBefore = legacyPlist();
    const databaseBefore = contents(database(homeA));
    const failed = await cli(cutover(name, runtimeHome), {
      env: { FAKE_LAUNCHD_FAULT: `${fault}:${name}` },
      expectFailure: true,
      timeoutMs,
    });
    check(!loaded(name), `the failed new service is still loaded: ${failed.stderr}`);
    check(await servedBy(port, legacy), `the old service was not restored: ${failed.stderr}`);
    check(receiptStatus(runtimeHome) === 'cutover_failed', `receipt is ${receiptStatus(runtimeHome)}`);
    check(legacyPlist() === plistBefore, 'a failed cutover changed the old plist');
    check(contents(database(homeA)) === databaseBefore, 'a failed cutover changed the old database');
    check(await stored(port, 'operator-claude-two'), 'the restored service lost a turn');
    checkNoCredentialWritten();
  };

  await step('cutover: the new service takes over; the old plist and database are unchanged', async () => {
    await cli(['migrate', '--from', database(homeA), '--to', database(homeB)]);
    const plistBefore = legacyPlist();
    const databaseBefore = contents(database(homeA));
    await cli(cutover(next, homeB));
    check(await servedBy(port, next), 'the new service is not the one answering after cutover');
    check(!loaded(legacy), 'the old service is still loaded after cutover');
    check(receiptStatus(homeB) === 'active_next', `receipt is ${receiptStatus(homeB)}`);
    check(legacyPlist() === plistBefore, 'cutover changed the old plist');
    check(contents(database(homeA)) === databaseBefore, 'cutover wrote to the old database');
    check(await stored(port, 'operator-claude-two'), 'the new service lost a copied turn');
    checkNoCredentialWritten();
  });

  await step('rollback: the old service serves again and the new plist and database are kept', async () => {
    await cli([
      'rollback',
      '--legacy-label',
      legacy,
      '--label',
      next,
      ...runtimeOptions(homeB, port),
      ...digests,
    ]);
    check(await servedBy(port, legacy), 'the old service is not the one answering after rollback');
    check(!loaded(next), 'the new service is still loaded after rollback');
    check(receiptStatus(homeB) === 'rolled_back', `receipt is ${receiptStatus(homeB)}`);
    check(existsSync(plistPath(next)) && existsSync(database(homeB)), 'rollback removed the new service');
    check(await stored(port, 'operator-claude-two'), 'the old service lost a turn');
  });

  await step('cutover onto a stale copy fails and the old service is serving again', async () => {
    await cli(['migrate', '--from', database(homeA), '--to', database(homeC)]);
    writeSession('codex', 'operator-codex-three');
    await until('the old service to store a turn the copy lacks', () =>
      stored(port, 'operator-codex-three'),
    );
    const refused = await cli(cutover(stale, homeC), { expectFailure: true });
    check(/stale or unrelated/.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
    check(await servedBy(port, legacy), 'the old service was not restored after a failed cutover');
    check(receiptStatus(homeC) === 'cutover_failed', `receipt is ${receiptStatus(homeC)}`);
    check(await stored(port, 'operator-codex-three'), 'the restored service lost a turn');
  });

  if (!REAL_LAUNCHD) {
    await step('cutover whose new service cannot be started restores the old one', () =>
      cutoverFails(unstartable, homeE, 'fail-bootstrap'),
    );

    await step('cutover that fails once the new service is healthy stops it and restores the old one', () =>
      cutoverFails(lateFailure, homeF, 'fail-accept'),
    );

    if (NEVER_HEALTHY) {
      await step('cutover whose new service never answers stops it and restores the old one', () =>
        cutoverFails(silent, homeG, 'never-answers', HEALTH_WAIT_TIMEOUT_MS),
      );

      await step('install --replace whose service never answers puts the old plist and service back', () =>
        replacementFails('never-answers', HEALTH_WAIT_TIMEOUT_MS),
      );
    }

    await step('recover: finishes a cutover that died after stopping the old service', async () => {
      await cli(['migrate', '--from', database(homeA), '--to', database(homeD)]);
      const killed = await run(cliPath, cutover(interrupted, homeD), {
        env: operatorEnvironment({ FAKE_LAUNCHD_FAULT: `kill-on-bootstrap:${interrupted}` }),
      });
      check(killed.signal === 'SIGKILL', `the cutover was not interrupted: ${killed.stderr}`);
      check(receiptStatus(homeD) === 'legacy_stopped', `receipt is ${receiptStatus(homeD)}`);
      check((await health(port)) === undefined, 'something is serving after the interrupted cutover');
      const recovered = JSON.parse((await cli(['recover', '--home', homeD, ...digests])).stdout);
      check(recovered.acceptedAuthority === 'legacy', `recover accepted ${recovered.acceptedAuthority}`);
      check(receiptStatus(homeD) === 'cutover_failed', `receipt is ${receiptStatus(homeD)}`);
      check(await servedBy(port, legacy), 'the old service is not serving after recover');
      await cli(['recover', '--home', homeD, ...digests]);
      check(await servedBy(port, legacy), 'a second recover disturbed the old service');
    });
  }

  await step('install --replace on the new label is the way back when the old service of a rollback cannot start', async () => {
    const reinstall = ['install', '--replace', '--label', next, ...runtimeOptions(homeB, port), ...digests];
    const target = `gui/${process.getuid()}/${legacy}`;
    const refused = await cli(reinstall, { expectFailure: true });
    check(
      refused.stderr.includes(`launchctl bootout ${target}; launchctl disable ${target}`),
      `the refusal does not name the two commands: ${refused.stderr}`,
    );
    check(await servedBy(port, legacy), 'a refused reinstall disturbed the old service');

    // The old service now exits at start, as 0.1.0-beta.11 does once the
    // disk's device number has changed. A lock on its home holds it out and
    // leaves its plist and database as the receipt records them.
    await launchctl(['bootout', target]);
    writeFileSync(join(homeA, 'daemon.pid'), `${process.pid}\n`);
    await launchctl(['bootstrap', `gui/${process.getuid()}`, plistPath(legacy)]);
    await until('the old service to exit at start', async () =>
      (await launchctl(['print', target])).stdout.includes('state = not running'),
    );
    check((await health(port)) === undefined, 'the old service still starts');

    await launchctl(['bootout', target]);
    await launchctl(['disable', target]);
    await cli(reinstall);
    check(await servedBy(port, next), 'the new service is not the one answering after the reinstall');
    check(receiptStatus(homeB) === 'active_next', `receipt is ${receiptStatus(homeB)}`);
    check(!loaded(legacy), 'the old service is loaded after the reinstall');
    const recovered = JSON.parse((await cli(['recover', '--home', homeB, ...digests])).stdout);
    check(recovered.acceptedAuthority === 'next', `recover accepted ${recovered.acceptedAuthority}`);
    check(await stored(port, 'operator-claude-two'), 'the new service lost a turn');
  });

  await step('uninstall: stops the service and removes its plist', async () => {
    // The running service goes first: uninstall refuses a label while
    // another service holds its port.
    for (const name of [...labels].sort((a, b) => Number(loaded(b)) - Number(loaded(a)))) {
      if (!existsSync(plistPath(name))) continue;
      await cli(['uninstall', '--label', name]);
      check(!existsSync(plistPath(name)), `uninstall left ${name}.plist`);
      check(!loaded(name), `uninstall left ${name} loaded`);
    }
    check((await health(port)) === undefined, 'a service is still answering after uninstall');
    check(listeners(port).length === 0, 'something still listens on the port after uninstall');
    check(readdirSync(launchAgents).length === 0, 'plists remain in the scratch LaunchAgents folder');
  });

  }
  await upgradeSteps({ tarball, digests, port, label });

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
