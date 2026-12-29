import { writeFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  authorityReceiptPath,
  readAuthorityReceipt,
} from '../../src/runtime/authority-receipt.js';
import { rollbackLaunchdCutover } from '../../src/runtime/launchd.js';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';
import {
  ARTIFACT,
  DEADLINE_MS,
  eventually,
  NEW,
  OLD,
  useLaunchdScratch,
} from '../fixtures/launchd-scratch.js';

vi.mock('node:child_process', async (original) =>
  (await import('../fixtures/launchd-mocks.js')).childProcess(original),
);
vi.mock('node:os', async (original) =>
  (await import('../fixtures/launchd-mocks.js')).os(original),
);
vi.mock('../../src/runtime/promotion-receipt.js', async () =>
  (await import('../fixtures/launchd-mocks.js')).promotionReceipt(),
);

describe('install, cutover, rollback and recover against a scratch home', () => {
  const scratch = useLaunchdScratch();

  it('installs an agent and waits for its exact health', async () => {
    await scratch.installOld();
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  });

  it('leaves one agent able to start after a cutover, and the other one after a rollback', async () => {
    await scratch.installOld();
    await scratch.cutover();
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('active_next');
    expect(fakeLaunchd.running()).toEqual([NEW]);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([NEW]);
    expect(fakeLaunchd.isHealthy(NEW)).toBe(true);

    // A reboot may also have renumbered the disk since the receipt was written.
    scratch.backdateReceiptDigests();
    const rolledBack = await rollbackLaunchdCutover({
      ...ARTIFACT,
      cliPath: scratch.cliPath,
      config: scratch.newConfig,
      nextLabel: NEW,
      legacyLabel: OLD,
      healthTimeoutMs: DEADLINE_MS,
    });
    expect(rolledBack).toMatchObject({ legacyLabel: OLD, stateDiverged: false });
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('rolled_back');
    expect(fakeLaunchd.running()).toEqual([OLD]);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  }, 60_000);

  it('recovers a cutover that died after the new service had started', async () => {
    await scratch.installOld();
    await scratch.cutover();
    // What a cutover killed before its last write leaves: the old service
    // stopped and disabled, the new one running, the receipt one step behind.
    const path = authorityReceiptPath(scratch.newConfig.home);
    writeFileSync(
      path,
      JSON.stringify({ ...readAuthorityReceipt(scratch.newConfig.home), status: 'legacy_stopped' }),
    );
    expect(fakeLaunchd.running()).toEqual([NEW]);

    expect(await scratch.recover()).toMatchObject({
      status: 'cutover_failed',
      acceptedAuthority: 'legacy',
    });
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
  }, 60_000);

  it('recovers onto an old service that was slow to come back, however often recover is run', async () => {
    await scratch.installOld();
    // The new version never becomes healthy, and the old one, restarted by
    // the fail-back, needs longer than the deadline.
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 3 * DEADLINE_MS });
    await expect(scratch.cutover()).rejects.toThrow(/legacy restoration failed/);
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('cutover_ambiguous');
    expect(fakeLaunchd.running()).toEqual([OLD]);

    // Too early: a clear refusal that leaves the old service running.
    await expect(scratch.recover()).rejects.toThrow(/did not remain running and reachable/);
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('cutover_ambiguous');

    await eventually(() => fakeLaunchd.isHealthy(OLD));
    for (let run = 0; run < 2; run += 1) {
      expect(await scratch.recover()).toMatchObject({
        status: 'cutover_failed',
        acceptedAuthority: 'legacy',
      });
      expect(fakeLaunchd.running()).toEqual([OLD]);
      expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
    }

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
  }, 90_000);

  it('recovers after the operator stopped the old service by hand', async () => {
    await scratch.installOld();
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 3 * DEADLINE_MS });
    await expect(scratch.cutover()).rejects.toThrow(/legacy restoration failed/);
    scratch.backdateReceiptDigests();
    fakeLaunchd.bootout(OLD);
    expect(fakeLaunchd.running()).toEqual([]);

    // The old service is started again and is still starting at the deadline.
    await expect(scratch.recover()).rejects.toThrow(/did not remain running and reachable/);
    expect(fakeLaunchd.running()).toEqual([OLD]);

    await eventually(() => fakeLaunchd.isHealthy(OLD));
    expect(await scratch.recover()).toMatchObject({
      status: 'cutover_failed',
      acceptedAuthority: 'legacy',
    });
    expect(fakeLaunchd.running()).toEqual([OLD]);
  }, 90_000);
});
