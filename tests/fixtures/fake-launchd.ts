import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { basename, join } from 'node:path';
import { ECHO_CONTEXT_VERSION } from '../../src/version.js';

interface SpawnResult {
  status: number;
  stdout: string;
  stderr: string;
}

interface Job {
  pid: number | null;
  startedAt: number;
  healthyAfterMs: number;
  /** Which start of this label the running process is, counted from 1. */
  start: number;
  env: Record<string, string>;
  runAtLoad: boolean;
  keepAlive: boolean;
  server: Server | null;
  listening: boolean;
}

/** How one label's daemon and launchd job behave. */
export interface DaemonBehaviour {
  /** Time until /healthz reports healthy, for every start after the first:
   * a daemon that has history to catch up on when it is started again. */
  restartHealthyAfterMs?: number;
  neverHealthy?: boolean;
  /** The one start, counted from 1, that never becomes healthy. */
  neverHealthyOnStart?: number;
  /** What /healthz reports until the daemon is healthy; `starting` if unset. */
  untilHealthy?: 'catching_up' | 'unhealthy';
  /** The one start, counted from 1, whose capture reports itself unhealthy
   * while the daemon as a whole reports `untilHealthy`. */
  captureFailsOnStart?: number;
  /** How long that start has run when its capture begins to fail: a
   * provider that is only begun once the one before it has caught up. */
  captureFailsAfterMs?: number;
  /** Identity fields /healthz reports in place of the plist's: a healthy
   * daemon that is not the one that was installed. */
  reports?: Record<string, string>;
  /** launchctl verbs that fail for this label. */
  failingVerbs?: string[];
  /** How long a booted-out daemon goes on holding its port while it exits. */
  releasesPortAfterMs?: number;
  /** The process exits before it binds its port, as a daemon that refuses
   * its database does. */
  exitsAtStart?: boolean;
}

/** What launchd holds at one moment: enough to put it back after a kill. */
export interface LaunchdState {
  disabled: string[];
  jobs: Array<{ label: string; running: boolean }>;
}

const ok = (stdout = ''): SpawnResult => ({ status: 0, stdout, stderr: '' });
const failed = (status: number, stderr: string): SpawnResult => ({
  status,
  stdout: '',
  stderr,
});

function readPlist(plistPath: string): Pick<Job, 'env' | 'runAtLoad' | 'keepAlive'> {
  const raw = readFileSync(plistPath, 'utf8');
  const env: Record<string, string> = {};
  for (const match of raw.matchAll(
    /<key>(ECHO_CONTEXT_[A-Z_]+)<\/key>\s*<string>([^<]*)<\/string>/g,
  )) {
    env[match[1]!] = match[2]!;
  }
  return {
    env,
    runAtLoad: /<key>RunAtLoad<\/key>\s*<true\/>/.test(raw),
    keepAlive: /<key>KeepAlive<\/key>\s*(<true\/>|<dict>)/.test(raw),
  };
}

/**
 * A stand-in for the per-user launchd domain and the daemons it runs: loaded
 * jobs, the disabled list, and one real loopback HTTP listener per running
 * job that answers /healthz from the identity in its plist. It answers the
 * launchctl, lsof, plutil and sleep invocations the launchd commands make.
 */
class FakeLaunchd {
  home = '';
  readonly disabled = new Set<string>();
  readonly behaviour = new Map<string, DaemonBehaviour>();
  private readonly jobs = new Map<string, Job>();
  private readonly byHand: Job[] = [];
  private readonly starts = new Map<string, number>();
  private readonly exiting = new Set<{ pid: number; port: string; server: Server }>();
  private nextPid = 40_000;
  /** Called after every launchctl call that changed state. */
  onChange: ((call: string) => void) | null = null;

  async reset(home: string): Promise<void> {
    await this.powerOff();
    this.home = home;
    this.disabled.clear();
    this.behaviour.clear();
    this.starts.clear();
    this.onChange = null;
  }

  capture(): LaunchdState {
    return {
      disabled: [...this.disabled].sort(),
      jobs: [...this.jobs]
        .map(([label, job]) => ({ label, running: job.pid !== null }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    };
  }

  /** Put launchd back as it was captured; the plists must be back already. */
  async restore(state: LaunchdState): Promise<void> {
    await this.powerOff();
    this.disabled.clear();
    for (const label of state.disabled) this.disabled.add(label);
    for (const { label, running } of state.jobs) {
      const job = this.load(join(this.home, 'Library', 'LaunchAgents', `${label}.plist`));
      this.jobs.set(label, job);
      if (running) this.startProcess(label, job);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  loaded(): string[] {
    return [...this.jobs.keys()].sort();
  }

  /** Labels whose process is alive, whether or not it is healthy yet. */
  running(): string[] {
    return [...this.jobs]
      .filter(([, job]) => job.pid !== null)
      .map(([label]) => label)
      .sort();
  }

  isHealthy(label: string): boolean {
    const job = this.jobs.get(label);
    if (job === undefined || job.pid === null || !job.listening) return false;
    const behaviour = this.behaviour.get(label);
    return (
      behaviour?.neverHealthy !== true &&
      behaviour?.neverHealthyOnStart !== job.start &&
      Date.now() - job.startedAt >= job.healthyAfterMs
    );
  }

  private startProcess(label: string, job: Job): void {
    if (job.pid !== null || this.behaviour.get(label)?.exitsAtStart === true) return;
    job.pid = this.nextPid;
    this.nextPid += 1;
    job.startedAt = Date.now();
    const starts = (this.starts.get(label) ?? 0) + 1;
    this.starts.set(label, starts);
    job.start = starts;
    job.healthyAfterMs =
      starts > 1 ? (this.behaviour.get(label)?.restartHealthyAfterMs ?? 0) : 0;
    const server = createServer((request, response) => {
      const healthy = this.isHealthy(label);
      response.statusCode = request.url === '/healthz' ? (healthy ? 200 : 503) : 404;
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          status: healthy ? 'healthy' : (this.behaviour.get(label)?.untilHealthy ?? 'starting'),
          components: {
            ...(this.behaviour.get(label)?.captureFailsOnStart === job.start &&
            Date.now() - job.startedAt >= (this.behaviour.get(label)?.captureFailsAfterMs ?? 0)
              ? { claude_code: { status: 'unhealthy', message: 'capture cannot be stored' } }
              : {}),
            runtime: {
              details: {
                version: ECHO_CONTEXT_VERSION,
                instance_nonce: job.env['ECHO_CONTEXT_INSTANCE_NONCE'],
                artifact_digest: job.env['ECHO_CONTEXT_ARTIFACT_DIGEST'],
                promotion_receipt_digest:
                  job.env['ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST'],
                database_id: job.env['ECHO_CONTEXT_DATABASE_ID'],
                ...this.behaviour.get(label)?.reports,
              },
            },
          },
        }),
      );
    });
    job.server = server;
    server.once('listening', () => {
      job.listening = job.server === server;
    });
    // A daemon that cannot bind its port exits, as the real one does.
    server.once('error', () => {
      if (job.server === server) this.stopProcess(job);
    });
    server.listen(Number(job.env['ECHO_CONTEXT_PORT']), '127.0.0.1');
  }

  private stopProcess(job: Job): void {
    job.pid = null;
    job.listening = false;
    job.server?.close();
    job.server?.closeAllConnections();
    job.server = null;
  }

  /** launchd forgets the job at once; its process may take a while to exit. */
  private bootOut(label: string, job: Job): void {
    const lingerMs = this.behaviour.get(label)?.releasesPortAfterMs ?? 0;
    const { pid, server } = job;
    if (lingerMs > 0 && pid !== null && server !== null && job.listening) {
      const exiting = { pid, port: job.env['ECHO_CONTEXT_PORT'] ?? '', server };
      this.exiting.add(exiting);
      job.server = null;
      setTimeout(() => this.exit(exiting), lingerMs).unref();
    }
    this.stopProcess(job);
    this.jobs.delete(label);
  }

  private exit(exiting: { pid: number; port: string; server: Server }): void {
    if (!this.exiting.delete(exiting)) return;
    exiting.server.close();
    exiting.server.closeAllConnections();
  }

  private bootstrap(plistPath: string): SpawnResult {
    const label = basename(plistPath, '.plist');
    if (!existsSync(plistPath)) return failed(5, 'Bootstrap failed: 5: Input/output error');
    if (this.disabled.has(label) || this.jobs.has(label)) {
      return failed(5, 'Bootstrap failed: 5: Input/output error');
    }
    const job = this.load(plistPath);
    this.jobs.set(label, job);
    // A loaded job without RunAtLoad waits to be started.
    if (job.runAtLoad) this.startProcess(label, job);
    return ok();
  }

  private load(plistPath: string): Job {
    return {
      pid: null,
      startedAt: 0,
      healthyAfterMs: 0,
      start: 0,
      ...(plistPath === '' ? { env: {}, runAtLoad: false, keepAlive: false } : readPlist(plistPath)),
      server: null,
      listening: false,
    };
  }

  private launchctl(args: readonly string[]): SpawnResult {
    const result = this.apply(args);
    const changes = ['bootstrap', 'kickstart', 'bootout', 'enable', 'disable'];
    if (result.status === 0 && changes.includes(args[0] ?? '')) {
      this.onChange?.(`launchctl ${args[0]} ${basename(args.at(-1) ?? '', '.plist')}`);
    }
    return result;
  }

  private apply(args: readonly string[]): SpawnResult {
    const [verb, target, plistPath] = args;
    const label = target?.split('/').at(-1) ?? '';
    const job = this.jobs.get(label);
    if (verb !== undefined && this.behaviour.get(label)?.failingVerbs?.includes(verb) === true) {
      return failed(5, `${verb} failed: 5: Input/output error`);
    }
    switch (verb) {
      case 'bootstrap':
        return this.bootstrap(plistPath ?? '');
      case 'kickstart':
        if (job === undefined) return failed(113, 'Could not find service');
        this.startProcess(label, job);
        return ok();
      case 'bootout':
        if (job === undefined) return failed(3, 'Boot-out failed: 3: No such process');
        this.bootOut(label, job);
        return ok();
      case 'print':
        if (job === undefined) return failed(113, 'Could not find service');
        return ok(
          job.pid === null
            ? '\tstate = not running\n'
            : `\tstate = running\n\tpid = ${job.pid}\n`,
        );
      case 'print-disabled':
        return ok(
          `\tdisabled services = {\n${[...new Set([...this.disabled, ...this.jobs.keys()])]
            .map(
              (name) =>
                `\t\t"${name}" => ${this.disabled.has(name) ? 'disabled' : 'enabled'}\n`,
            )
            .join('')}\t}\n`,
        );
      case 'enable':
        this.disabled.delete(label);
        return ok();
      case 'disable':
        this.disabled.add(label);
        return ok();
      default:
        return failed(64, `unsupported launchctl verb: ${String(verb)}`);
    }
  }

  private lsof(args: readonly string[]): SpawnResult {
    const port = /^-iTCP:(\d+)$/.exec(args.find((arg) => arg.startsWith('-iTCP:')) ?? '')?.[1];
    const pids = [
      ...[...this.jobs.values(), ...this.byHand]
        .filter((job) => job.listening && job.env['ECHO_CONTEXT_PORT'] === port)
        .map((job) => job.pid),
      ...[...this.exiting].filter((process) => process.port === port).map((process) => process.pid),
    ].map((pid) => `p${pid}\n`);
    return pids.length > 0 ? ok(pids.join('')) : { status: 1, stdout: '', stderr: '' };
  }

  spawnSync = (command: string, args: readonly string[] = []): SpawnResult => {
    if (command === '/bin/launchctl') return this.launchctl(args);
    if (command === '/usr/sbin/lsof') return this.lsof(args);
    if (command === '/usr/bin/plutil' || command === '/bin/sleep') return ok();
    return failed(127, `unexpected command: ${command}`);
  };

  /** A daemon someone started from a shell: it holds the port, and launchd
   * knows nothing of it. */
  async runByHand(port: number): Promise<void> {
    const job = this.load('');
    job.env['ECHO_CONTEXT_PORT'] = String(port);
    job.pid = this.nextPid;
    this.nextPid += 1;
    job.server = createServer((_request, response) => {
      response.statusCode = 503;
      response.end('{}');
    });
    this.byHand.push(job);
    await new Promise<void>((resolve) => {
      job.server!.listen(port, '127.0.0.1', () => {
        job.listening = true;
        resolve();
      });
    });
  }

  /** Stop every process and forget every loaded job, as a shutdown does. */
  async powerOff(): Promise<void> {
    for (const job of [...this.jobs.values(), ...this.byHand]) this.stopProcess(job);
    this.byHand.length = 0;
    this.jobs.clear();
    for (const process of [...this.exiting]) this.exit(process);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }

  /** A reboot and login: launchd loads every enabled agent in the folder. */
  async rebootAndLogin(): Promise<void> {
    await this.powerOff();
    const folder = join(this.home, 'Library', 'LaunchAgents');
    for (const file of readdirSync(folder).sort()) {
      if (file.endsWith('.plist')) this.bootstrap(join(folder, file));
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  /** The daemon dies. launchd starts it again only under KeepAlive. */
  async crash(label: string): Promise<void> {
    const job = this.jobs.get(label);
    if (job === undefined) return;
    this.stopProcess(job);
    await new Promise((resolve) => setTimeout(resolve, 50));
    if (job.keepAlive) this.startProcess(label, job);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  /** The daemon dies and launchd has it running again before anyone looks:
   * another process, on the same port. */
  restartAtOnce(label: string): void {
    const job = this.jobs.get(label);
    if (job === undefined || job.pid === null) return;
    job.pid = this.nextPid;
    this.nextPid += 1;
    job.startedAt = Date.now();
  }

  /** The operator runs `launchctl bootout` by hand. */
  bootout(label: string): void {
    this.launchctl(['bootout', `gui/0/${label}`]);
  }
}

export const fakeLaunchd = new FakeLaunchd();
