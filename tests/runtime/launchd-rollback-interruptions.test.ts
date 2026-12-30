import { NEW, OLD, useScratchHome } from '../fixtures/launchd-scratch-home.js';
import { describe, expect, it } from 'vitest';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';
import { useKillPoints } from '../fixtures/launchd-kill-points.js';

describe('wherever a rollback or a recover stops', () => {
  const scratch = useScratchHome(1_500);
  const { killPointsOf, returnTo, expectOneAgentCanStart, expectRecoverSettles } = useKillPoints(scratch);

  it('a rollback leaves at most one agent able to start at every step, and recover settles each', async () => {
    await scratch.installOld();
    await scratch.cutover();
    const points = await killPointsOf(scratch.rollback);
    expect(points.at(-1)).toMatchObject({
      after: 'returned',
      enabled: [OLD],
      status: 'rolled_back',
    });
    expectOneAgentCanStart(points);
    await expectRecoverSettles(points);
  }, 240_000);

  it('a rollback that fails leaves the new agent as the only one able to start, at every step', async () => {
    await scratch.installOld();
    await scratch.cutover();
    fakeLaunchd.behaviour.set(OLD, { neverHealthy: true });
    const points = await killPointsOf(scratch.rollback);
    expect(points.at(-1)).toMatchObject({
      after: 'refused',
      enabled: [NEW],
      status: 'active_next',
    });
    expectOneAgentCanStart(points);
    await expectRecoverSettles(points);
  }, 240_000);

  it('recover returns to the new service when an interrupted rollback finds the old one cannot start', async () => {
    await scratch.installOld();
    await scratch.cutover();
    const points = await killPointsOf(scratch.rollback);
    fakeLaunchd.behaviour.set(OLD, { exitsAtStart: true });
    await expectRecoverSettles(points.filter((point) => point.status === 'rollback_ambiguous'));
  }, 240_000);

  it('recover says why when it returns to the new service instead of finishing the rollback', async () => {
    await scratch.installOld();
    await scratch.cutover();
    const interrupted = (await killPointsOf(scratch.rollback)).find(
      (point) => point.status === 'rollback_ambiguous',
    )!;

    await returnTo(interrupted);
    const finished = await scratch.recover();
    expect(finished).toMatchObject({ status: 'rolled_back', acceptedAuthority: 'legacy' });
    expect(finished.rollbackNotFinished).toBeUndefined();

    await returnTo(interrupted);
    fakeLaunchd.behaviour.set(OLD, { exitsAtStart: true });
    const returned = await scratch.recover();
    expect(returned).toMatchObject({ status: 'active_next', acceptedAuthority: 'next' });
    expect(returned.rollbackNotFinished).toMatch(new RegExp(`${OLD}.*did not`));
    expect(fakeLaunchd.running()).toEqual([NEW]);
  }, 240_000);

  it('recover itself leaves at most one agent able to start at every step', async () => {
    await scratch.installOld();
    const cutoverPoints = await killPointsOf(scratch.cutover);
    const interruptedCutover = cutoverPoints.find(
      (point) => point.after === `launchctl bootstrap ${NEW}`,
    )!;
    await returnTo(interruptedCutover);
    const fromCutover = await killPointsOf(scratch.recover);
    expect(fromCutover.at(-1)).toMatchObject({ enabled: [OLD], status: 'cutover_failed' });
    expectOneAgentCanStart(fromCutover);
    await expectRecoverSettles(fromCutover);

    await returnTo(cutoverPoints.at(-1)!);
    const interruptedRollback = (await killPointsOf(scratch.rollback)).find(
      (point) => point.after === `launchctl bootout ${NEW}`,
    )!;
    await returnTo(interruptedRollback);
    const fromRollback = await killPointsOf(scratch.recover);
    expect(fromRollback.at(-1)).toMatchObject({ enabled: [OLD], status: 'rolled_back' });
    expectOneAgentCanStart(fromRollback);
    await expectRecoverSettles(fromRollback);
  }, 240_000);
});
