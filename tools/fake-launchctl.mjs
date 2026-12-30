// A stand-in for /bin/launchctl, loaded into the real CLI with `node --import`
// by tools/verify-operator-commands.mjs. It keeps its jobs in a scratch folder
// and starts each job's program as an ordinary detached process, so operator
// commands can be exercised without touching the user's launchd domain.
//
// It implements the seven verbs the CLI uses: print, print-disabled, enable,
// disable, bootstrap, kickstart and bootout. A disabled label cannot be bootstrapped, and a job
// that ignores SIGTERM is killed after five seconds, as under launchd. It does
// not restart a job that exits (KeepAlive), start jobs at login (RunAtLoad),
// or reproduce launchd's own error texts beyond the three the CLI matches on.
//
// Every other way of running launchctl from the process it is loaded into
// throws, so no change to the CLI can reach the user's real launchd domain.
//
// FAKE_LAUNCHD_FAULT stages one failure, as `<fault>:<label>`:
//   kill-on-bootstrap  the calling process dies before the job is started
//   fail-<verb>        that launchctl verb fails for the label, once
//   never-answers      the job's first start is a program that never opens its port
//   fail-accept        the write that records the label's healthy new service
//                      as accepted fails, once
//   kill-at-<step>     the calling process dies when an upgrade of the label
//                      has done the work of that step and is about to record it

import childProcess from 'node:child_process';
import fs, { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';

const stateDir = process.env.FAKE_LAUNCHD_STATE;
if (stateDir === undefined || stateDir.length === 0) {
  throw new Error('fake-launchctl: FAKE_LAUNCHD_STATE must name a scratch folder');
}
mkdirSync(stateDir, { recursive: true });

const realSpawnSync = childProcess.spawnSync;
const result = (status, stdout = '', stderr = '') => ({
  pid: 0,
  status,
  signal: null,
  stdout,
  stderr,
  output: [null, stdout, stderr],
});

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const jobPath = (label) => join(stateDir, `${label}.json`);
const readJob = (label) =>
  existsSync(jobPath(label)) ? JSON.parse(readFileSync(jobPath(label), 'utf8')) : undefined;

// launchd remembers a disabled label whether or not it is loaded.
const disabledPath = join(stateDir, 'disabled');
const disabledLabels = () =>
  existsSync(disabledPath) ? readFileSync(disabledPath, 'utf8').split('\n').filter(Boolean) : [];
function setDisabled(label, disabled) {
  const labels = disabledLabels().filter((name) => name !== label);
  if (disabled) labels.push(label);
  writeFileSync(disabledPath, labels.map((name) => `${name}\n`).join(''));
}

// A staged fault happens once in the process it is set for, so the command
// that meets it can still put the same label back the way it was.
let faultPending = true;
function fault(name, label) {
  if (!faultPending || process.env.FAKE_LAUNCHD_FAULT !== `${name}:${label}`) return false;
  faultPending = false;
  return true;
}

function unescapeXml(value) {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function readPlist(path) {
  const text = readFileSync(path, 'utf8');
  const strings = (block) =>
    [...(block ?? '').matchAll(/<string>([^<]*)<\/string>/g)].map((match) => unescapeXml(match[1]));
  const label = /<key>Label<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
  const program = strings(/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(text)?.[1]);
  const envBlock = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(text)?.[1] ?? '';
  const env = Object.fromEntries(
    [...envBlock.matchAll(/<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g)].map((match) => [
      unescapeXml(match[1]),
      unescapeXml(match[2]),
    ]),
  );
  const cwd = /<key>WorkingDirectory<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1];
  if (label === undefined || program.length === 0) {
    throw new Error(`fake-launchctl: ${path} has no Label or ProgramArguments`);
  }
  return { label: unescapeXml(label), program, env, cwd: cwd && unescapeXml(cwd) };
}

// The shell exits at once, so the job is never a child of this process: it
// outlives the CLI and never lingers as an unreaped process that looks alive.
function start(job) {
  const plist = readPlist(job.plistPath);
  const program = fault('never-answers', plist.label)
    ? // The state folder is named so that a clean-up can tell whose process this is.
      [process.execPath, '-e', 'setInterval(() => undefined, 1 << 30)', stateDir]
    : plist.program;
  const started = realSpawnSync(
    '/bin/sh',
    ['-c', '"$@" </dev/null >/dev/null 2>&1 & echo $!', 'sh', ...program],
    {
      cwd: plist.cwd,
      encoding: 'utf8',
      // Only what the plist declares, as under launchd.
      env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: process.env.HOME, ...plist.env },
    },
  );
  const pid = Number(started.stdout.trim());
  if (started.status !== 0 || !Number.isInteger(pid) || pid <= 0) {
    throw new Error(`fake-launchctl: could not start ${plist.label}: ${started.stderr}`);
  }
  writeFileSync(jobPath(job.label), JSON.stringify({ ...job, pid }));
}

function launchctl(args) {
  const [verb, ...rest] = args;
  const target = rest.at(-1) ?? '';
  const label = verb === 'bootstrap' ? readPlist(target).label : target.split('/').pop();
  if (fault(`fail-${verb}`, label)) {
    return result(5, '', `${verb} failed: 5: Input/output error`);
  }
  const job = readJob(label);
  if (verb === 'bootstrap') {
    if (job !== undefined || disabledLabels().includes(label)) {
      return result(5, '', 'Bootstrap failed: 5: Input/output error');
    }
    if (fault('kill-on-bootstrap', label)) {
      // An operator's machine losing power between "old stopped" and "new started".
      process.kill(process.pid, 'SIGKILL');
    }
    start({ label, plistPath: target });
    return result(0);
  }
  if (verb === 'enable' || verb === 'disable') {
    setDisabled(label, verb === 'disable');
    return result(0);
  }
  if (verb === 'print-disabled') {
    const lines = disabledLabels().map((name) => `\t\t"${name}" => disabled\n`);
    return result(0, `\tdisabled services = {\n${lines.join('')}\t}\n`);
  }
  if (verb === 'print') {
    if (job === undefined) return result(113, '', `Could not find service "${label}" in domain`);
    return alive(job.pid)
      ? result(0, `${target} = {\n\tstate = running\n\tpid = ${job.pid}\n}\n`)
      : result(0, `${target} = {\n\tstate = not running\n}\n`);
  }
  if (verb === 'kickstart') {
    if (job === undefined) return result(113, '', `Could not find service "${label}" in domain`);
    if (!alive(job.pid)) start(job);
    return result(0);
  }
  if (verb === 'bootout') {
    if (job === undefined) return result(3, '', 'Boot-out failed: 3: No such process');
    if (alive(job.pid)) process.kill(job.pid, 'SIGTERM');
    for (let waited = 0; alive(job.pid); waited += 50) {
      if (waited === 5_000) process.kill(job.pid, 'SIGKILL');
      sleep(50);
    }
    rmSync(jobPath(label), { force: true });
    return result(0);
  }
  return result(64, '', `fake-launchctl: unsupported launchctl ${args.join(' ')}`);
}

/** True when a command line, in any of the shapes child_process accepts,
 * would run launchctl. */
function runsLaunchctl(command, args) {
  const words = [command, ...(Array.isArray(args) ? args : [])].filter(
    (word) => typeof word === 'string',
  );
  return words.some((word) => /(^|[\s/"'=;|&(])launchctl($|[\s"';|&)])/.test(word));
}

function refuse(route, command) {
  throw new Error(
    `fake-launchctl: ${route}(${JSON.stringify(command)}) would reach the real launchctl; ` +
      "only spawnSync('/bin/launchctl', …) is stood in for",
  );
}

childProcess.spawnSync = (command, args, options) => {
  if (command === '/bin/launchctl' && Array.isArray(args)) return launchctl(args);
  if (runsLaunchctl(command, args)) refuse('spawnSync', command);
  return realSpawnSync(command, args, options);
};
function guarded(route, real) {
  const guard = (command, args, ...rest) => {
    if (runsLaunchctl(command, args)) refuse(route, command);
    return real(command, args, ...rest);
  };
  // util.promisify(exec) and (execFile) call a function stored on the original.
  const promisified = real[promisify.custom];
  if (promisified !== undefined) {
    Object.defineProperty(guard, promisify.custom, {
      value: guarded(`promisify(${route})`, promisified),
    });
  }
  return guard;
}
for (const route of ['spawn', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
  childProcess[route] = guarded(route, childProcess[route]);
}

// The last step of a cutover is a file write, which no launchctl verb can fail.
const realRenameSync = fs.renameSync;
fs.renameSync = (from, to) => {
  if (basename(String(to)) === 'cutover.json') {
    const receipt = JSON.parse(readFileSync(from, 'utf8'));
    if (receipt.status === 'active_next' && fault('fail-accept', receipt.nextLabel)) {
      throw Object.assign(new Error('ENOSPC: no space left on device, rename'), { code: 'ENOSPC' });
    }
  }
  if (basename(String(to)).endsWith('.upgrade.json')) {
    const record = JSON.parse(readFileSync(from, 'utf8'));
    if (fault(`kill-at-${record.step}`, record.label)) process.kill(process.pid, 'SIGKILL');
  }
  return realRenameSync(from, to);
};
syncBuiltinESMExports();
