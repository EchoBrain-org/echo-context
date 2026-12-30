#!/usr/bin/env node
// Drives the real operator commands of the package built from this commit:
// daemon run, status, install, upgrade, restore, uninstall.
// Everything lives in one scratch folder: the installed package, HOME (and so
// the LaunchAgents folder and the operation lock), every database, the session
// files and a spare loopback port.
//
//   node tools/verify-operator-commands.mjs                  against tools/fake-launchctl.mjs
//   node tools/verify-operator-commands.mjs --never-healthy  also a replacement whose daemon
//                                                            never answers; the CLI waits five
//                                                            minutes for it
//   node tools/verify-operator-commands.mjs --real-launchd   against the user's launchd domain
//   node tools/verify-operator-commands.mjs --previous PREFIX
//                                                            upgrade from the release installed
//                                                            and promoted in PREFIX, which is
//                                                            only read. Without it the previous
//                                                            version is this build promoted into
//                                                            a second prefix, and the step that
//                                                            needs an older schema is skipped.
//   node tools/verify-operator-commands.mjs --installed PREFIX
//                                                            drive the package already installed
//                                                            and promoted in PREFIX, which is only
//                                                            read, in place of building, packing
//                                                            and installing this commit. Needs
//                                                            --previous.
//
// The default never calls /bin/launchctl. An interrupted run stops what it
// started and removes its folder; a killed one is cleaned up by the next run.
//
// Command lines the tool prints, and every command line of the README's
// section "Install, upgrade and restore", are run as printed, through a
// shell whose launchctl is the stand-in. The run fails if a block of that
// section was not run.
//
// --real-launchd loads throwaway labels (com.echo.context.verify-<random>.*)
// from the scratch folder into gui/<uid> and boots them out again when it
// ends. It needs the owner's approval, skips every step that stages a failure
// (only the stand-in can), and leaves one enabled/disabled entry per label in
// launchd's own store, which launchd offers no way to remove.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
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
const INSTALLED_PREFIX = process.argv.includes('--installed')
  ? process.argv[process.argv.indexOf('--installed') + 1]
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
let shellBin;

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

/** The folder a process runs in. */
function workingDirectory(pid) {
  const listed = spawnSync('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
    encoding: 'utf8',
  });
  return (listed.stdout ?? '').split('\n').find((line) => line.startsWith('n'))?.slice(1) ?? '';
}

/** Kill the processes a run recorded in `dir`, if they are still its own:
 * a recorded pid may since have been given to an unrelated program. A job's
 * daemon runs in its home, which is in `dir` even when its program is not. */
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
    if (
      Number.isInteger(pid) &&
      pid > 0 &&
      alive(pid) &&
      (commandLine(pid).includes(dir) || workingDirectory(pid).startsWith(dir))
    ) {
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

/** The folder a pasted command line finds its programs in: launchctl is the
 * stand-in, with its scratch state written into it, and the few programs of
 * /bin a command line uses are linked. /bin itself is not on the PATH of
 * `sh`, so no other launchctl can be reached by name. */
function makeShellBin() {
  shellBin = join(scratch, 'bin');
  mkdirSync(shellBin);
  const quoted = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(
    join(shellBin, 'launchctl'),
    '#!/bin/sh\n' +
      `FAKE_LAUNCHD_STATE=${quoted(fakeState)} exec ${quoted(process.execPath)} --import ${quoted(STAND_IN)} -e ` +
      quoted(
        'const { status, stdout, stderr } = require("node:child_process").spawnSync("/bin/launchctl", process.argv.slice(1), { encoding: "utf8" }); process.stdout.write(stdout); process.stderr.write(stderr); process.exitCode = status;',
      ) +
      ' "$@"\n',
    { mode: 0o755 },
  );
  for (const program of ['cp', 'mkdir', 'rm', 'mv', 'date', 'realpath', 'sleep', 'cat', 'ps']) {
    symlinkSync(join('/bin', program), join(shellBin, program));
  }
}

/** Run command lines as an operator pastes them. */
function sh(script, { env = {}, timeoutMs } = {}) {
  check(!REAL_LAUNCHD && shellBin !== undefined, 'pasted command lines run only against the stand-in');
  return run('/bin/sh', ['-c', script], {
    env: {
      ...operatorEnvironment(env),
      PATH: `${shellBin}:${dirname(cliPath)}:${dirname(process.execPath)}:/usr/bin:/usr/sbin`,
    },
    timeoutMs,
  });
}

/** The command lines of the README's operator section, block by block, and
 * those a step has run. */
const readme = (() => {
  const text = readFileSync(join(ROOT, 'README.md'), 'utf8');
  const section = text.slice(
    text.indexOf('\n## Install, upgrade and restore\n'),
    text.indexOf('\n## Authority and provenance\n'),
  );
  return [...section.matchAll(/```sh\n([\s\S]*?)```/g)].map((match) => match[1]);
})();
const pasted = new Set();
/** The one block of that section that contains `mark`, as printed. */
function readmeBlock(mark) {
  const found = readme.filter((block) => block.includes(mark));
  check(found.length === 1, `${found.length} blocks of the README's operator section contain ${mark}`);
  pasted.add(found[0]);
  return found[0];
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

async function health(port) {
  const result = await run(cliPath, ['status', '--port', String(port)], {
    env: operatorEnvironment(),
  });
  if (result.status !== 0) return undefined;
  const body = JSON.parse(result.stdout).health;
  return body.status === 'healthy' ? body.components.runtime.details : undefined;
}

/** What the service on the port reports, healthy or not; undefined when
 * nothing answers. */
async function reported(port) {
  const result = await run(cliPath, ['status', '--port', String(port)], {
    env: operatorEnvironment(),
  });
  try {
    return JSON.parse(result.stdout).health;
  } catch {
    return undefined;
  }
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
  return path;
}

/** One Claude Code session of many turns, for a daemon to catch up on. */
function writeBacklog(name, turns) {
  const start = Date.parse('2026-08-01T00:00:00.000Z');
  const lines = [];
  for (let turn = 0; turn < turns; turn += 1) {
    const common = { sessionId: `backlog-${name}`, cwd: scratch, isSidechain: false };
    lines.push(
      JSON.stringify({
        ...common,
        type: 'user',
        uuid: `${name}-user-${turn}`,
        parentUuid: null,
        timestamp: new Date(start + turn * 5_000).toISOString(),
        message: { role: 'user', content: `question ${name} ${turn} ${'x'.repeat(600)}` },
      }),
      JSON.stringify({
        ...common,
        type: 'assistant',
        uuid: `${name}-assistant-${turn}`,
        parentUuid: `${name}-user-${turn}`,
        timestamp: new Date(start + turn * 5_000 + 1_000).toISOString(),
        message: {
          role: 'assistant',
          id: `${name}-message-${turn}`,
          model: 'claude-operator-verify',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: `answer ${name} ${turn}` }],
        },
      }),
    );
  }
  const file = createHash('sha256').update(name).digest('hex').slice(0, 12);
  mkdirSync(join(claudeDir, 'project'), { recursive: true });
  const path = join(claudeDir, 'project', `${file}.jsonl`);
  writeFileSync(path, `${lines.join('\n')}\n`);
  return path;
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
async function upgradeSteps({ tarball, prefix, digests, port, label }) {
  const [one, versioned, stale, removable] = ['one', 'versioned', 'stale', 'removable'].map(label);
  const [homeOne, homeAdopted, homeSeed] = ['one', 'adopted', 'previous-seed'].map((name) =>
    join(scratch, 'homes', name),
  );
  const domain = `gui/${process.getuid()}`;
  const upgrade = (name, extra = []) => ['upgrade', '--label', name, ...extra, ...digests];
  const record = (name) =>
    JSON.parse(readFileSync(join(home, '.echo-context-authority', `${name}.upgrade.json`), 'utf8'));
  const backupOf = (runtimeHome) => join(runtimeHome, 'backup', 'context.db');
  const daemonPid = (name) => JSON.parse(readFileSync(join(fakeState, `${name}.json`), 'utf8')).pid;
  const recordPath = (name) => join(home, '.echo-context-authority', `${name}.upgrade.json`);
  const sqlite = (args) =>
    run('/usr/bin/sqlite3', args, { env: operatorEnvironment({ NODE_OPTIONS: '' }) });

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

  /** Kill a restore when the database is back and the record does not say so yet. */
  const killedRestore = async (name) => {
    const killed = await run(cliPath, ['restore', '--label', name], {
      env: operatorEnvironment({ FAKE_LAUNCHD_FAULT: `kill-at-returned:${name}` }),
    });
    check(killed.signal === 'SIGKILL', `the restore was not killed: ${killed.stderr}`);
    check(record(name).step === 'restoring', `the record says ${record(name).step}`);
  };
  /** The database file inside a copy a return kept. */
  const keptDatabaseOf = (copy) => join(copy.path, 'context.db');
  /** The README's command to look inside a copy, as the result prints it. */
  const lookInside = async (copy) => {
    check(
      copy.lookInside === `sqlite3 -readonly '${keptDatabaseOf(copy)}' "SELECT count(*) FROM events"`,
      `unexpected command: ${copy.lookInside}`,
    );
    const counted = await sqlite(['-readonly', keptDatabaseOf(copy), 'SELECT count(*) FROM events']);
    check(counted.status === 0, `sqlite3 -readonly failed: ${counted.stderr}`);
    return Number(counted.stdout.trim());
  };

  /** Exactly one of this run's agents is loaded, it is the one serving, and
   * its database is sound and at the schema its binary writes. */
  const expectServing = async (name, runtimeHome, version, timeoutMs) => {
    await until(`${name} to serve`, () => servedBy(port, name), timeoutMs ?? 120_000);
    const details = await health(port);
    check(details.version === version, `${name} serves ${details.version}, not ${version}`);
    const others = labels.filter((other) => other !== name && loaded(other));
    check(others.length === 0, `also loaded: ${others.join(' ')}`);
    check(listeners(port).length === 1, `listeners on the port: ${listeners(port).join(', ')}`);
    check(ledger(database(runtimeHome)).sound, 'the database fails quick_check');
  };
  const newVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

  /** No result gives an operator a line to paste that writes a database, a
   * plist or launchd: only commands of the tool, and reading a copy. */
  const checkNothingToPasteByHand = (result) => {
    const text = JSON.stringify(result).replaceAll('sqlite3 -readonly', '');
    check(!/sqlite3|\.restore|launchctl|byHand/i.test(text), `the result prints a line that writes by hand: ${text}`);
  };
  /** A command line a result printed, run as printed. */
  const paste = (line, options) => sh(line, options);

  let before;
  let newSchema;
  let printedUndo;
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
    checkNothingToPasteByHand(result);
    check(result.undo === `echo-context restore --label ${one}`, `unexpected way back: ${result.undo}`);
    printedUndo = result.undo;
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

  await step('restore, as the upgrade printed it: the previous release on its backup, and the turns captured since are captured again', async () => {
    const result = printed(REAL_LAUNCHD ? await cli(['restore', '--label', one]) : await paste(printedUndo));
    checkNothingToPasteByHand(result);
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
      check(record(one).step === 'returned', `the record says ${record(one).step}`);
      await backToPrevious();
    });

    await step('upgrade whose new version never becomes healthy returns to the previous release', async () => {
      const failed = await cli(upgrade(one, ['--health-timeout', '20']), {
        env: { FAKE_LAUNCHD_FAULT: `never-answers:${one}` },
        expectFailure: true,
      });
      const result = printed(failed);
      check(result.outcome === 'restored' && /did not start as the expected artifact/.test(result.error), `unexpected result: ${failed.stdout}`);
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

  if (!REAL_LAUNCHD) {
    await step('a return that missed its deadline is not repeated: a turn captured since, whose session file is gone, survives the next upgrade', async () => {
      // History for the returned release to catch up on.
      writeBacklog('return', 3_000);
      const failed = await cli(upgrade(one, ['--health-timeout', '5']), {
        env: { FAKE_LAUNCHD_FAULT: `starts-late:${one}` },
        expectFailure: true,
      });
      check(
        /the return to .* is not finished/.test(failed.stderr),
        `unexpected failure (status ${failed.status}, signal ${failed.signal}): ${failed.stderr}${failed.stdout}`,
      );
      check(record(one).step === 'returned', `the record says ${record(one).step}`);
      await until('the previous release to become healthy by itself', () => servedBy(port, one), 240_000);
      check((await health(port)).version === previous.version, 'the release serving is not the previous one');
      check(record(one).step === 'returned', 'the record changed while no command ran');
      const session = writeSession('claude', 'return-weeks-later');
      await until('the returned release to store a new turn', captured(homeOne, 'return-weeks-later'));
      rmSync(session);

      const finished = await cli(upgrade(one), { expectFailure: true });
      const result = printed(finished);
      check(result.outcome === 'restored', `outcome ${result.outcome}`);
      check(
        result.did.some((line) => line.startsWith('left the database alone')) &&
          !result.did.some((line) => line.startsWith('restored the database')),
        `the later upgrade wrote the database: ${result.did.join('; ')}`,
      );
      check(ledger(database(homeOne)).holding('return-weeks-later') > 0, 'the later upgrade restored the old backup over the live database');
      check(record(one).step === 'restored', `the record says ${record(one).step}`);

      const again = printed(await cli(upgrade(one)));
      check(again.outcome === 'upgraded', `outcome ${again.outcome}: ${again.error}`);
      await expectServing(one, homeOne, newVersion);
      check(
        ledger(database(homeOne)).holding('return-weeks-later') > 0 &&
          ledger(backupOf(homeOne)).holding('return-weeks-later') > 0,
        'the turn whose session file is gone is not in the database and its new backup',
      );
    });

    await step('restore after a healthy upgrade keeps what only the new version captured, and the printed line brings it back', async () => {
      const session = writeSession('claude', 'undo-only-here');
      await until('the new version to store a turn', captured(homeOne, 'undo-only-here'));
      rmSync(session);

      const undone = printed(await cli(['restore', '--label', one]));
      check(undone.outcome === 'restored', `outcome ${undone.outcome}`);
      checkNothingToPasteByHand(undone);
      await expectServing(one, homeOne, previous.version);
      check(ledger(database(homeOne)).holding('undo-only-here') === 0, 'the previous release holds a turn it never saw');
      const kept = undone.putAside.at(-1);
      const keptDatabase = join(kept.path, 'context.db');
      check(kept.of === database(homeOne) && kept.notInReplacement >= 1, `unexpected copy: ${JSON.stringify(kept)}`);
      check(
        undone.did.some((line) => line.includes(`it holds ${kept.notInReplacement} events that the backup does not`)),
        `the count is not among what the command did: ${undone.did.join('; ')}`,
      );
      const copy = ledger(keptDatabase);
      check(copy.sound && copy.holding('undo-only-here') > 0, 'the copy does not hold the turn only the new version captured');
      check((await lookInside(kept)) === copy.events, 'the documented command did not count the copy\'s events');
      check(
        kept.bringBack ===
          `echo-context upgrade --label ${one} ${digests.join(' ')} && ` +
            `echo-context restore --from-copy '${kept.path}' --label ${one}`,
        `unexpected commands: ${kept.bringBack}`,
      );

      // That line, as printed: the upgrade, and only then the copy.
      const copyBytes = sha256(keptDatabase);
      const broughtBack = await paste(kept.bringBack);
      check(broughtBack.status === 0, `the printed line failed: ${broughtBack.stderr}${broughtBack.stdout}`);
      await expectServing(one, homeOne, newVersion);
      check(
        plistValue(one, 'ECHO_CONTEXT_PORT') === String(port) &&
          plistValue(one, 'ECHO_CONTEXT_DB_PATH') === database(homeOne),
        'bringing the copy back moved the agent',
      );
      check(sha256(keptDatabase) === copyBytes, 'bringing the copy back changed the copy');
      const back = ledger(database(homeOne));
      check(back.holding('undo-only-here') > 0, 'the turn whose session file is gone did not come back');
      // What the previous release stored since is in the copy this made, and
      // read again from the session files that are still there.
      const replaced = record(one).putAside.at(-1);
      check(
        replaced.path !== kept.path && ledger(join(replaced.path, 'context.db')).holding('return-weeks-later') > 0,
        'what the database held when the copy was brought back is in no copy',
      );
    });

    await step('upgrade accepts a new version only once it has served, still catching up, for thirty seconds', async () => {
      check(printed(await cli(['restore', '--label', one])).outcome === 'restored', 'the restore failed');
      await expectServing(one, homeOne, previous.version);
      const backlog = writeBacklog('catch-up', 36_000);
      const started = Date.now();
      const result = printed(await cli(upgrade(one, ['--health-timeout', '120']), { timeoutMs: 240_000 }));
      const accepted = Date.now();
      check(result.outcome === 'upgraded', `outcome ${result.outcome}: ${result.error}`);
      check(/still catching up/.test(result.did.at(-1)), `not accepted while catching up: ${result.did.at(-1)}`);
      check(accepted - started >= 30_000, `accepted ${accepted - started} ms after it began, before thirty seconds of serving`);
      check((await reported(port))?.status === 'catching_up', 'the service was not catching up when the command returned');
      check(record(one).step === 'done', `the record says ${record(one).step}`);
      await until('the catch-up to finish', () => servedBy(port, one), 300_000);
      const caughtUp = Date.now();
      await expectServing(one, homeOne, newVersion);
      check(ledger(database(homeOne)).holding('answer catch-up 35999') > 0, 'the backlog was not captured');
      // No later step needs a daemon to read it again.
      rmSync(backlog);
      steps.push({ step: `  (accepted after ${accepted - started} ms, healthy ${caughtUp - accepted} ms later)`, seconds: 0 });
    });

    await step('a restore that was killed, finished by hand as the README says: the record put aside, then install --replace', async () => {
      await killedRestore(one);
      check((await reported(port)) === undefined, 'something serves after the kill');
      const refused = await cli(['install', '--replace', '--label', one, ...digests], { expectFailure: true });
      check(/was interrupted at "restoring" and its record, .*echo-context restore --label .*echo-context upgrade --label /.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
      renameSync(recordPath(one), `${recordPath(one)}.failed`);
      await cli(['install', '--replace', '--label', one, ...digests]);
      // It has the backlog to read again, from the backup's checkpoints.
      await expectServing(one, homeOne, newVersion, 300_000);
      check(
        plistValue(one, 'ECHO_CONTEXT_PORT') === String(port) &&
          plistValue(one, 'ECHO_CONTEXT_DB_PATH') === database(homeOne),
        'install --replace moved the agent',
      );
      check(ledger(database(homeOne)).holding('upgrade-codex-before') > 0, 'the history is not in the database');
    });

    await step('restore is refused, with the service still answering, when the backup was replaced', async () => {
      const again = printed(await cli(upgrade(one)));
      check(again.outcome === 'upgraded', `outcome ${again.outcome}: ${again.error}`);
      await expectServing(one, homeOne, newVersion);
      writeSession('claude', 'after-the-backup');
      await until('the new version to store a turn', captured(homeOne, 'after-the-backup'));
      const pid = daemonPid(one);
      // What the README once suggested: a backup of one's own, into the upgrade's file.
      check((await sqlite([database(homeOne), `.backup '${backupOf(homeOne)}'`])).status === 0, 'sqlite3 .backup failed');
      const refused = await cli(['restore', '--label', one], { expectFailure: true });
      check(/is not the backup this upgrade took/.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
      check(daemonPid(one) === pid && alive(pid) && (await servedBy(port, one)), 'the refused restore stopped the service');
      check(record(one).step === 'done', `the record says ${record(one).step}`);
      check(printed(await cli(upgrade(one))).outcome === 'unchanged', 'upgrade did not leave the running version alone');
      check(daemonPid(one) === pid && (await servedBy(port, one)), 'upgrade disturbed the service');
    });

    await step('restore is refused, with the service still answering, over one stray file in the previous release, and when that release is gone; after a killed restore, upgrade goes forward and names the copy', async () => {
      // A previous release that can be removed: this build in a second prefix,
      // with a receipt for its own place.
      const gone = join(scratch, 'removable-prefix');
      const copied = await run('/bin/cp', ['-c', '-R', prefix, gone]);
      if (copied.status !== 0) {
        rmSync(gone, { recursive: true, force: true });
        check((await run('/bin/cp', ['-R', prefix, gone])).status === 0, 'could not copy the prefix');
      }
      const receiptPath = join(gone, 'share', 'echo-context', 'promotion-receipt.json');
      writeFileSync(receiptPath, readFileSync(receiptPath, 'utf8').replaceAll(prefix, gone));
      const earlier = {
        bin: join(gone, 'bin', 'echo-context'),
        digests: [digests[0], digests[1], digests[2], sha256(receiptPath)],
      };
      const homeRemovable = join(scratch, 'homes', 'removable');
      const sessions = join(scratch, 'sessions', 'removable');
      const otherPort = await freePort();
      const session = join(sessions, 'claude', 'project', 'before.jsonl');
      mkdirSync(dirname(session), { recursive: true });
      mkdirSync(join(sessions, 'codex'), { recursive: true });
      writeFileSync(
        session,
        `${claudeFixture('removable-before', scratch).map((line) => JSON.stringify(line)).join('\n')}\n`,
      );
      const serving = async () => (await health(otherPort))?.instance_nonce === plistValue(removable, 'ECHO_CONTEXT_INSTANCE_NONCE');
      await cli(
        [
          'install', '--label', removable, '--home', homeRemovable, '--port', String(otherPort),
          '--codex-sessions-dir', join(sessions, 'codex'), '--claude-projects-dir', join(sessions, 'claude'),
          ...earlier.digests,
        ],
        { bin: earlier.bin },
      );
      await until('the removable release to store a turn', captured(homeRemovable, 'removable-before'));
      const upgraded = printed(await cli(upgrade(removable)));
      check(upgraded.outcome === 'upgraded', `outcome ${upgraded.outcome}: ${upgraded.error}`);
      check(await serving(), 'the upgraded service is not answering');
      const rows = ledger(database(homeRemovable));

      const pid = daemonPid(removable);
      // What Finder leaves in a folder that was opened.
      writeFileSync(join(gone, '.DS_Store'), 'x');
      const stray = await cli(['restore', '--label', removable], { expectFailure: true });
      check(
        /would refuse to start: installed tree does not match the promotion receipt; this command stopped and changed nothing/.test(stray.stderr),
        `unexpected refusal: ${stray.stderr}`,
      );
      check(daemonPid(removable) === pid && alive(pid) && (await serving()), 'the refused restore stopped the service');
      check(record(removable).step === 'done', `the record says ${record(removable).step}`);
      rmSync(join(gone, '.DS_Store'));

      renameSync(gone, `${gone}.away`);
      const refused = await cli(['restore', '--label', removable], { expectFailure: true });
      check(/is gone; this command stopped and changed nothing/.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
      check(daemonPid(removable) === pid && alive(pid) && (await serving()), 'the refused restore stopped the service');
      check(record(removable).step === 'done', `the record says ${record(removable).step}`);

      renameSync(`${gone}.away`, gone);
      await killedRestore(removable);
      check((await reported(otherPort)) === undefined, 'something serves after the kill');
      renameSync(gone, `${gone}.away`);
      const stuck = await cli(['restore', '--label', removable], { expectFailure: true });
      check(/is gone.*run upgrade to go forward/.test(stuck.stderr), `unexpected refusal: ${stuck.stderr}`);
      const forward = printed(await cli(upgrade(removable)));
      check(forward.outcome === 'upgraded' && /going forward instead/.test(forward.did[0]), `unexpected result: ${JSON.stringify(forward)}`);
      check(
        forward.putAside?.length === 1 &&
          forward.putAside[0].of === database(homeRemovable) &&
          record(removable).putAside[0].path === forward.putAside[0].path &&
          ledger(join(forward.putAside[0].path, 'context.db')).digest === rows.digest,
        `going forward does not name the copy the killed restore kept: ${JSON.stringify(forward.putAside)}`,
      );
      await until('the new version to serve', serving);
      check((await health(otherPort)).version === newVersion, 'the service going forward is not the new version');
      const after = ledger(database(homeRemovable));
      check(after.sound && after.digest === rows.digest, 'going forward lost or changed a row');
      check(record(removable).step === 'done', `the record says ${record(removable).step}`);
      await cli(['uninstall', '--label', removable]);
      rmSync(`${gone}.away`, { recursive: true, force: true });
    });
  }

  await step('a backup of one\'s own, taken with the service running as the README says, is the database', async () => {
    await cli(upgrade(one));
    await expectServing(one, homeOne, newVersion);
    const own = join(scratch, 'own-backup.db');
    const taken = await run('/bin/sh', ['-c', 'sqlite3 "$DB" ".backup \'$MY_BACKUP\'"'], {
      env: operatorEnvironment({ NODE_OPTIONS: '', DB: database(homeOne), MY_BACKUP: own }),
    });
    check(taken.status === 0, `sqlite3 .backup failed: ${taken.stderr}`);
    check(ledger(own).sound && ledger(own).digest === ledger(database(homeOne)).digest, 'the backup is not the database');
    rmSync(own);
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

    // install --replace as the README and the daemon's messages give it:
    // the digests, and nothing about where the adopted agent lives.
    const nonce = plistValue(one, 'ECHO_CONTEXT_INSTANCE_NONCE');
    await cli(['install', '--replace', '--label', one, ...digests]);
    check(plistValue(one, 'ECHO_CONTEXT_INSTANCE_NONCE') !== nonce, 'the plist was not replaced');
    for (const key of ['ECHO_CONTEXT_PORT', 'ECHO_CONTEXT_HOME', 'ECHO_CONTEXT_DB_PATH']) {
      const kept = { ECHO_CONTEXT_PORT: String(port), ECHO_CONTEXT_HOME: homeAdopted, ECHO_CONTEXT_DB_PATH: database(homeAdopted) }[key];
      check(plistValue(one, key) === kept, `install --replace changed ${key} to ${plistValue(one, key)}`);
    }
    await expectServing(one, homeAdopted, newVersion);
    check(ledger(database(homeAdopted)).digest === adopted.digest, 'install --replace changed the stored events');
    check(!existsSync(join(home, '.echo-context')), 'install --replace made a database in the default home');
    const moved = await cli(
      ['install', '--replace', '--label', one, '--home', join(scratch, 'homes', 'elsewhere'), ...digests],
      { expectFailure: true },
    );
    check(/--switch-database/.test(moved.stderr), `unexpected refusal: ${moved.stderr}`);
    check(await servedBy(port, one), 'the refused replacement disturbed the service');

    const back = printed(await cli(['restore', '--label', one]));
    check(back.outcome === 'restored' && back.label === versioned, `unexpected result: ${JSON.stringify(back)}`);
    await expectServing(versioned, homeAdopted, previous.version);
    check(!existsSync(plistPath(one)), 'the restore left the new plist');
    check(ledger(database(homeAdopted)).digest === adopted.digest, 'the restore changed the stored events');

    // The stopped agent, while the other still serves the port.
    await cli(['uninstall', '--label', stale]);
    check(await servedBy(port, versioned), 'uninstalling the stopped agent disturbed the service');
  });

  if (!REAL_LAUNCHD) {
    // The adopted installation, back under its versioned label.
    const homeKilled = homeAdopted;
    const adopt = upgrade(one, ['--from-label', versioned]);
    const bringBackOf = (copy) =>
      `echo-context ${adopt.join(' ')} && echo-context restore --from-copy '${copy.path}' --label ${one}`;

    await step('a killed restore: install under what its record names is refused; the previous release, started by hand, captures a turn; the next run keeps that turn in a new copy, and the printed line brings it back', async () => {
      writeSession('claude', 'killed-history');
      await until('the previous release to store a turn', captured(homeKilled, 'killed-history'));
      check(printed(await cli(adopt)).outcome === 'upgraded', 'the adoption failed');
      await expectServing(one, homeKilled, newVersion);

      await killedRestore(one);
      check((await reported(port)) === undefined, 'something serves after the kill');
      // The newest copy is the killed run's; earlier returns of this installation left theirs.
      const copiesAtTheKill = record(one).putAside;
      const firstCopy = copiesAtTheKill.at(-1);
      const firstBytes = sha256(keptDatabaseOf(firstCopy));

      // A service under the previous label, or beside it on the same database.
      for (const [name, what] of [
        [versioned, `label ${versioned}`],
        [stale, `database ${database(homeKilled)}`],
      ]) {
        const refused = await cli(
          ['install', '--label', name, ...runtimeOptions(homeKilled, port), ...digests],
          { expectFailure: true },
        );
        check(
          refused.stderr.includes(`was interrupted at "restoring" and its record, ${recordPath(one)}, names ${what}`) &&
            refused.stderr.includes(`echo-context restore --label ${one} `) &&
            refused.stderr.includes(`echo-context upgrade --label ${one} --from-label ${versioned} `),
          `unexpected refusal: ${refused.stderr}`,
        );
        check(!existsSync(plistPath(name)), `the refused install wrote ${name}.plist`);
      }
      check((await reported(port)) === undefined, 'a refused install started a service');

      // The previous release brought back by hand, from the plist the record holds.
      writeFileSync(plistPath(versioned), record(one).previous.plist);
      await launchctl(['enable', `${domain}/${versioned}`]);
      await launchctl(['bootstrap', domain, plistPath(versioned)]);
      await until('the previous release to serve', () => servedBy(port, versioned), 60_000);
      check((await health(port)).version === previous.version, 'the release started by hand is not the previous one');
      const session = writeSession('claude', 'killed-weeks-later');
      await until('the previous release to store a new turn', captured(homeKilled, 'killed-weeks-later'));
      rmSync(session);

      const finished = await cli(adopt, { expectFailure: true });
      const result = printed(finished);
      check(result.outcome === 'restored', `outcome ${result.outcome}`);
      check(
        finished.stderr.includes(`finished the return to ${versioned} that was under way`),
        `unexpected message: ${finished.stderr}`,
      );
      check(
        result.did.some((line) => line.startsWith('kept the files of the database being replaced')) &&
          result.did.some((line) => line.startsWith('restored the database from')),
        `unexpected steps: ${result.did.join('; ')}`,
      );
      await expectServing(versioned, homeKilled, previous.version);
      check(ledger(database(homeKilled)).holding('killed-weeks-later') === 0, 'the database is not the backup\'s');
      check(
        result.putAside.length === copiesAtTheKill.length + 1 &&
          result.putAside.at(-2).path === firstCopy.path,
        `unexpected copies: ${JSON.stringify(result.putAside.map((each) => each.path))}`,
      );
      check(sha256(keptDatabaseOf(firstCopy)) === firstBytes, 'the first copy was changed');
      const kept = result.putAside.at(-1);
      check(kept.of === database(homeKilled) && kept.notInReplacement >= 1, `unexpected copy: ${JSON.stringify(kept)}`);
      const copy = ledger(keptDatabaseOf(kept));
      check(copy.holding('killed-weeks-later') > 0, 'the turn that was in no backup and no session file is in no copy');
      check((await lookInside(kept)) === copy.events, 'the documented command did not count the copy\'s events');

      // The printed line, as printed. The copy was made under the previous
      // release, so bringing it back migrates it.
      check(kept.bringBack === bringBackOf(kept), `unexpected commands: ${kept.bringBack}`);
      const broughtBack = await paste(kept.bringBack);
      check(broughtBack.status === 0, `the printed line failed: ${broughtBack.stderr}${broughtBack.stdout}`);
      await expectServing(one, homeKilled, newVersion);
      const back = ledger(database(homeKilled));
      check(back.holding('killed-weeks-later') > 0 && back.holding('killed-history') > 0, 'the turn did not come back');

      // Removed by hand, a copy is no longer named.
      check((await sh('rm -r "$COPY"', { env: { COPY: firstCopy.path } })).status === 0, 'rm -r failed');
      const after = printed(await cli(adopt));
      // The copy the printed line made of what it replaced is the newest.
      check(
        after.putAside.length === copiesAtTheKill.length + 1 &&
          after.putAside.at(-2).path === kept.path &&
          after.putAside.every((each) => each.path !== firstCopy.path && existsSync(each.path)),
        `unexpected copies: ${JSON.stringify(after.putAside.map((each) => each.path))}`,
      );
    });

    for (const [what, bytes] of [
      ['forty pages in its middle damaged', (size) => ({ at: 4096 * Math.floor(size / 8192), length: 4096 * 40 })],
      ['its first page damaged, which SQLite no longer takes for a database,', () => ({ at: 0, length: 4096 })],
    ]) {
      await step(`a live database with ${what} is copied aside as it is and returned to its backup`, async () => {
        const upgraded = printed(await cli(adopt));
        check(['upgraded', 'unchanged'].includes(upgraded.outcome), `outcome ${upgraded.outcome}: ${upgraded.error}`);
        await until('the new version to be healthy', () => servedBy(port, one), 120_000);
        const backup = ledger(backupOf(homeKilled));
        check(backup.sound, 'the backup is not sound');
        const copiesBefore = record(one).putAside.filter((each) => existsSync(each.path)).length;

        // The daemon dies, as on a disk error, so that nothing it writes on
        // the way down mends or changes the file.
        const pid = daemonPid(one);
        process.kill(pid, 'SIGKILL');
        await until('the daemon to be gone', () => !alive(pid));
        const live = new Database(database(homeKilled));
        live.pragma('wal_checkpoint(TRUNCATE)');
        live.close();
        const { at, length } = bytes(statSync(database(homeKilled)).size);
        const fd = openSync(database(homeKilled), 'r+');
        writeSync(fd, Buffer.alloc(length, 0x5a), 0, length, at);
        closeSync(fd);
        const damaged = sha256(database(homeKilled));

        const result = printed(await cli(['restore', '--label', one]));
        check(result.outcome === 'restored' && result.label === versioned, `unexpected result: ${JSON.stringify(result)}`);
        await expectServing(versioned, homeKilled, previous.version, 120_000);
        const returned = ledger(database(homeKilled));
        check(returned.schema === backup.schema && returned.events >= backup.events, 'the database is not its backup');
        check(result.putAside.length === copiesBefore + 1, `unexpected copies: ${JSON.stringify(result.putAside.map((each) => each.path))}`);
        const kept = result.putAside.at(-1);
        check(sha256(keptDatabaseOf(kept)) === damaged, 'the copy is not the damaged file, byte for byte');
        if (at === 0) {
          check(kept.notInReplacement === null, `notInReplacement ${kept.notInReplacement}`);
          check(result.did.some((line) => line.includes('could not be read')), `unexpected steps: ${result.did.join('; ')}`);
        }
      });
    }

    await step('upgrade whose new version is catching up while a provider reports unhealthy is undone', async () => {
      // The upgrade is killed with the database migrated and backed up; from
      // there the database refuses every new event, as for a version that
      // cannot store what it captures.
      const killed = await run(cliPath, adopt, {
        env: operatorEnvironment({ FAKE_LAUNCHD_FAULT: `kill-at-migrated:${one}` }),
      });
      check(killed.signal === 'SIGKILL', `the upgrade was not killed: ${killed.stderr}`);
      const failing = new Database(database(homeKilled));
      failing.exec("CREATE TRIGGER no_more BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'capture cannot be stored'); END");
      failing.close();
      // Codex is read first and fails at once; Claude Code then has many files to go through.
      writeSession('codex', 'unhealthy-codex');
      for (let file = 0; file < 1_500; file += 1) writeSession('claude', `unhealthy-claude-${file}`);

      const started = Date.now();
      // Long enough for the previous release, put back, to have served for
      // thirty seconds while it catches up.
      const failed = await cli(upgrade(one, ['--from-label', versioned, '--health-timeout', '60']), {
        expectFailure: true,
        timeoutMs: 300_000,
      });
      const result = printed(failed);
      check(result.outcome === 'restored', `outcome ${result.outcome}`);
      check(
        /did not start as the expected artifact.*unhealthy=[a-z_,]*(codex|claude_code)/.test(result.error),
        `the upgrade was not undone for an unhealthy provider: ${result.error}`,
      );
      check(Date.now() - started >= 60_000, 'the upgrade was undone before its deadline');
      steps.push({ step: `  (at the deadline: ${/status=.*$/.exec(result.error)?.[0]})`, seconds: 0 });
      await expectServing(versioned, homeKilled, previous.version, 300_000);
      const returned = new Database(database(homeKilled), { readonly: true });
      const triggers = returned.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name = 'no_more'").get().n;
      returned.close();
      check(triggers === 0, 'the database is not its backup');
      await until('the previous release to store what the new one could not', captured(homeKilled, 'unhealthy-codex'), 120_000);
    });
  }

  await step('uninstall after the return: nothing is left serving', async () => {
    await cli(['uninstall', '--label', versioned]);
    check((await health(port)) === undefined, 'a service is still answering');
  });

  if (REAL_LAUNCHD) return;

  /** An installation of its own: a home, a port and session folders that no
   * other step's daemon reads. */
  const installation = async (name) => {
    const sessions = join(scratch, 'sessions', name);
    for (const provider of ['codex', 'claude']) mkdirSync(join(sessions, provider), { recursive: true });
    const runtimeHome = join(scratch, 'homes', name);
    const ownPort = await freePort();
    return {
      home: runtimeHome,
      port: ownPort,
      db: database(runtimeHome),
      options: [
        '--home', runtimeHome, '--port', String(ownPort),
        '--codex-sessions-dir', join(sessions, 'codex'), '--claude-projects-dir', join(sessions, 'claude'),
      ],
      /** A turn in a session file of its own, which is returned. */
      turn: (marker) => {
        const path = join(sessions, 'claude', 'project', `${createHash('sha256').update(marker).digest('hex').slice(0, 12)}.jsonl`);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, `${claudeFixture(marker, scratch).map((line) => JSON.stringify(line)).join('\n')}\n`);
        return path;
      },
      captured: (marker) => () => ledger(database(runtimeHome)).holding(marker) > 0,
      /** The label's own daemon answers, healthy, as `version`. */
      serves: async (label, version) => {
        await until(`${label} to serve`, async () => {
          const details = await health(ownPort);
          return details !== undefined && details.instance_nonce === plistValue(label, 'ECHO_CONTEXT_INSTANCE_NONCE');
        }, 120_000);
        const details = await health(ownPort);
        check(details.version === version, `${label} serves ${details.version}, not ${version}`);
        check(listeners(ownPort).length === 1, `listeners on the port: ${listeners(ownPort).join(', ')}`);
      },
    };
  };
  /** The previous release installed under `name` on that installation. */
  const previousOn = async (name, place) => {
    if (previous.copies && !existsSync(place.db)) {
      await cli(['migrate', '--from', database(homeSeed), '--to', place.db], { bin: previous.bin });
    }
    await cli(['install', '--label', name, ...place.options, ...previous.digests], { bin: previous.bin });
    await place.serves(name, previous.version);
  };

  await step('a database whose path is a symlink, with a turn only in its log, is copied with the log and returned to its backup', async () => {
    const linked = label('linked');
    const place = await installation('linked');
    await previousOn(linked, place);
    await cli(['uninstall', '--label', linked]);
    // The plist names a link; the database, and so its log, is elsewhere.
    const real = join(scratch, 'homes', 'linked-elsewhere', 'history.db');
    mkdirSync(dirname(real), { recursive: true });
    renameSync(place.db, real);
    for (const suffix of ['-wal', '-shm']) rmSync(`${place.db}${suffix}`, { force: true });
    symlinkSync(real, place.db);
    await previousOn(linked, place);
    check(printed(await cli(upgrade(linked))).outcome === 'upgraded', 'the upgrade failed');
    await place.serves(linked, newVersion);
    const session = place.turn('linked-only-in-the-log');
    await until('the new version to store a turn', place.captured('linked-only-in-the-log'));
    rmSync(session);
    // Killed, the daemon leaves its log beside the file itself.
    const pid = daemonPid(linked);
    process.kill(pid, 'SIGKILL');
    await until('the daemon to be gone', () => !alive(pid));
    check(existsSync(`${real}-wal`) && statSync(`${real}-wal`).size > 0, 'the killed daemon left no log');

    const result = printed(await cli(['restore', '--label', linked]));
    check(result.outcome === 'restored', `outcome ${result.outcome}`);
    await place.serves(linked, previous.version);
    const kept = result.putAside.at(-1);
    check(kept.of === real, `the copy is of ${kept.of}, not of the file itself`);
    check(
      existsSync(join(kept.path, 'history.db-wal')) && statSync(join(kept.path, 'history.db-wal')).size > 0,
      `the copy holds no log: ${readdirSync(kept.path).join(', ')}`,
    );
    check(ledger(join(kept.path, 'history.db')).holding('linked-only-in-the-log') > 0, 'the turn that was only in the log is in no copy');
    check(kept.notInReplacement >= 1, `the count missed the turn: ${kept.notInReplacement}`);
    check(realpathSync(place.db) === real, 'the link no longer leads to the database');
    check(ledger(place.db).holding('linked-only-in-the-log') === 0, 'the database is not its backup');
    await cli(['uninstall', '--label', linked]);
  });

  // From here on: the command lines of the README's operator section, each
  // as printed, on the labels it names. Only what it leaves to the operator
  // is set: the variables, and the shell's port for a first installation.
  const walk = await installation('readme');
  const adopted = 'com.echo.context';
  const beta11 = 'com.echo.context.beta11';
  const other = 'com.echo.context.live';
  const variables = {
    EXACT_CLI: cliPath,
    REVIEWED_ARTIFACT_DIGEST: digests[1],
    REVIEWED_PROMOTION_RECEIPT_DIGEST: digests[3],
    PORT: String(walk.port),
    DB: walk.db,
  };
  const readmeLines = (mark, env = {}, options = {}) =>
    sh(readmeBlock(mark), { env: { ...variables, ...env }, ...options });
  const defaultDatabase = join(home, '.echo-context', 'data', 'context.db');

  await step('README: a database from elsewhere is brought in only where there is none, and a first installation takes it', async () => {
    const source = database(homeOne);
    const brought = await readmeLines('$SOURCE_DB', { SOURCE_DB: source });
    check(brought.status === 0, `bringing a database in failed: ${brought.stderr}`);
    check(ledger(defaultDatabase).digest === ledger(source).digest, 'the database brought in is not the source');
    const bytes = sha256(defaultDatabase);
    const again = await readmeLines('$SOURCE_DB', { SOURCE_DB: database(homeAdopted) });
    check(again.status !== 0 && sha256(defaultDatabase) === bytes, 'a database that was there was written over');

    const installed = await readmeLines('"$EXACT_CLI" status\n', { ECHO_CONTEXT_PORT: String(walk.port) });
    check(installed.status === 0, `the first installation failed: ${installed.stderr}${installed.stdout}`);
    check(plistValue(adopted, 'ECHO_CONTEXT_DB_PATH') === defaultDatabase, 'the installation is not on the default database');
    check(ledger(defaultDatabase).holding('upgrade-codex-before') > 0, 'the installation is not on the database brought in');
    const removed = await readmeLines('"$EXACT_CLI" uninstall');
    check(removed.status === 0 && !existsSync(plistPath(adopted)), `uninstall failed: ${removed.stderr}`);
    check((await reported(walk.port)) === undefined, 'a service is still answering after uninstall');
    check(existsSync(defaultDatabase), 'uninstall removed the database');
  });

  let adoption;
  await step('README: another old agent on the port is booted out and disabled, the versioned label is adopted, and nothing is printed to paste by hand', async () => {
    await previousOn(beta11, walk);
    const before = walk.turn('readme-before');
    await until('the previous release to store a turn', walk.captured('readme-before'));
    check(existsSync(before), 'the session file is gone');
    // As on a machine that has had two versioned agents: the other enabled, on the same port.
    writeFileSync(
      plistPath(other),
      readFileSync(plistPath(beta11), 'utf8').replaceAll(beta11, other).replaceAll(walk.home, join(scratch, 'homes', 'readme-other')),
    );
    const refused = await readmeLines('--from-label com.echo.context.beta11');
    check(
      refused.status !== 0 && refused.stderr.includes(`launchctl bootout ${domain}/${other}; launchctl disable ${domain}/${other}`),
      `the adoption was not refused over the other agent: ${refused.stderr}`,
    );
    await walk.serves(beta11, previous.version);
    await readmeLines('com.echo.context.live');
    const done = await readmeLines('--from-label com.echo.context.beta11');
    check(done.status === 0, `the adoption failed: ${done.stderr}${done.stdout}`);
    adoption = printed(done);
    check(adoption.outcome === 'upgraded' && adoption.label === adopted, `unexpected result: ${done.stdout}`);
    checkNothingToPasteByHand(adoption);
    check(adoption.undo === 'echo-context restore', `unexpected way back: ${adoption.undo}`);
    await walk.serves(adopted, newVersion);
    const status = await readmeLines('status --port "$PORT"');
    check(status.status === 0 && JSON.parse(status.stdout).health.status === 'healthy', `status failed: ${status.stdout}`);
    const again = await readmeLines('"$EXACT_CLI" upgrade \\\n');
    check(again.status === 0 && printed(again).outcome === 'unchanged', `a second upgrade was not left alone: ${again.stdout}`);
  });

  let keptByRestore;
  await step('README: restore after the adoption keeps the turn only the new version stored in a recorded copy, with the previous release running', async () => {
    const session = walk.turn('readme-by-the-new-version');
    await until('the new version to store a turn', walk.captured('readme-by-the-new-version'));
    rmSync(session);
    const restored = await readmeLines('"$EXACT_CLI" restore\n');
    check(restored.status === 0, `restore failed: ${restored.stderr}${restored.stdout}`);
    const result = printed(restored);
    checkNothingToPasteByHand(result);
    await walk.serves(beta11, previous.version);
    keptByRestore = result.putAside.at(-1);
    check(
      record(adopted).putAside.at(-1).path === keptByRestore.path &&
        ledger(join(keptByRestore.path, 'context.db')).holding('readme-by-the-new-version') > 0,
      'the turn only the new version stored is in no recorded copy',
    );
    check(ledger(walk.db).holding('readme-by-the-new-version') === 0, 'the database is not its backup');
    const counted = await readmeLines('sqlite3 -readonly "$COPY/context.db"', { COPY: keptByRestore.path });
    check(
      counted.status === 0 && Number(counted.stdout.trim()) === ledger(join(keptByRestore.path, 'context.db')).events,
      `the README's command did not count the copy's events: ${counted.stdout}${counted.stderr}`,
    );
  });

  await step('the printed line to a copy, pasted while its upgrade is refused, writes nothing; pasted again, it brings the copy back and keeps what the previous release stored since', async () => {
    const session = walk.turn('readme-weeks-on-the-previous');
    await until('the previous release to store a turn', walk.captured('readme-weeks-on-the-previous'));
    rmSync(session);
    check(
      keptByRestore.bringBack ===
        `echo-context upgrade --from-label ${beta11} ${digests.join(' ')} && ` +
          `echo-context restore --from-copy '${keptByRestore.path}'`,
      `unexpected line: ${keptByRestore.bringBack}`,
    );
    // The other old agent can start again, so the upgrade refuses.
    await launchctl(['enable', `${domain}/${other}`]);
    const copies = record(adopted).putAside.length;
    const pid = daemonPid(beta11);
    const refused = await paste(keptByRestore.bringBack);
    check(refused.status !== 0 && /also uses port/.test(refused.stderr), `the line was not refused: ${refused.stderr}${refused.stdout}`);
    check(daemonPid(beta11) === pid && alive(pid), 'the refused line stopped the service');
    await walk.serves(beta11, previous.version);
    check(ledger(walk.db).holding('readme-weeks-on-the-previous') > 0, 'the refused line wrote the database');
    check(record(adopted).putAside.length === copies && record(adopted).step === 'restored', 'the refused line changed the record');

    await readmeLines('com.echo.context.live');
    const done = await paste(keptByRestore.bringBack, { timeoutMs: 240_000 });
    check(done.status === 0, `the printed line failed: ${done.stderr}${done.stdout}`);
    await walk.serves(adopted, newVersion);
    check(ledger(walk.db).holding('readme-by-the-new-version') > 0, 'the copy was not brought back');
    const replaced = record(adopted).putAside.at(-1);
    check(
      replaced.path !== keptByRestore.path &&
        ledger(join(replaced.path, 'context.db')).holding('readme-weeks-on-the-previous') > 0,
      'the turn the previous release stored since is in no recorded copy',
    );

    // The README's own line, on the copy that was just made.
    const back = await readmeLines('restore --from-copy "$COPY"', { COPY: replaced.path });
    check(back.status === 0 && printed(back).outcome === 'brought_back', `restore --from-copy failed: ${back.stderr}${back.stdout}`);
    await walk.serves(adopted, newVersion);
    const now = ledger(walk.db);
    check(now.sound && now.schema === newSchema && now.holding('readme-weeks-on-the-previous') > 0, 'the copy made under the previous release was not brought back');
    check(
      ledger(join(record(adopted).putAside.at(-1).path, 'context.db')).holding('readme-by-the-new-version') > 0,
      'what the database held is in no recorded copy',
    );
  });

  await step('README: a restore that was killed is left by setting the record aside and installing over the plist', async () => {
    const killed = await readmeLines('"$EXACT_CLI" restore\n', { FAKE_LAUNCHD_FAULT: `kill-at-returned:${adopted}` });
    check(killed.status === 137 || killed.signal === 'SIGKILL', `the restore was not killed: ${killed.status} ${killed.stderr}`);
    check(record(adopted).step === 'restoring', `the record says ${record(adopted).step}`);
    check((await reported(walk.port)) === undefined, 'something serves after the kill');
    const installed = await readmeLines('upgrade.failed.json');
    check(installed.status === 0, `the lines failed: ${installed.stderr}${installed.stdout}`);
    check(!existsSync(recordPath(adopted)) && existsSync(recordPath(adopted).replace('.upgrade.json', '.upgrade.failed.json')), 'the record was not set aside');
    await walk.serves(adopted, newVersion);
    check(ledger(walk.db).holding('readme-before') > 0, 'the history is not in the database');
  });

  for (const [what, harm] of [
    ['the daemon killed with a turn in its log', () => undefined],
    ['one wrong byte in the header, which makes SQLite refuse every write', () => {
      const fd = openSync(walk.db, 'r+');
      writeSync(fd, Buffer.from([9]), 0, 1, 18);
      closeSync(fd);
    }],
  ]) {
    await step(`README: a backup restored by hand after ${what}: the lines begin with a copy and end with the service running`, async () => {
      const backup = join(scratch, 'by-hand', `${steps.length}`, 'context.db');
      mkdirSync(dirname(backup), { recursive: true });
      const taken = await sh('sqlite3 "$DB" ".backup \'$MY_BACKUP\'"', { env: { ...variables, MY_BACKUP: backup } });
      check(taken.status === 0, `sqlite3 .backup failed: ${taken.stderr}`);
      const backedUp = ledger(backup);
      const marker = `readme-by-hand-${steps.length}`;
      const session = walk.turn(marker);
      await until('the service to store a turn', walk.captured(marker));
      rmSync(session);
      const pid = daemonPid(adopted);
      process.kill(pid, 'SIGKILL');
      await until('the daemon to be gone', () => !alive(pid));
      harm();
      const inode = statSync(walk.db).ino;
      const rows = (path) => ['', '-wal'].map((suffix) => (existsSync(`${path}${suffix}`) ? sha256(`${path}${suffix}`) : null));
      const asLeft = rows(walk.db);
      check(asLeft[1] !== null, 'the killed daemon left no log');

      const restored = await readmeLines('context.by-hand.', { BACKUP: backup });
      check(restored.status === 0, `the lines failed: ${restored.stderr}${restored.stdout}`);
      await walk.serves(adopted, newVersion);
      const [copy] = readdirSync(dirname(backup)).filter((name) => name.startsWith('context.by-hand.'));
      check(copy !== undefined, 'the lines made no copy');
      const keptDatabase = join(dirname(backup), copy, 'context.db');
      check(JSON.stringify(rows(keptDatabase)) === JSON.stringify(asLeft), 'the copy is not the database\'s file and log as they were');
      if (what.startsWith('the daemon')) {
        check(ledger(keptDatabase).holding(marker) > 0, 'the turn stored after the backup is not in the copy');
      }
      const after = ledger(walk.db);
      check(after.sound && after.events === backedUp.events && after.holding(marker) === 0, 'the database is not the backup');
      check(statSync(walk.db).ino === inode, 'the database is another file');
    });
  }

  await step('README: every command line of the operator section was run as printed', async () => {
    const removed = await readmeLines('"$EXACT_CLI" uninstall');
    check(removed.status === 0 && (await reported(walk.port)) === undefined, `uninstall failed: ${removed.stderr}`);
    await cli(['uninstall', '--label', other]);
    const missed = readme.filter((block) => !pasted.has(block));
    check(missed.length === 0, `not run:\n${missed.join('\n---\n')}`);
    steps.push({ step: `  (${readme.length} blocks)`, seconds: 0 });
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
  labels = ['installed', 'one', 'versioned', 'stale', 'removable', 'linked'].map(label);
  // The labels the README's command lines name, which only the stand-in is given.
  if (!REAL_LAUNCHD) labels.push('com.echo.context', 'com.echo.context.beta11', 'com.echo.context.live');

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
    makeShellBin();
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
  let prefix = INSTALLED_PREFIX;
  if (prefix !== undefined) {
    check(PREVIOUS_PREFIX !== undefined, '--installed needs --previous');
    const receiptPath = join(prefix, 'share', 'echo-context', 'promotion-receipt.json');
    cliPath = join(prefix, 'bin', 'echo-context');
    digests = [
      '--expected-artifact-digest',
      JSON.parse(readFileSync(receiptPath, 'utf8')).artifactDigest,
      '--expected-promotion-receipt-digest',
      sha256(receiptPath),
    ];
  } else {
    await step('build, pack, install into a scratch prefix and promote', async () => {
      const packed = await run('npm', ['pack', '--json', '--pack-destination', scratch], {
        cwd: ROOT,
        env: process.env,
      });
      if (packed.status !== 0) fail(`npm pack failed:\n${packed.stderr}`);
      tarball = join(scratch, JSON.parse(packed.stdout)[0].filename);
      prefix = join(scratch, 'prefix');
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
  }

  if (!REAL_LAUNCHD) {
    await step('a pasted command line reaches only the stand-in', async () => {
      const found = await sh('command -v launchctl; command -v echo-context');
      check(
        found.stdout === `${join(shellBin, 'launchctl')}\n${cliPath}\n`,
        `a pasted launchctl or echo-context is not this run's: ${found.stdout}${found.stderr}`,
      );
      const answered = await sh('launchctl print gui/$(id -u)/com.echo.context.verify-not-loaded');
      check(answered.status === 113, `the stand-in did not answer: ${answered.stderr}`);
    });
  }

  const port = await freePort();
  const seedHome = join(scratch, 'homes', 'seed');
  const [installed] = labels;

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
    check(log.includes('"message":"ready"'), 'the daemon did not log that it was ready');
    check(!log.includes('operator-codex-one'), 'the daemon logged captured text');
  });

  const install = (extra = []) => [
    'install',
    ...extra,
    '--label',
    installed,
    ...runtimeOptions(seedHome, port),
    ...digests,
  ];

  await step('install: a plist with no credential that restarts the service, listening on loopback only', async () => {
    await cli(install());
    const converted = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath(installed)], {
      encoding: 'utf8',
    });
    check(converted.status === 0, `the plist is not valid: ${converted.stderr}${converted.stdout}`);
    const plist = JSON.parse(converted.stdout);
    const keys = Object.keys(plist.EnvironmentVariables);
    check(keys.length > 0 && keys.every((key) => key.startsWith('ECHO_CONTEXT_')), `plist environment: ${keys}`);
    check(!readFileSync(plistPath(installed), 'utf8').includes(SHELL_SECRET), 'the plist carries a credential from the installing shell');
    check(plist.RunAtLoad === true, 'the plist does not start the service at login (RunAtLoad)');
    check(
      plist.KeepAlive === true || plist.KeepAlive?.SuccessfulExit === false,
      'the plist does not restart the service after a crash (KeepAlive)',
    );
    check(
      plist.StandardOutPath === '/dev/null' && plist.StandardErrorPath === '/dev/null',
      'the plist sends output to a file nothing rotates',
    );
    check(await servedBy(port, installed), 'the installed service is not the one answering');
    const sockets = listeners(port);
    check(
      sockets.length === 1 && sockets[0] === `127.0.0.1:${port}`,
      `the installed service listens on ${sockets.join(', ')}, not on loopback alone`,
    );
    await cli(install(), { expectFailure: true });
    check(await servedBy(port, installed), 'a refused second install disturbed the running service');
  });

  await step('the installed service captures new turns', async () => {
    writeSession('claude', 'operator-claude-two');
    await until('the installed service to store a new turn', () =>
      stored(port, 'operator-claude-two'),
    );
  });

  await step('install --replace: restarts the same label and is healthy again', async () => {
    const before = plistValue(installed, 'ECHO_CONTEXT_INSTANCE_NONCE');
    await cli(install(['--replace']));
    check(plistValue(installed, 'ECHO_CONTEXT_INSTANCE_NONCE') !== before, 'the plist was not replaced');
    check(await servedBy(port, installed), 'the replaced service is not the one answering');
  });

  if (!REAL_LAUNCHD && INSTALLED_PREFIX === undefined) {
    await step('a changed file in a bundled dependency keeps the service from starting, and install refuses the release', async () => {
      const packageRoot = join(prefix, 'lib', 'node_modules', 'echo-context');
      const listed = JSON.parse(readFileSync(join(packageRoot, 'dist', 'artifact-manifest.json'), 'utf8')).files;
      const bundled = listed.find((entry) => /^node_modules\/zod\/.*\.js$/.test(entry.path));
      check(bundled !== undefined, 'the artifact manifest lists no file of a bundled dependency');
      const file = join(packageRoot, bundled.path);
      const reviewed = readFileSync(file);
      const domain = `gui/${process.getuid()}`;
      const restart = async () => {
        await launchctl(['bootout', `${domain}/${installed}`]);
        await until('the service to stop', async () => (await reported(port)) === undefined);
        await launchctl(['bootstrap', domain, plistPath(installed)]);
      };
      writeFileSync(file, Buffer.concat([reviewed, Buffer.from('\n// changed after review\n')]));
      try {
        await restart();
        const pid = JSON.parse(readFileSync(join(fakeState, `${installed}.json`), 'utf8')).pid;
        await until('the daemon to refuse and exit', () => !alive(pid));
        check((await reported(port)) === undefined, 'a daemon is serving a changed dependency');
        const refused = await cli(install(['--replace']), { expectFailure: true });
        check(/runtime artifact (content|size) mismatch: node_modules\/zod\//.test(refused.stderr), `unexpected refusal: ${refused.stderr}`);
      } finally {
        writeFileSync(file, reviewed);
      }
      await restart();
      await until('the reviewed release to serve again', () => servedBy(port, installed));
    });
  }

  const installedPlist = () => sha256(plistPath(installed));

  /** A replacement that fails must leave the plist and the service as they were. */
  const replacementFails = async (fault, timeoutMs) => {
    const plistBefore = installedPlist();
    await cli(install(['--replace']), {
      env: { FAKE_LAUNCHD_FAULT: `${fault}:${installed}` },
      expectFailure: true,
      timeoutMs,
    });
    check(installedPlist() === plistBefore, 'a failed replacement did not put the old plist back');
    // The command restarts the old service and does not wait for it.
    await until('the old service to serve again after a failed replacement', () =>
      servedBy(port, installed),
    );
    check(await stored(port, 'operator-claude-two'), 'the restored service lost a turn');
  };

  if (!REAL_LAUNCHD) {
    await step('install --replace that cannot start its service puts the old plist and service back', () =>
      replacementFails('fail-bootstrap'),
    );
  }

  if (!REAL_LAUNCHD && NEVER_HEALTHY) {
    await step('install --replace whose service never answers puts the old plist and service back', () =>
      replacementFails('never-answers', HEALTH_WAIT_TIMEOUT_MS),
    );
  }

  await step('uninstall: stops the service and removes its plist', async () => {
    for (const name of labels) {
      if (!existsSync(plistPath(name))) continue;
      await cli(['uninstall', '--label', name]);
      check(!existsSync(plistPath(name)), `uninstall left ${name}.plist`);
      check(!loaded(name), `uninstall left ${name} loaded`);
    }
    check((await health(port)) === undefined, 'a service is still answering after uninstall');
    check(listeners(port).length === 0, 'something still listens on the port after uninstall');
    check(readdirSync(launchAgents).length === 0, 'plists remain in the scratch LaunchAgents folder');
  });

  await upgradeSteps({ tarball, prefix, digests, port, label });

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
