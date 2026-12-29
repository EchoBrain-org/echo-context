import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authorityReceiptPath,
  readAuthorityReceipt,
} from '../../src/runtime/authority-receipt.js';
import { installLaunchdAgent } from '../../src/runtime/launchd.js';
import { databaseFiles } from '../fixtures/database-files.js';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';
import {
  ARTIFACT,
  DEADLINE_MS,
  eventually,
  NEW,
  OLD,
  useLaunchdScratch,
} from '../fixtures/launchd-scratch.js';
import { SHELL_SECRETS } from '../fixtures/secret-shell.js';

vi.mock('node:child_process', async (original) =>
  (await import('../fixtures/launchd-mocks.js')).childProcess(original),
);
vi.mock('node:os', async (original) =>
  (await import('../fixtures/launchd-mocks.js')).os(original),
);
vi.mock('../../src/runtime/promotion-receipt.js', async () =>
  (await import('../fixtures/launchd-mocks.js')).promotionReceipt(),
);

// AGENTS.md: "preserve the old database and LaunchAgent, and fail back
// automatically before claiming health."
describe('a service that fails, and what the commands leave behind', () => {
  const scratch = useLaunchdScratch();
  afterEach(() => vi.unstubAllEnvs());

  it('starts an installed agent again at login and after a crash', async () => {
    await scratch.installOld();

    await fakeLaunchd.crash(OLD);
    expect(fakeLaunchd.running()).toEqual([OLD]);
    await eventually(() => fakeLaunchd.isHealthy(OLD));

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.running()).toEqual([OLD]);
  });

  it('starts the new service only once the old one has let go of the port', async () => {
    await scratch.installOld();
    fakeLaunchd.behaviour.set(OLD, { releasesPortAfterMs: 1_000 });

    // Long enough for the old service to be seen stopped on a loaded machine.
    await scratch.cutover(20_000);

    expect(fakeLaunchd.running()).toEqual([NEW]);
    expect(fakeLaunchd.isHealthy(NEW)).toBe(true);
  }, 60_000);

  it('does not write to the old database during a cutover', async () => {
    await scratch.crashOldDatabase();
    await scratch.installOld();
    const before = databaseFiles(scratch.oldConfig.dbPath);
    expect(Object.keys(before)).toEqual(['context.db', 'context.db-wal']);
    const plistBefore = scratch.plistOf(OLD);

    await scratch.cutover();

    expect(fakeLaunchd.running()).toEqual([NEW]);
    expect(databaseFiles(scratch.oldConfig.dbPath)).toEqual(before);
    expect(scratch.plistOf(OLD)).toBe(plistBefore);
  });

  it('stops a new service that never becomes healthy, restores the old one and leaves its database alone', async () => {
    await scratch.crashOldDatabase();
    await scratch.installOld();
    const before = databaseFiles(scratch.oldConfig.dbPath);
    const plistBefore = scratch.plistOf(OLD);
    fakeLaunchd.behaviour.set(NEW, { neverHealthy: true });
    for (const [name, value] of Object.entries(SHELL_SECRETS)) vi.stubEnv(name, value);

    await expect(scratch.cutover()).rejects.toThrow(/did not become exact-artifact healthy/);

    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('cutover_failed');
    expect(databaseFiles(scratch.oldConfig.dbPath)).toEqual(before);
    expect(scratch.plistOf(OLD)).toBe(plistBefore);
    // The receipt is evidence: it records the failure, not the shell.
    expect(readFileSync(authorityReceiptPath(scratch.newConfig.home), 'utf8')).toContain('lastError');
    expect(scratch.writtenText()).not.toContain('shell-secret-');

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
  }, 60_000);

  it.each(['instance_nonce', 'artifact_digest', 'promotion_receipt_digest', 'database_digest'])(
    'refuses to install a healthy service whose %s is not the one in its plist',
    async (field) => {
      fakeLaunchd.behaviour.set(OLD, { reports: { [field]: 'f'.repeat(64) } });

      await expect(scratch.installOld()).rejects.toThrow(/exact_identity=false/);

      expect(fakeLaunchd.loaded()).toEqual([]);
    },
  );

  it('refuses a healthy new service that is not the one the cutover installed, and restores the old one', async () => {
    await scratch.installOld();
    fakeLaunchd.behaviour.set(NEW, { reports: { instance_nonce: 'someone-else' } });

    await expect(scratch.cutover()).rejects.toThrow(/exact_identity=false/);

    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('cutover_failed');
  }, 60_000);

  it('stops a new service that was healthy when a later step of the cutover failed', async () => {
    await scratch.installOld();
    // The old agent cannot be disabled, which the cutover does last.
    fakeLaunchd.behaviour.set(OLD, { failingVerbs: ['disable'] });

    await expect(scratch.cutover()).rejects.toThrow(/disable failed/);

    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('cutover_failed');
  }, 60_000);

  it('puts the old plist back and restarts it when a replacement never becomes healthy', async () => {
    await scratch.installOld();
    const plistBefore = scratch.plistOf(OLD);
    fakeLaunchd.behaviour.set(OLD, { neverHealthyOnStart: 2 });

    await expect(
      installLaunchdAgent({
        ...ARTIFACT,
        cliPath: scratch.cliPath,
        config: scratch.oldConfig,
        label: OLD,
        replace: true,
        healthTimeoutMs: DEADLINE_MS,
      }),
    ).rejects.toThrow(/did not become exact-artifact healthy/);

    expect(scratch.plistOf(OLD)).toBe(plistBefore);
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    await eventually(() => fakeLaunchd.isHealthy(OLD));
  }, 60_000);

  it('finishes a rollback that died after its first write as rolled back', async () => {
    await scratch.installOld();
    await scratch.cutover();
    const path = authorityReceiptPath(scratch.newConfig.home);
    writeFileSync(
      path,
      JSON.stringify({ ...readAuthorityReceipt(scratch.newConfig.home), status: 'rollback_ambiguous' }),
    );

    expect(await scratch.recover()).toMatchObject({ status: 'rolled_back', acceptedAuthority: 'legacy' });
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('rolled_back');
    expect(fakeLaunchd.running()).toEqual([OLD]);

    expect(await scratch.recover()).toMatchObject({ status: 'rolled_back', acceptedAuthority: 'legacy' });
  }, 60_000);

});
