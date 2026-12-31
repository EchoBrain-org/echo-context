import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eventually, OLD, useScratchHome } from '../fixtures/launchd-scratch-home.js';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { uninstallLaunchdAgent } from '../../src/runtime/launchd.js';
import { replacementEnvironment } from '../../src/runtime/upgrade.js';

const DEADLINE_MS = 1_500;
const THIRD = 'test.echo.context.third';
const CANDIDATE = 'test.echo.context.candidate';

describe('install against a scratch home', () => {
  const scratch = useScratchHome(DEADLINE_MS);

  /** An agent left by an earlier version: its plist is in the folder. */
  function leaveThirdAgent(): void {
    writeFileSync(
      scratch.plistPath(THIRD),
      readFileSync(scratch.plistPath(OLD), 'utf8').replaceAll(OLD, THIRD),
    );
  }

  describe('install --replace', () => {
    const replacing = (options: Record<string, string>, switchDatabase = false) =>
      resolveContextRuntimeConfig(
        replacementEnvironment(scratch.plistOf(OLD), options, switchDatabase),
      );

    it('keeps the installed agent\'s port, home, database and capture when given only digests', async () => {
      await scratch.installOld();

      // One launch's identity is not configuration, and is not carried over.
      expect(replacing({})).toEqual(scratch.oldConfig);
      expect(scratch.oldConfig.identity.instanceNonce).toBeNull();
      expect(scratch.plistOf(OLD)).toContain('ECHO_CONTEXT_INSTANCE_NONCE');
    });

    it('changes only what the operator passes', async () => {
      await scratch.installOld();

      const changed = replacing({ ECHO_CONTEXT_PORT: '40123' });

      expect(changed.port).toBe(40123);
      expect(changed.dbPath).toBe(scratch.oldConfig.dbPath);
      expect(changed.home).toBe(scratch.oldConfig.home);
    });

    it.each([
      ['home', { ECHO_CONTEXT_HOME: '/tmp/another-home' }],
      ['database', { ECHO_CONTEXT_DB_PATH: '/tmp/another.db' }],
    ])('refuses another %s unless told to switch databases', async (_what, options) => {
      await scratch.installOld();

      expect(() => replacing(options)).toThrow(
        new RegExp(`${scratch.oldConfig.dbPath}.*--switch-database`),
      );
      expect(replacing(options, true).dbPath).not.toBe(scratch.oldConfig.dbPath);
    });

    it('follows a new home to its database when told to switch', async () => {
      await scratch.installOld();

      expect(replacing({ ECHO_CONTEXT_HOME: '/tmp/another-home' }, true)).toMatchObject({
        home: '/tmp/another-home',
        dbPath: '/tmp/another-home/data/context.db',
        port: scratch.oldConfig.port,
      });
    });
  });

  it('refuses to replace an agent that is not installed, and makes nothing', async () => {
    await expect(scratch.installAs(CANDIDATE, true)).rejects.toThrow(
      new RegExp(`no launch agent ${CANDIDATE} is installed.*--replace`),
    );

    expect(existsSync(scratch.plistPath(CANDIDATE))).toBe(false);
    expect(existsSync(scratch.newConfig.dbPath)).toBe(false);
    expect(fakeLaunchd.running()).toEqual([]);
  });

  it('installs an agent and waits for its exact health', async () => {
    await scratch.installOld();
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  });

  it('starts an installed agent again at login and after a crash', async () => {
    await scratch.installOld();

    await fakeLaunchd.crash(OLD);
    expect(fakeLaunchd.running()).toEqual([OLD]);
    await eventually(() => fakeLaunchd.isHealthy(OLD));

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.running()).toEqual([OLD]);
  });

  it.each(['instance_nonce', 'artifact_digest', 'promotion_receipt_digest', 'database_id'])(
    'refuses to install a healthy service whose %s is not the one in its plist',
    async (field) => {
      fakeLaunchd.behaviour.set(OLD, { reports: { [field]: 'f'.repeat(64) } });

      await expect(scratch.installOld()).rejects.toThrow(/exact_identity=false/);

      expect(fakeLaunchd.loaded()).toEqual([]);
    },
  );

  it('puts the old plist back and restarts it when a replacement never becomes healthy', async () => {
    await scratch.installOld();
    const plistBefore = scratch.plistOf(OLD);
    fakeLaunchd.behaviour.set(OLD, { neverHealthyOnStart: 2 });

    await expect(scratch.reinstallOld()).rejects.toThrow(/did not start as the expected artifact/);

    expect(scratch.plistOf(OLD)).toBe(plistBefore);
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    await eventually(() => fakeLaunchd.isHealthy(OLD));
  }, 60_000);

  it('is not stopped by what is no plist of this package in the folder: a folder, a dangling link, a binary plist', async () => {
    mkdirSync(scratch.plistPath('com.other.folder'), { recursive: true });
    symlinkSync('/nonexistent/other.plist', scratch.plistPath('com.other.link'));
    writeFileSync(
      scratch.plistPath('com.other.binary'),
      Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0x01, 0x02, 0xff, 0xfe, 0x00])]),
    );

    await scratch.installOld();
    expect(fakeLaunchd.running()).toEqual([OLD]);
  }, 60_000);

  it('names a plist it cannot read, since that agent may use the port, and changes nothing', async () => {
    await scratch.installOld();
    const plistBefore = scratch.plistOf(OLD);
    leaveThirdAgent();
    fakeLaunchd.disabled.add(THIRD);
    chmodSync(scratch.plistPath(THIRD), 0o000);

    await expect(scratch.reinstallOld()).rejects.toThrow(
      `could not read ${scratch.plistPath(THIRD)} to see whether that launch agent uses port ` +
        `${scratch.oldConfig.port}: EACCES`,
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(scratch.plistOf(OLD)).toBe(plistBefore);

    chmodSync(scratch.plistPath(THIRD), 0o600);
    await scratch.reinstallOld();
    expect(fakeLaunchd.running()).toEqual([OLD]);
  }, 60_000);

  it('refuses to install a candidate on the port the live agent uses, and leaves nothing behind', async () => {
    await scratch.installOld();

    await expect(scratch.installAs(CANDIDATE)).rejects.toThrow(
      new RegExp(`launch agent ${OLD} also uses port ${scratch.newConfig.port}`),
    );
    expect(existsSync(scratch.plistPath(CANDIDATE))).toBe(false);
    expect(existsSync(scratch.newConfig.dbPath)).toBe(false);
    expect(fakeLaunchd.running()).toEqual([OLD]);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  }, 60_000);

  it('refuses to install beside a running agent that was disabled by hand', async () => {
    await scratch.installOld();
    fakeLaunchd.disabled.add(OLD);

    await expect(scratch.installAs(CANDIDATE)).rejects.toThrow(
      new RegExp(`launch agent ${OLD} also uses port`),
    );
    expect(existsSync(scratch.plistPath(CANDIDATE))).toBe(false);
  }, 60_000);

  it('disables a new label whose failed install cannot be proven stopped', async () => {
    // A daemon started from a shell holds the port, so the agent never
    // becomes healthy and the port never becomes free.
    await fakeLaunchd.runByHand(scratch.newConfig.port);

    await expect(scratch.installAs(CANDIDATE)).rejects.toThrow(/install rollback failed/);
    expect(fakeLaunchd.disabled.has(CANDIDATE)).toBe(true);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([]);
  }, 60_000);

  it('uninstalls a stopped agent while another agent serves its port, and leaves that one running', async () => {
    await scratch.installOld();
    leaveThirdAgent();
    fakeLaunchd.disabled.add(THIRD);

    expect(uninstallLaunchdAgent(THIRD)).toBe(scratch.plistPath(THIRD));

    expect(existsSync(scratch.plistPath(THIRD))).toBe(false);
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  });

  it('says so when the database it is asked to install on has a log that is not its own', async () => {
    // A log whose only commit counts pages the file does not have.
    const pageSize = 4_096;
    const log = Buffer.alloc(32 + 24 + pageSize);
    log.writeUInt32BE(0x377f0682, 0);
    log.writeUInt32BE(pageSize, 8);
    log.writeUInt32BE(1_000_000, 32);
    log.writeUInt32BE(1_000_000, 36);
    // SQLite's checksum over the header, the frame's first words and its page.
    const sum = [0, 0];
    for (const [from, to] of [[0, 24], [32, 40], [56, log.length]] as const) {
      for (let at = from; at < to; at += 8) {
        sum[0] = (sum[0]! + log.readUInt32LE(at) + sum[1]!) >>> 0;
        sum[1] = (sum[1]! + log.readUInt32LE(at + 4) + sum[0]) >>> 0;
      }
    }
    log.writeUInt32BE(sum[0]!, 48);
    log.writeUInt32BE(sum[1]!, 52);
    writeFileSync(`${scratch.oldConfig.dbPath}-wal`, log);

    await expect(scratch.installOld()).rejects.toThrow(
      /context\.db-wal does not belong to this database file/,
    );
    expect(fakeLaunchd.running()).toEqual([]);

    rmSync(`${scratch.oldConfig.dbPath}-wal`);
    await scratch.installOld();
    expect(fakeLaunchd.running()).toEqual([OLD]);
  }, 60_000);
});
