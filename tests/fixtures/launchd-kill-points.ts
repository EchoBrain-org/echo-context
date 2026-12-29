import { cpSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { NEW, OLD, type ScratchHome } from './launchd-scratch-home.js';
import {
  authorityReceiptPath,
  readAuthorityReceipt,
} from '../../src/runtime/authority-receipt.js';
import { fakeLaunchd, type LaunchdState } from './fake-launchd.js';

export interface KillPoint {
  after: string;
  enabled: string[];
  status: string | null;
  launchd: LaunchdState;
  files: string;
}

/** Tools to stop a launchd command after each of its steps, as a kill would,
 * and to check what is left. */
export function useKillPoints(scratch: ScratchHome): {
  agentsDir: () => string;
  enabledAgents: () => string[];
  killPointsOf: (command: () => Promise<unknown>) => Promise<KillPoint[]>;
  returnTo: (point: KillPoint) => Promise<void>;
  expectOneAgentCanStart: (points: KillPoint[]) => void;
  expectRecoverSettles: (points: KillPoint[], legacyRuns?: boolean) => Promise<void>;
} {
  // The commands poll every half or quarter second. Here those waits run
  // ten times faster, so every stopping point can be tried.
  beforeEach(() => {
    const wait = globalThis.setTimeout;
    vi.stubGlobal(
      'setTimeout',
      (run: () => void, ms?: number) => wait(run, ms !== undefined && ms >= 250 ? ms / 10 : ms),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const agentsDir = (): string => join(scratch.home, 'Library', 'LaunchAgents');
  const stateDir = (): string => join(scratch.newConfig.home, 'state');

  /** The agents launchd would load at the next login. */
  function enabledAgents(): string[] {
    return [NEW, OLD].filter(
      (label) =>
        existsSync(join(agentsDir(), `${label}.plist`)) && !fakeLaunchd.disabled.has(label),
    );
  }

  function receiptStatus(): string | null {
    return existsSync(authorityReceiptPath(scratch.newConfig.home))
      ? readAuthorityReceipt(scratch.newConfig.home).status
      : null;
  }

  /** The agent a settled receipt says holds authority. */
  function holder(status: string | null): string | null {
    if (status === 'active_next') return NEW;
    if (status === 'cutover_failed' || status === 'rolled_back') return OLD;
    return null;
  }

  function capturePoint(after: string, points: KillPoint[]): void {
    const files = join(scratch.home, 'kill-points', `${points.length}-${Math.random()}`);
    cpSync(agentsDir(), join(files, 'agents'), { recursive: true });
    if (existsSync(stateDir())) cpSync(stateDir(), join(files, 'state'), { recursive: true });
    points.push({
      after,
      enabled: enabledAgents(),
      status: receiptStatus(),
      launchd: fakeLaunchd.capture(),
      files,
    });
  }

  /** Run a command to its end and keep the machine's state after every
   * launchctl call and file write it made: each is where a kill would have
   * left it. The last point is the command's own return. */
  async function killPointsOf(command: () => Promise<unknown>): Promise<KillPoint[]> {
    const points: KillPoint[] = [];
    fakeLaunchd.onChange = (call) => capturePoint(call, points);
    let outcome = 'returned';
    try {
      await command();
    } catch {
      outcome = 'refused';
    } finally {
      fakeLaunchd.onChange = null;
    }
    capturePoint(outcome, points);
    return points;
  }

  async function returnTo(point: KillPoint): Promise<void> {
    await fakeLaunchd.powerOff();
    rmSync(agentsDir(), { recursive: true, force: true });
    cpSync(join(point.files, 'agents'), agentsDir(), { recursive: true });
    rmSync(stateDir(), { recursive: true, force: true });
    if (existsSync(join(point.files, 'state'))) {
      cpSync(join(point.files, 'state'), stateDir(), { recursive: true });
    }
    await fakeLaunchd.restore(point.launchd);
  }

  /** At most one agent can start, and under a settled receipt it is the one
   * the receipt names. */
  function expectOneAgentCanStart(points: KillPoint[]): void {
    for (const point of points) {
      const where = `after ${point.after} (receipt ${point.status})`;
      expect(point.enabled.length, where).toBeLessThanOrEqual(1);
      const named = holder(point.status);
      if (named !== null) expect([[], [named]], where).toContainEqual(point.enabled);
    }
  }

  /** From every distinct state a kill could leave, `recover` settles on
   * one healthy daemon, which is also the only agent the next login starts.
   * The same holds when a login comes first, and that login starts at most
   * one agent. */
  async function expectRecoverSettles(
    points: KillPoint[],
    legacyRuns = true,
  ): Promise<void> {
    // What a login starts depends only on which agents are enabled.
    const distinctBy = (key: (point: KillPoint) => unknown): KillPoint[] => {
      const seen = new Set<string>();
      return points.filter((point) => {
        const id = JSON.stringify(key(point));
        if (point.status === null || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
    };
    const cases = [
      ...distinctBy((point) => [point.status, point.launchd]).map(
        (point) => [point, false] as const,
      ),
      ...distinctBy((point) => [point.status, point.enabled]).map(
        (point) => [point, true] as const,
      ),
    ];
    for (const [point, loginFirst] of cases) {
      const where =
        `after ${point.after} (receipt ${point.status})` +
        (loginFirst ? ', then a login' : '');

      await returnTo(point);
      if (loginFirst) {
        await fakeLaunchd.rebootAndLogin();
        expect(fakeLaunchd.loaded().length, where).toBeLessThanOrEqual(1);
      }

      const recovered = await scratch.recover();
      const settled = receiptStatus();
      const named = recovered.acceptedAuthority === 'next' ? NEW : OLD;
      expect(holder(settled), where).toBe(named);
      const runs = named === NEW || legacyRuns;
      expect(fakeLaunchd.running(), where).toEqual(runs ? [named] : []);
      if (runs) expect(fakeLaunchd.isHealthy(named), where).toBe(true);
      expect([[], [named]], where).toContainEqual(enabledAgents());

      await fakeLaunchd.rebootAndLogin();
      expect(fakeLaunchd.loaded(), where).toEqual(runs ? [named] : []);
    }
  }

  return {
    agentsDir,
    enabledAgents,
    killPointsOf,
    returnTo,
    expectOneAgentCanStart,
    expectRecoverSettles,
  };
}
