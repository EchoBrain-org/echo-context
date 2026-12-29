import { NEW, OLD, useScratchHome } from '../fixtures/launchd-scratch-home.js';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';
import { useKillPoints } from '../fixtures/launchd-kill-points.js';

describe('wherever a cutover or an install stops', () => {
  const scratch = useScratchHome(1_500);
  const {
    agentsDir,
    enabledAgents,
    killPointsOf,
    returnTo,
    expectOneAgentCanStart,
    expectRecoverSettles,
  } = useKillPoints(scratch);

  it('a cutover leaves at most one agent able to start at every step, and recover settles each', async () => {
    await scratch.installOld();
    const points = await killPointsOf(scratch.cutover);
    expect(points.at(-1)).toMatchObject({ after: 'returned', enabled: [NEW] });
    expect(points.map((point) => point.after)).toContain('write cutover.json');
    expectOneAgentCanStart(points);
    await expectRecoverSettles(points);
  }, 240_000);

  it('a cutover that fails leaves the old agent as the only one able to start, at every step', async () => {
    await scratch.installOld();
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    const points = await killPointsOf(scratch.cutover);
    expect(points.at(-1)).toMatchObject({
      after: 'refused',
      enabled: [OLD],
      status: 'cutover_failed',
    });
    expectOneAgentCanStart(points);
    await expectRecoverSettles(points);
  }, 240_000);

  it('a cutover that fails leaves an old agent the operator had stopped and disabled as it was', async () => {
    await scratch.installOld();
    fakeLaunchd.bootout(OLD);
    fakeLaunchd.disabled.add(OLD);
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    const points = await killPointsOf(scratch.cutover);
    expect(points.at(-1)).toMatchObject({
      after: 'refused',
      enabled: [],
      status: 'cutover_failed',
    });
    expectOneAgentCanStart(points);
    await expectRecoverSettles(points, false);
  }, 240_000);

  it('a failed cutover over an existing new agent leaves that agent unable to start', async () => {
    await scratch.installOld();
    writeFileSync(
      join(agentsDir(), `${NEW}.plist`),
      readFileSync(join(agentsDir(), `${OLD}.plist`), 'utf8').replaceAll(OLD, NEW),
    );
    fakeLaunchd.disabled.add(NEW);
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    const points = await killPointsOf(() => scratch.cutover({ replace: true }));
    expect(points.at(-1)).toMatchObject({
      after: 'refused',
      enabled: [OLD],
      status: 'cutover_failed',
    });
    expectOneAgentCanStart(points);
    await expectRecoverSettles(points);
  }, 240_000);

  it('after a rollback whose old service no longer starts, the operator returns to the new one', async () => {
    await scratch.installOld();
    await scratch.cutover();
    await scratch.rollback();
    fakeLaunchd.behaviour.set(OLD, { exitsAtStart: true });
    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.running()).toEqual([]);
    await expect(scratch.recover()).rejects.toThrow(/did not remain running and reachable/);

    // The old agent can still start, so the new one is refused.
    await expect(scratch.installNew()).rejects.toThrow(
      new RegExp(`launchctl disable gui/\\d+/${OLD.replaceAll('.', '\\.')}`),
    );
    expect(enabledAgents()).toEqual([OLD]);

    fakeLaunchd.bootout(OLD);
    fakeLaunchd.disabled.add(OLD);
    const points = await killPointsOf(scratch.installNew);
    expect(points.at(-1)).toMatchObject({
      after: 'returned',
      enabled: [NEW],
      status: 'active_next',
    });
    for (const point of points) expect(point.enabled.length).toBeLessThanOrEqual(1);
    expect(fakeLaunchd.isHealthy(NEW)).toBe(true);
    expect(await scratch.recover()).toMatchObject({ acceptedAuthority: 'next' });

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([NEW]);
    await scratch.rollback().catch(() => undefined);
    expect(enabledAgents()).toEqual([NEW]);
  }, 240_000);

  it('names the way out when an interrupted cutover finds the old service cannot start, and that way works from every step', async () => {
    await scratch.installOld();
    const points = await killPointsOf(scratch.cutover);
    fakeLaunchd.behaviour.set(OLD, { exitsAtStart: true });
    const seen = new Set<string>();
    for (const point of points) {
      const key = JSON.stringify([point.status, point.launchd]);
      if (point.status === 'active_next' || seen.has(key)) continue;
      seen.add(key);
      const where = `after ${point.after} (receipt ${point.status})`;
      await returnTo(point);

      await expect(scratch.recover(), where).rejects.toThrow(
        /reinstall the next service with install --replace/,
      );
      expect(enabledAgents().length, where).toBeLessThanOrEqual(1);
      expect(fakeLaunchd.running(), where).toEqual([]);

      fakeLaunchd.bootout(OLD);
      fakeLaunchd.disabled.add(OLD);
      await scratch.installNew();
      expect(enabledAgents(), where).toEqual([NEW]);
      expect(fakeLaunchd.isHealthy(NEW), where).toBe(true);
      expect(await scratch.recover(), where).toMatchObject({ acceptedAuthority: 'next' });
      await fakeLaunchd.rebootAndLogin();
      expect(fakeLaunchd.loaded(), where).toEqual([NEW]);
    }
  }, 240_000);

  it('a failed reinstall over a disabled agent leaves it disabled', async () => {
    await scratch.installOld();
    await scratch.cutover();
    await scratch.rollback();
    fakeLaunchd.bootout(OLD);
    fakeLaunchd.disabled.add(OLD);
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    const points = await killPointsOf(scratch.installNew);
    expect(points.at(-1)).toMatchObject({ after: 'refused', enabled: [], status: 'rolled_back' });
    expect(fakeLaunchd.running()).toEqual([]);
  }, 60_000);
});
