// A stand-in for /bin/launchctl, loaded into the real CLI with `node --import`
// by tools/verify-operator-commands.mjs. It keeps its jobs in a scratch folder
// and starts each job's program as an ordinary detached process, so operator
// commands can be exercised without touching the user's launchd domain.
//
// It implements the four verbs the CLI uses: print, bootstrap, kickstart and
// bootout. It does not restart a job that exits (KeepAlive), start jobs at
// login (RunAtLoad), or reproduce launchd's own error texts beyond the three
// the CLI matches on.

import childProcess from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';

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
  const started = realSpawnSync(
    '/bin/sh',
    ['-c', '"$@" </dev/null >/dev/null 2>&1 & echo $!', 'sh', ...plist.program],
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
  if (verb === 'bootstrap') {
    const { label } = readPlist(target);
    if (readJob(label) !== undefined) return result(5, '', 'Bootstrap failed: 5: Input/output error');
    if (process.env.FAKE_LAUNCHD_KILL_ON_BOOTSTRAP === label) {
      // An operator's machine losing power between "old stopped" and "new started".
      process.kill(process.pid, 'SIGKILL');
    }
    start({ label, plistPath: target });
    return result(0);
  }
  const label = target.split('/').pop();
  const job = readJob(label);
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
      if (waited === 10_000) process.kill(job.pid, 'SIGKILL');
      sleep(50);
    }
    rmSync(jobPath(label), { force: true });
    return result(0);
  }
  return result(64, '', `fake-launchctl: unsupported launchctl ${args.join(' ')}`);
}

childProcess.spawnSync = (command, args, options) =>
  command === '/bin/launchctl' ? launchctl(args) : realSpawnSync(command, args, options);
syncBuiltinESMExports();
