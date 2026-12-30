import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NEW, OLD, useScratchHome } from '../fixtures/launchd-scratch-home.js';
import {
  authorityReceiptPath,
  readAuthorityReceipt,
} from '../../src/runtime/authority-receipt.js';
import { fakeLaunchd } from '../fixtures/fake-launchd.js';
import { copyDatabaseForContext } from '../../src/migration/copy-database.js';

const DEADLINE_MS = 1_500;
const THIRD = 'test.echo.context.third';
const CANDIDATE = 'test.echo.context.candidate';

describe('what install and cutover refuse before they change anything', () => {
  const scratch = useScratchHome(DEADLINE_MS);

  /** An agent left by an earlier version: its plist is in the folder, it is
   * enabled, and it is not loaded. */
  function leaveThirdAgent(): void {
    writeFileSync(
      scratch.plistPath(THIRD),
      readFileSync(scratch.plistPath(OLD), 'utf8').replaceAll(OLD, THIRD),
    );
  }

  it('refuses a cutover while a third agent can start, names it, and changes nothing', async () => {
    await scratch.installOld();
    leaveThirdAgent();

    await expect(scratch.cutover()).rejects.toThrow(
      new RegExp(
        `launch agent ${THIRD} also uses port ${scratch.newConfig.port}.*` +
          `launchctl bootout gui/\\d+/${THIRD}; launchctl disable gui/\\d+/${THIRD}`,
      ),
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
    expect(existsSync(authorityReceiptPath(scratch.newConfig.home))).toBe(false);
    expect(existsSync(scratch.plistPath(NEW))).toBe(false);

    fakeLaunchd.disabled.add(THIRD);
    await scratch.cutover();
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('active_next');
    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([NEW]);
  }, 60_000);

  it('refuses a cutover while a third agent is disabled but still loaded, and says to boot it out first', async () => {
    await scratch.installOld();
    leaveThirdAgent();
    // Only `launchctl disable` was run: launchd keeps the agent loaded and
    // starts it again, here as soon as the old agent lets go of the port.
    await fakeLaunchd.restore({
      disabled: [THIRD],
      jobs: [
        { label: OLD, running: true },
        { label: THIRD, running: false },
      ],
    });
    fakeLaunchd.onChange = (call) => {
      if (call !== `launchctl bootout ${OLD}`) return;
      fakeLaunchd.onChange = null;
      fakeLaunchd.spawnSync('/bin/launchctl', ['kickstart', `gui/0/${THIRD}`]);
    };

    await expect(scratch.cutover()).rejects.toThrow(
      new RegExp(
        `launch agent ${THIRD} also uses port ${scratch.newConfig.port}.*run both, in this order: ` +
          `launchctl bootout gui/\\d+/${THIRD}; launchctl disable gui/\\d+/${THIRD}`,
      ),
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(existsSync(authorityReceiptPath(scratch.newConfig.home))).toBe(false);
    expect(existsSync(scratch.plistPath(NEW))).toBe(false);

    fakeLaunchd.bootout(THIRD);
    await scratch.cutover();
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('active_next');
    expect(fakeLaunchd.running()).toEqual([NEW]);
  }, 60_000);

  it('is not stopped by what is no plist of this package in the folder: a folder, a dangling link, a binary plist', async () => {
    await scratch.installOld();
    mkdirSync(scratch.plistPath('com.other.folder'));
    symlinkSync('/nonexistent/other.plist', scratch.plistPath('com.other.link'));
    writeFileSync(
      scratch.plistPath('com.other.binary'),
      Buffer.concat([Buffer.from('bplist00'), Buffer.from([0xd1, 0x01, 0x02, 0xff, 0xfe, 0x00])]),
    );

    await scratch.cutover();
    expect(readAuthorityReceipt(scratch.newConfig.home).status).toBe('active_next');
    expect(fakeLaunchd.running()).toEqual([NEW]);
  }, 60_000);

  it('names a plist it cannot read, since that agent may use the port, and changes nothing', async () => {
    await scratch.installOld();
    leaveThirdAgent();
    fakeLaunchd.disabled.add(THIRD);
    chmodSync(scratch.plistPath(THIRD), 0o000);

    await expect(scratch.cutover()).rejects.toThrow(
      `could not read ${scratch.plistPath(THIRD)} to see whether that launch agent uses port ` +
        `${scratch.newConfig.port}: EACCES`,
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(existsSync(authorityReceiptPath(scratch.newConfig.home))).toBe(false);

    chmodSync(scratch.plistPath(THIRD), 0o600);
    await scratch.cutover();
    expect(fakeLaunchd.running()).toEqual([NEW]);
  }, 60_000);

  it('refuses to install a candidate on the port the live agent uses, and leaves nothing behind', async () => {
    await scratch.installOld();

    await expect(scratch.installAs(CANDIDATE)).rejects.toThrow(
      new RegExp(`launch agent ${OLD} also uses port ${scratch.newConfig.port}`),
    );
    expect(existsSync(scratch.plistPath(CANDIDATE))).toBe(false);
    expect(fakeLaunchd.running()).toEqual([OLD]);

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  }, 60_000);

  it('refuses to install over a running agent that was disabled by hand', async () => {
    await scratch.installOld();
    fakeLaunchd.disabled.add(OLD);

    await expect(scratch.installAs(CANDIDATE)).rejects.toThrow(
      new RegExp(`launch agent ${OLD} also uses port`),
    );
    expect(existsSync(scratch.plistPath(CANDIDATE))).toBe(false);
  }, 60_000);

  it('refuses to install the old label again while the new agent can start', async () => {
    await scratch.installOld();
    await scratch.cutover();
    fakeLaunchd.bootout(NEW);

    await expect(scratch.installAs(OLD, true)).rejects.toThrow(
      new RegExp(`launch agent ${NEW} also uses port`),
    );

    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded()).toEqual([NEW]);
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

  it('refuses a cutover from a ledger that is not the one the legacy agent runs on', async () => {
    await scratch.installOld();
    // An older ledger, and a copy of it for the new version: the copy holds
    // nothing the running agent has stored.
    const older = join(scratch.home, 'older.db');
    await copyDatabaseForContext(join(scratch.home, 'seed.db'), older);
    rmSync(scratch.newConfig.dbPath);
    await copyDatabaseForContext(older, scratch.newConfig.dbPath);

    await expect(scratch.cutover({ legacyDbPath: older })).rejects.toThrow(
      `--legacy-db ${older} is not the database ${OLD} runs on: ${scratch.oldConfig.dbPath}`,
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(existsSync(authorityReceiptPath(scratch.newConfig.home))).toBe(false);
  }, 60_000);

  it('says so when the database it is asked to install on has a log that is not its own', async () => {
    await scratch.installOld();
    await scratch.cutover();
    fakeLaunchd.bootout(NEW);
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
    writeFileSync(`${scratch.newConfig.dbPath}-wal`, log);

    await expect(scratch.installNew()).rejects.toThrow(
      /context\.db-wal does not belong to this database file/,
    );
    expect(fakeLaunchd.running()).toEqual([]);

    rmSync(`${scratch.newConfig.dbPath}-wal`);
    await scratch.installNew();
    expect(fakeLaunchd.running()).toEqual([NEW]);
  }, 60_000);
});
