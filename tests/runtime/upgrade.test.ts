import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { eventually, NEW, OLD, useScratchHome } from '../fixtures/launchd-scratch-home.js';
import { fakeLaunchd, type LaunchdState } from '../fixtures/fake-launchd.js';
import { SHELL_SECRETS } from '../fixtures/secret-shell.js';
import { damage, leaveUnmergedLog } from '../fixtures/database-files.js';
import { acquireDatabaseAuthority } from '../../src/runtime/database-authority.js';
import {
  assertNoUnfinishedUpgrade,
  readUpgradeRecord,
  upgradeRecordPath,
} from '../../src/runtime/upgrade.js';
import { readDatabaseState } from '../../src/storage/backup.js';
import { latestSchemaVersion } from '../../src/storage/sqlite.js';

// The room the volume reports, when a test sets it.
const volume = vi.hoisted(() => ({ freeBytes: undefined as number | undefined }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    statfsSync: (path: string) =>
      volume.freeBytes === undefined
        ? fs.statfsSync(path)
        : { ...fs.statfsSync(path), bavail: volume.freeBytes, bsize: 1 },
  };
});

// Called each time a database's files have been copied aside, and each time
// the backup is about to be written over the database.
const overwrite = vi.hoisted(() => ({
  copied: null as (() => void) | null,
  about: null as (() => void) | null,
}));
vi.mock('../../src/storage/backup.js', async (importOriginal) => {
  const backup = await importOriginal<typeof import('../../src/storage/backup.js')>();
  return {
    ...backup,
    copyDatabaseFiles: (...args: Parameters<typeof backup.copyDatabaseFiles>) => {
      backup.copyDatabaseFiles(...args);
      overwrite.copied?.();
    },
    restoreDatabase: (...args: Parameters<typeof backup.restoreDatabase>) => {
      overwrite.about?.();
      return backup.restoreDatabase(...args);
    },
  };
});

// Called with the path of every database opened through SQLite.
const sqlite = vi.hoisted(() => ({ opened: null as ((path: string) => void) | null }));
vi.mock('better-sqlite3', async (importOriginal) => {
  const real = (await importOriginal<{ default: typeof import('better-sqlite3') }>()).default;
  return {
    default: new Proxy(real, {
      construct(target, args: ConstructorParameters<typeof real>) {
        sqlite.opened?.(String(args[0]));
        return new target(...args);
      },
    }),
  };
});

const DEADLINE_MS = 2_500;
const OLD_SCHEMA = 7;

describe('upgrade and restore against a scratch home', () => {
  const scratch = useScratchHome(DEADLINE_MS);

  // The commands poll every half or quarter second; here ten times faster.
  beforeEach(() => {
    const wait = globalThis.setTimeout;
    vi.stubGlobal(
      'setTimeout',
      (run: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        wait(run, ms !== undefined && ms >= 250 ? ms / 10 : ms, ...args),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    volume.freeBytes = undefined;
    overwrite.about = null;
    overwrite.copied = null;
    sqlite.opened = null;
  });

  /** From here on the clock, for the commands and the daemons alike, runs
   * this many times faster than the time that passes. */
  function clockRuns(times: number): void {
    const real = Date.now.bind(Date);
    const from = real();
    vi.spyOn(Date, 'now').mockImplementation(() => from + (real() - from) * times);
  }
  /** Long enough, on that clock, for a daemon to be watched for thirty seconds. */
  const WATCHED_DEADLINE_MS = 120_000;

  const db = (): string => scratch.oldConfig.dbPath;
  const backup = (): string => join(scratch.oldConfig.home, 'backup', 'context.db');
  /** The folders beside the backup that hold a copy of the database's files. */
  const copiesPutAside = (): string[] =>
    readdirSync(join(scratch.oldConfig.home, 'backup'))
      .filter((name) => /^context\.before-restore\.\d{8}T\d{6}Z\.[a-f0-9]{8}$/.test(name))
      .map((name) => join(scratch.oldConfig.home, 'backup', name));
  /** The copies the record names, oldest first. */
  const recorded = (label = OLD): string[] =>
    (readUpgradeRecord(label)?.putAside ?? []).map((copy) => copy.path);
  /** The database file of a copy. */
  const copied = (folder: string): string => join(folder, basename(db()));
  const DATABASE_FILES = ['', '-wal', '-shm'];
  /** The bytes of a database's files, by suffix; null for one that is not there. */
  const bytesOf = (path: string): Array<string | null> =>
    DATABASE_FILES.map((suffix) => (existsSync(`${path}${suffix}`) ? sha(`${path}${suffix}`) : null));

  /** The bytes of the files that hold a database's rows: its file and its
   * log. A log that is empty holds none, like one that is not there. */
  const rowsOf = (path: string): Array<string | null> =>
    ['', '-wal'].map((suffix) =>
      existsSync(`${path}${suffix}`) && statSync(`${path}${suffix}`).size > 0
        ? sha(`${path}${suffix}`)
        : null,
    );

  interface Overwrite {
    /** The newest copy the record named when the database was about to be written over. */
    copy: string | undefined;
    /** Whether that copy held, byte for byte, the rows about to be written over. */
    identical: boolean;
    step: string | undefined;
    /** What was done to the database since the watch began or the write
     * before this one: `open` for each time SQLite opened it, `copy` for the
     * copy of its files. */
    touched: string;
  }
  /** Note every write of the backup over the database from here on, and what
   * touched the database before it. */
  function watchOverwrites(label = OLD): Overwrite[] {
    const seen: Overwrite[] = [];
    const touches: string[] = [];
    const real = (path: string): string => (existsSync(path) ? realpathSync(path) : path);
    const live = real(db());
    sqlite.opened = (path) => {
      if (real(path) === live) touches.push('open');
    };
    overwrite.copied = () => touches.push('copy');
    overwrite.about = () => {
      const copy = recorded(label).at(-1);
      seen.push({
        copy,
        identical:
          copy !== undefined &&
          JSON.stringify(rowsOf(copied(copy))) === JSON.stringify(rowsOf(db())),
        step: readUpgradeRecord(label)?.step,
        touched: touches.splice(0).join(' '),
      });
    };
    return seen;
  }
  const agentsDir = (): string => join(scratch.home, 'Library', 'LaunchAgents');
  const state = (path = db()) => readDatabaseState(path, { check: true });
  const sha = (path: string): string =>
    createHash('sha256').update(readFileSync(path)).digest('hex');

  /** The old version installed and serving a database from before the id,
   * as 0.1.0-beta.11 leaves one. */
  async function oldVersionInstalled(): Promise<{ plist: string; events: number }> {
    await scratch.installOld();
    const old = new Database(db());
    old.exec('DROP TABLE context_database');
    old.pragma(`user_version = ${OLD_SCHEMA}`);
    old.close();
    return { plist: scratch.plistOf(OLD), events: state().events };
  }

  /** What only the new version would have stored after the upgrade. */
  function storeOneMoreEvent(): void {
    const live = new Database(db());
    live
      .prepare('INSERT INTO events (id, source, timestamp, content, metadata) VALUES (?, ?, ?, ?, ?)')
      .run('after-upgrade', 'fs:/tmp/session.jsonl', '2026-07-21T12:00:00.000Z', 'later', '{}');
    live.close();
  }

  /** One more event, stored while a command runs. */
  function storeOneMoreEventLater(): void {
    const live = new Database(db());
    live
      .prepare('INSERT INTO events (id, source, timestamp, content, metadata) VALUES (?, ?, ?, ?, ?)')
      .run('during-the-command', 'fs:/tmp/session.jsonl', '2026-09-21T12:00:00.000Z', 'during', '{}');
    live.close();
  }

  /** A turn the returned old version stored whose session file is gone: it
   * is in the database and nowhere else. */
  function storeATurnNothingElseHolds(): void {
    const live = new Database(db());
    live
      .prepare('INSERT INTO events (id, source, timestamp, content, metadata) VALUES (?, ?, ?, ?, ?)')
      .run('only-here', 'fs:/tmp/gone.jsonl', '2026-08-21T12:00:00.000Z', 'only here', '{}');
    live.close();
  }
  function turnsNothingElseHolds(path = db()): number {
    const live = new Database(path, { readonly: true });
    try {
      return (
        live.prepare("SELECT count(*) AS n FROM events WHERE id = 'only-here'").get() as { n: number }
      ).n;
    } finally {
      live.close();
    }
  }

  /** The new version running on the backup's rows and one turn stored
   * since, and a copy that holds what the first upgrade's version stored. */
  async function copyToBringBack(): Promise<{ copy: string; events: number }> {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    storeOneMoreEvent();
    await scratch.restore();
    await scratch.upgrade();
    storeATurnNothingElseHolds();
    return { copy: recorded()[0]!, events: before.events };
  }
  const holdsAfterUpgrade = (path = db()): boolean => {
    const held = new Database(path, { readonly: true });
    try {
      return held.prepare("SELECT 1 FROM events WHERE id = 'after-upgrade'").get() !== undefined;
    } finally {
      held.close();
    }
  };

  async function expectOneHealthyAgent(label: string, where = ''): Promise<void> {
    expect(fakeLaunchd.running(), where).toEqual([label]);
    expect(fakeLaunchd.isHealthy(label), where).toBe(true);
    await fakeLaunchd.rebootAndLogin();
    expect(fakeLaunchd.loaded(), `${where}, after a login`).toEqual([label]);
  }

  it('upgrades in place behind a verified backup, and one agent starts at the next login', async () => {
    const before = await oldVersionInstalled();
    const inode = statSync(db()).ino;

    const upgraded = await scratch.upgrade();

    expect(upgraded).toMatchObject({ outcome: 'upgraded', label: OLD, backupPath: backup() });
    expect(upgraded.did.join('\n')).toMatch(/backed up the database.*quick_check ok/);
    expect(state()).toMatchObject({ schemaVersion: latestSchemaVersion(), events: before.events });
    expect(state().id).toMatch(/^[a-f0-9]{32}$/);
    expect(statSync(db()).ino).toBe(inode);
    expect(state(backup())).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events, id: null });
    // The old version would refuse a restored database that named the
    // upgrading process, still alive, as its writer.
    const copy = new Database(backup(), { readonly: true });
    expect(copy.prepare('SELECT count(*) AS writers FROM context_authority').get()).toEqual({ writers: 0 });
    copy.close();
    expect(readUpgradeRecord(OLD)).toMatchObject({ step: 'done', previous: { plist: before.plist } });
    expect(scratch.plistOf(OLD)).toContain('e'.repeat(64));
    expect(scratch.plistOf(OLD)).toContain(`<string>${state().id}</string>`);
    await expectOneHealthyAgent(OLD);
  });

  it('takes the backup before it writes the database', async () => {
    await oldVersionInstalled();
    const seen: Array<{ step: string; schema: number; backedUp: boolean }> = [];
    fakeLaunchd.onChange = (call) => {
      if (call !== `before write ${OLD}.upgrade.json`) return;
      seen.push({
        step: readUpgradeRecord(OLD)?.step ?? 'none',
        schema: readDatabaseState(db(), { check: false }).schemaVersion,
        backedUp: existsSync(backup()),
      });
    };

    await scratch.upgrade();

    // Up to the moment the backup is recorded, the database is as it was.
    expect(seen.slice(0, 3)).toEqual([
      { step: 'none', schema: OLD_SCHEMA, backedUp: false },
      { step: 'recorded', schema: OLD_SCHEMA, backedUp: false },
      { step: 'stopped', schema: OLD_SCHEMA, backedUp: true },
    ]);
    expect(seen[3]).toEqual({ step: 'backed_up', schema: latestSchemaVersion(), backedUp: true });
  });

  it('refuses, with the service still running, when the backup cannot be written', async () => {
    await oldVersionInstalled();
    const blocked = join(scratch.home, 'not-a-folder');
    writeFileSync(blocked, '');
    const calls: string[] = [];
    fakeLaunchd.onChange = (call) => calls.push(call);

    await expect(scratch.upgrade({ backupDir: blocked })).rejects.toThrow(
      /the backup folder .* cannot be written/,
    );

    expect(calls).toEqual([]);
    expect(existsSync(upgradeRecordPath(OLD))).toBe(false);
    expect(fakeLaunchd.running()).toEqual([OLD]);
  });

  it("refuses, with the service still running, a backup folder that is the database's own", async () => {
    await oldVersionInstalled();
    const before = readFileSync(db());
    const calls: string[] = [];
    fakeLaunchd.onChange = (call) => calls.push(call);

    await expect(scratch.upgrade({ backupDir: dirname(db()) })).rejects.toThrow(
      /is the database's own folder/,
    );

    expect(calls).toEqual([]);
    expect(existsSync(upgradeRecordPath(OLD))).toBe(false);
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(readFileSync(db()).equals(before)).toBe(true);
  });

  it('refuses, with the service still running, without room for the backup and for the way back', async () => {
    await oldVersionInstalled();
    // Room for the backup, and not for the copy and the write a return makes.
    volume.freeBytes = Math.floor(statSync(db()).size * 2.5);

    await expect(scratch.upgrade()).rejects.toThrow(/bytes free and the upgrade and a return from it need/);

    expect(existsSync(upgradeRecordPath(OLD))).toBe(false);
    expect(fakeLaunchd.running()).toEqual([OLD]);

    // Three times the database's file, log and log index.
    volume.freeBytes =
      3 * DATABASE_FILES.reduce((bytes, suffix) => bytes + (existsSync(`${db()}${suffix}`) ? statSync(`${db()}${suffix}`).size : 0), 0);
    expect(await scratch.upgrade()).toMatchObject({ outcome: 'upgraded' });
  });

  it('refuses while a third agent on the port can start, and names the two commands', async () => {
    await oldVersionInstalled();
    const third = 'test.echo.context.third';
    writeFileSync(scratch.plistPath(third), scratch.plistOf(OLD).replaceAll(OLD, third));

    await expect(scratch.upgrade()).rejects.toThrow(
      new RegExp(`launchctl bootout gui/\\d+/${third}; launchctl disable gui/\\d+/${third}`),
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);

    fakeLaunchd.disabled.add(third);
    expect(await scratch.upgrade()).toMatchObject({ outcome: 'upgraded' });
    await expectOneHealthyAgent(OLD);
  });

  it('refuses while a third agent is disabled but still loaded, and says to boot it out first', async () => {
    await oldVersionInstalled();
    const third = 'test.echo.context.third';
    writeFileSync(scratch.plistPath(third), scratch.plistOf(OLD).replaceAll(OLD, third));
    // Only `launchctl disable` was run: launchd keeps the agent loaded and
    // starts it again as soon as the port is free.
    await fakeLaunchd.restore({
      disabled: [third],
      jobs: [
        { label: OLD, running: true },
        { label: third, running: false },
      ],
    });

    await expect(scratch.upgrade()).rejects.toThrow(
      new RegExp(
        `launch agent ${third} also uses port ${scratch.oldConfig.port}.*run both, in this order: ` +
          `launchctl bootout gui/\\d+/${third}; launchctl disable gui/\\d+/${third}`,
      ),
    );
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(existsSync(upgradeRecordPath(OLD))).toBe(false);

    fakeLaunchd.bootout(third);
    expect(await scratch.upgrade()).toMatchObject({ outcome: 'upgraded' });
    expect(fakeLaunchd.running()).toEqual([OLD]);
  });

  it('starts the new version only once the old one has let go of the port', async () => {
    await oldVersionInstalled();
    fakeLaunchd.behaviour.set(OLD, { releasesPortAfterMs: 1_000 });

    // Long enough for the old service to be seen stopped on a loaded machine.
    expect(await scratch.upgrade({ deadlineMs: 20_000 })).toMatchObject({ outcome: 'upgraded' });

    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
  }, 60_000);

  it('writes no credential of the installing shell into the plist or the record of a failed upgrade', async () => {
    await oldVersionInstalled();
    fakeLaunchd.behaviour.set(OLD, { neverHealthyOnStart: 2 });
    for (const [name, value] of Object.entries(SHELL_SECRETS)) vi.stubEnv(name, value);
    try {
      expect(await scratch.upgrade()).toMatchObject({ outcome: 'restored' });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(readUpgradeRecord(OLD)?.error).toMatch(/did not start as the expected artifact/);
    for (const value of Object.values(SHELL_SECRETS)) {
      expect(scratch.writtenText()).not.toContain(value);
    }
  });

  it('does not migrate when the backup cannot be taken, and puts the old version back', async () => {
    const before = await oldVersionInstalled();
    // The folder can be written, so the upgrade starts; the copy itself fails.
    mkdirSync(`${backup()}.partial`, { recursive: true });

    const result = await scratch.upgrade();

    expect(result).toMatchObject({ outcome: 'restored' });
    expect(result.did.join('\n')).toMatch(/left the database alone: it was never written/);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    await expectOneHealthyAgent(OLD);
  });

  it('puts the old version back on the backup when the migration fails', async () => {
    const before = await oldVersionInstalled();
    const inode = statSync(db()).ino;
    const conflicting = new Database(db());
    conflicting.exec('CREATE TABLE context_database (x)');
    conflicting.close();

    const result = await scratch.upgrade();

    expect(result).toMatchObject({ outcome: 'restored', label: OLD });
    expect(result.error).toMatch(/context_database already exists/);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    expect(statSync(db()).ino).toBe(inode);
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    expect(readUpgradeRecord(OLD)?.step).toBe('restored');
    await expectOneHealthyAgent(OLD);
  });

  it('says what it did and why the upgrade failed when it cannot put the old version back', async () => {
    await oldVersionInstalled();
    const conflicting = new Database(db());
    conflicting.exec('CREATE TABLE context_database (x)');
    conflicting.close();
    // The previous release is there when the upgrade begins and gone when it fails.
    fakeLaunchd.onChange = (call) => {
      if (call.startsWith('launchctl bootout')) rmSync(scratch.installedRelease, { force: true });
    };

    const failed = scratch.upgrade();

    await expect(failed).rejects.toThrow(
      /cannot be returned to: .*what was done: .*stopped .*backed up .*the upgrade failed: .*context_database already exists/,
    );
    await expect(failed).rejects.not.toThrow(/changed nothing/);
  });

  it('says that the database an agent was switched to after the upgrade is left as it is', async () => {
    await oldVersionInstalled();
    await scratch.upgrade();
    // install --replace --switch-database: the agent on another home and database.
    await scratch.installAs(OLD, true);
    const second = sha(scratch.newConfig.dbPath);

    const restored = await scratch.restore();

    expect(restored).toMatchObject({ outcome: 'restored', databasePath: db() });
    expect(restored.did.join('\n')).toContain(
      `left ${scratch.newConfig.dbPath} as it is: ${OLD} was switched to it after the upgrade`,
    );
    expect(sha(scratch.newConfig.dbPath)).toBe(second);
  });

  it('puts the old version back when the new one is not healthy by the deadline', async () => {
    const before = await oldVersionInstalled();
    // The label's second start is the new version's first.
    fakeLaunchd.behaviour.set(OLD, { neverHealthyOnStart: 2 });

    const result = await scratch.upgrade();

    expect(result).toMatchObject({ outcome: 'restored' });
    expect(result.error).toMatch(/did not start as the expected artifact/);
    expect(result.did.join('\n')).toMatch(/restored the database.*put back/s);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    await expectOneHealthyAgent(OLD);
  });

  it('accepts a new version that has served for thirty seconds, still catching up, with no component unhealthy', async () => {
    await oldVersionInstalled();
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 6_000_000, untilHealthy: 'catching_up' });
    clockRuns(40);
    const started = Date.now();

    const upgraded = await scratch.upgrade({ deadlineMs: WATCHED_DEADLINE_MS });

    expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
    expect(upgraded).toMatchObject({ outcome: 'upgraded', label: OLD });
    expect(upgraded.did.at(-1)).toMatch(/still catching up/);
    expect(readUpgradeRecord(OLD)?.step).toBe('done');
    expect(fakeLaunchd.running()).toEqual([OLD]);
    expect(fakeLaunchd.isHealthy(OLD)).toBe(false);
  });

  it('does not accept a new version catching up before it has served for thirty seconds: a provider begun later that cannot store is seen, and the upgrade undone', async () => {
    const before = await oldVersionInstalled();
    // The label's second start is the new version's first. Its second
    // provider begins, and fails, eight seconds in.
    fakeLaunchd.behaviour.set(OLD, {
      neverHealthyOnStart: 2,
      untilHealthy: 'catching_up',
      captureFailsOnStart: 2,
      captureFailsAfterMs: 8_000,
    });
    clockRuns(40);

    const result = await scratch.upgrade({ deadlineMs: WATCHED_DEADLINE_MS });

    expect(result).toMatchObject({ outcome: 'restored', label: OLD });
    expect(result.error).toMatch(/did not start as the expected artifact.*status=catching_up, unhealthy=claude_code/);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    expect(scratch.plistOf(OLD)).toBe(before.plist);
  }, 60_000);

  it('counts the thirty seconds for one process: a daemon that keeps being started again, catching up each time, has not started', async () => {
    const before = await oldVersionInstalled();
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 6_000_000, untilHealthy: 'catching_up' });
    clockRuns(40);
    // The new version dies every twenty seconds and is running again at
    // once, until the upgrade gives up and stops it.
    let bootouts = 0;
    fakeLaunchd.onChange = (call) => {
      if (call.startsWith('launchctl bootout')) bootouts += 1;
    };
    const dying = setInterval(() => {
      if (bootouts === 1) fakeLaunchd.restartAtOnce(OLD);
    }, 500);

    try {
      const result = await scratch.upgrade({ deadlineMs: WATCHED_DEADLINE_MS });

      expect(result).toMatchObject({ outcome: 'restored', label: OLD });
      expect(result.error).toMatch(/did not start as the expected artifact.*status=catching_up, unhealthy=none.*catching up for \d+ s of 30/);
    } finally {
      clearInterval(dying);
    }
    expect(scratch.plistOf(OLD)).toBe(before.plist);
  }, 60_000);

  it('accepts the previous version catching up on a return', async () => {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 6_000_000, untilHealthy: 'catching_up' });
    clockRuns(40);

    const restored = await scratch.restore(OLD, WATCHED_DEADLINE_MS);

    expect(restored).toMatchObject({ outcome: 'restored', label: OLD });
    expect(restored.did.at(-1)).toMatch(/still catching up/);
    expect(readUpgradeRecord(OLD)?.step).toBe('restored');
    expect(scratch.plistOf(OLD)).toBe(before.plist);
  });

  it('undoes an upgrade whose new version reports itself unhealthy', async () => {
    const before = await oldVersionInstalled();
    fakeLaunchd.behaviour.set(OLD, { neverHealthyOnStart: 2, untilHealthy: 'unhealthy' });

    const result = await scratch.upgrade();

    expect(result).toMatchObject({ outcome: 'restored' });
    expect(result.error).toMatch(/did not start as the expected artifact.*status=unhealthy/);
    expect(scratch.plistOf(OLD)).toBe(before.plist);
  });

  it('undoes an upgrade whose new version is catching up while its capture reports unhealthy', async () => {
    const before = await oldVersionInstalled();
    // The label's second start is the new version's first.
    fakeLaunchd.behaviour.set(OLD, {
      neverHealthyOnStart: 2,
      untilHealthy: 'catching_up',
      captureFailsOnStart: 2,
    });
    // Watched long enough that catching up alone would have been accepted.
    clockRuns(40);

    const result = await scratch.upgrade({ deadlineMs: WATCHED_DEADLINE_MS });

    expect(result).toMatchObject({ outcome: 'restored', label: OLD });
    expect(result.error).toMatch(/did not start as the expected artifact.*status=catching_up, unhealthy=claude_code/);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    await expectOneHealthyAgent(OLD);
  });

  it('undoes a healthy upgrade: the old version on the database as it was backed up', async () => {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    storeOneMoreEvent();
    expect(state().events).toBe(before.events + 1);

    const restored = await scratch.restore();

    expect(restored).toMatchObject({ outcome: 'restored', label: OLD });
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events, id: null });
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    expect((await scratch.restore()).did[0]).toMatch(/^nothing/);
    await expectOneHealthyAgent(OLD);
  });

  it('copies the database\'s files as they are before a restore replaces them, and says what only they hold', async () => {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    storeOneMoreEvent();
    // What a killed daemon leaves: a turn that is only in the log.
    leaveUnmergedLog(db(), 'only-in-the-log');
    const [file, log] = bytesOf(db());
    expect(log).not.toBeNull();
    const overwrites = watchOverwrites();

    const restored = await scratch.restore();

    const [copy] = copiesPutAside();
    expect(copiesPutAside()).toHaveLength(1);
    // The copy is the first thing that touches the stopped database: nothing
    // opened it before, and nothing between the copy and the write.
    expect(overwrites).toMatchObject([{ copy, identical: true, touched: 'copy' }]);
    expect(bytesOf(copied(copy!)).slice(0, 2)).toEqual([file, log]);
    expect(recorded()).toEqual([copy]);
    expect(restored.putAside).toMatchObject([{ path: copy, of: db(), notInReplacement: 2 }]);
    expect(Date.parse(restored.putAside![0]!.at)).toBeLessThanOrEqual(Date.now());
    expect(restored.putAside![0]!.bringBack).toContain(`restore --from-copy '${copy}'`);
    expect(restored.putAside![0]!.lookInside).toContain(copied(copy!));
    expect(restored.did.join('\n')).toMatch(/it holds 2 events that the backup does not/);
    expect(state(copied(copy!))).toMatchObject({
      schemaVersion: latestSchemaVersion(),
      events: before.events + 2,
    });
    const held = new Database(copied(copy!), { readonly: true });
    expect(
      held.prepare("SELECT id FROM events WHERE id IN ('after-upgrade', 'only-in-the-log') ORDER BY id").all(),
    ).toEqual([{ id: 'after-upgrade' }, { id: 'only-in-the-log' }]);
    held.close();
    // What the first run reported is still there to be read.
    expect((await scratch.restore()).putAside).toEqual(restored.putAside);
  });

  it('copies a database whose path is a symlink with the log that is beside the file itself', async () => {
    // The plist names a link; the database, and so its log, is elsewhere.
    const real = join(scratch.home, 'elsewhere', 'history.db');
    mkdirSync(join(scratch.home, 'elsewhere'));
    renameSync(db(), real);
    symlinkSync(real, db());
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    leaveUnmergedLog(real, 'only-in-the-log');
    const [file, log] = bytesOf(real);
    expect(log).not.toBeNull();

    const restored = await scratch.restore();

    const [copy] = recorded();
    const kept = join(copy!, 'history.db');
    expect(bytesOf(kept).slice(0, 2)).toEqual([file, log]);
    expect(restored.putAside).toMatchObject([{ path: copy, of: real, notInReplacement: 1 }]);
    expect(restored.putAside![0]!.lookInside).toContain(kept);
    const held = new Database(kept, { readonly: true });
    expect(held.prepare("SELECT count(*) AS n FROM events WHERE id = 'only-in-the-log'").get()).toEqual({ n: 1 });
    held.close();
    // The link is still a link to the same file, which holds the backup again.
    expect(realpathSync(db())).toBe(real);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    await expectOneHealthyAgent(OLD);
  });

  it('copies an emptied database file with its full log, which SQLite would delete on opening it', async () => {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    leaveUnmergedLog(db(), 'only-in-the-log');
    truncateSync(db(), 0);
    const [, log] = bytesOf(db());
    expect(log).not.toBeNull();

    const restored = await scratch.restore();

    const [copy] = recorded();
    expect(statSync(copied(copy!)).size).toBe(0);
    expect(bytesOf(copied(copy!))[1]).toBe(log);
    expect(restored.putAside).toMatchObject([{ path: copy, notInReplacement: null }]);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    await expectOneHealthyAgent(OLD);
  });

  it('says that there was no database file when there was none, and puts the backup in its place', async () => {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    fakeLaunchd.onChange = (call) => {
      if (!call.startsWith('launchctl disable')) return;
      fakeLaunchd.onChange = null;
      for (const suffix of DATABASE_FILES) rmSync(`${db()}${suffix}`, { force: true });
    };

    const restored = await scratch.restore();

    expect(restored.did.join('\n')).toMatch(/found no database file at .*context\.db to keep/);
    expect(restored.did.join('\n')).not.toMatch(/kept the files of the database being replaced/);
    expect(restored.putAside ?? []).toEqual([]);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
  });

  it('says how to go on without an upgrade record that cannot be read', async () => {
    await oldVersionInstalled();
    await scratch.upgrade();
    writeFileSync(upgradeRecordPath(OLD), '{ cut off');
    const wayOut = /set it aside under another name.*install --replace/;

    expect(() => assertNoUnfinishedUpgrade('test.echo.context.other', scratch.newConfig)).toThrow(wayOut);
    await expect(scratch.restore()).rejects.toThrow(wayOut);

    writeFileSync(upgradeRecordPath(OLD), '{"schemaVersion": 2}');
    await expect(scratch.upgrade()).rejects.toThrow(wayOut);
  });

  it.each([
    ['right after it was copied', 'copied'],
    ['when the write is about to begin', 'about'],
  ] as const)('does not write over a database that was written %s', async (_when, moment) => {
    await oldVersionInstalled();
    await scratch.upgrade();
    // A daemon started by hand at that moment stores a turn.
    overwrite[moment] = () => {
      overwrite[moment] = null;
      storeATurnNothingElseHolds();
    };

    await expect(scratch.restore()).rejects.toThrow(
      /the return to .* is not finished: .* was written after it was copied.*kept, and never removed/,
    );

    expect(turnsNothingElseHolds()).toBe(1);
    expect(state().schemaVersion).toBe(latestSchemaVersion());
    expect(readUpgradeRecord(OLD)?.step).toBe('restoring');
    // The next run copies what is there now, the turn included, and returns.
    expect(await scratch.restore()).toMatchObject({ outcome: 'restored' });
    expect(recorded()).toHaveLength(2);
    expect(turnsNothingElseHolds(copied(recorded()[1]!))).toBe(1);
    expect(turnsNothingElseHolds()).toBe(0);
  });

  describe.each(['pages', 'header', 'write version'] as const)('a live database with its %s damaged', (where) => {
    it('is copied aside as it is and returned to its backup, and the previous version runs', async () => {
      const before = await oldVersionInstalled();
      await scratch.upgrade();
      storeOneMoreEvent();
      damage(db(), where);
      const damaged = bytesOf(db());
      const inode = statSync(db()).ino;

      const restored = await scratch.restore();

      expect(restored).toMatchObject({ outcome: 'restored', label: OLD });
      expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events, id: null });
      expect(statSync(db()).ino).toBe(inode);
      expect(recorded()).toHaveLength(1);
      // The damaged file is kept, byte for byte.
      expect(bytesOf(copied(recorded()[0]!))[0]).toBe(damaged[0]);
      if (where === 'header') {
        expect(restored.putAside).toMatchObject([{ notInReplacement: null }]);
        expect(restored.did.join('\n')).toMatch(/could not be read as a database, so what only it holds is not known/);
      }
      expect(scratch.plistOf(OLD)).toBe(before.plist);
      await expectOneHealthyAgent(OLD);
    });
  });

  it('names every copy it keeps, whatever the command and its outcome, until the folder is removed', async () => {
    await oldVersionInstalled();
    await scratch.upgrade();
    storeOneMoreEvent();
    await scratch.restore();
    const [first] = recorded();

    // A new upgrade begins a new record, and the copy is still an operator's to know of.
    const upgraded = await scratch.upgrade();
    expect(upgraded).toMatchObject({ outcome: 'upgraded' });
    expect(upgraded.putAside).toMatchObject([{ path: first, of: db(), notInReplacement: 1 }]);
    expect(upgraded.putAside![0]!.lookInside).toBe(
      `sqlite3 -readonly '${copied(first!)}' "SELECT count(*) FROM events"`,
    );
    expect(recorded()).toEqual([first]);
    expect((await scratch.upgrade()).putAside?.map((copy) => copy.path)).toEqual([first]);

    const restored = await scratch.restore();
    expect(restored.putAside?.map((copy) => copy.path)).toEqual(recorded());
    expect(recorded()).toHaveLength(2);
    expect(recorded()[0]).toBe(first);

    rmSync(first!, { recursive: true });
    expect((await scratch.restore()).putAside?.map((copy) => copy.path)).toEqual([recorded()[1]]);
  });

  it('does not replace the database when its files cannot be copied aside', async () => {
    const before = await oldVersionInstalled();
    await scratch.upgrade();
    storeOneMoreEvent();
    // The folder can be written when the return is checked, and not after the stop.
    const folder = join(scratch.oldConfig.home, 'backup');
    fakeLaunchd.onChange = (call) => {
      if (call.startsWith('launchctl bootout')) chmodSync(folder, 0o500);
    };

    try {
      await expect(scratch.restore()).rejects.toThrow(/the return to .* is not finished.*EACCES/);
    } finally {
      chmodSync(folder, 0o700);
    }

    expect(state()).toMatchObject({ schemaVersion: latestSchemaVersion(), events: before.events + 1 });
    expect(readUpgradeRecord(OLD)?.step).toBe('restoring');
    // The record names the folder before it is made; none was.
    expect(recorded().filter((copy) => existsSync(copy))).toEqual([]);
    expect(readdirSync(folder)).toEqual(['context.db']);
  });

  it('does not restore the database again after a return that missed its deadline', async () => {
    const before = await oldVersionInstalled();
    // Neither the new version nor the old one put back answers in time.
    fakeLaunchd.behaviour.set(OLD, { restartHealthyAfterMs: 2 * DEADLINE_MS + 1_500 });

    await expect(scratch.upgrade()).rejects.toThrow(/the return to .* is not finished/);
    expect(readUpgradeRecord(OLD)?.step).toBe('returned');

    // The old version becomes healthy by itself and captures.
    await eventually(() => fakeLaunchd.isHealthy(OLD));
    storeATurnNothingElseHolds();

    for (const command of [() => scratch.upgrade(), () => scratch.restore()]) {
      expect(await command()).toMatchObject({ outcome: 'restored', label: OLD });
      expect(turnsNothingElseHolds()).toBe(1);
      expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events + 1 });
    }
    expect(readUpgradeRecord(OLD)?.step).toBe('restored');
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    await expectOneHealthyAgent(OLD);
  }, 60_000);

  it('changes nothing when run again after it succeeded, so the way back is kept', async () => {
    await oldVersionInstalled();
    await scratch.upgrade();
    const backupBefore = sha(backup());
    const plistBefore = scratch.plistOf(OLD);

    expect(await scratch.upgrade()).toMatchObject({ outcome: 'unchanged' });

    expect(sha(backup())).toBe(backupBefore);
    expect(scratch.plistOf(OLD)).toBe(plistBefore);
    expect(fakeLaunchd.running()).toEqual([OLD]);
  });

  it('prints no command line that writes a database, a plist or launchd by hand', async () => {
    await oldVersionInstalled();
    const upgraded = await scratch.upgrade();
    storeOneMoreEvent();
    const restored = await scratch.restore();
    const again = await scratch.upgrade();
    const [copy] = recorded();
    const broughtBack = await scratch.bringBack(copy!);

    for (const result of [upgraded, restored, again, broughtBack]) {
      // Reading a copy is the one thing an operator is given to paste.
      expect(JSON.stringify(result).replaceAll('sqlite3 -readonly', '')).not.toMatch(
        /sqlite3|\.restore|launchctl|byHand/i,
      );
    }
    expect(upgraded.undo).toBe('echo-context restore --label test.echo.context.old');
    const fromCopy = `echo-context restore --from-copy '${copy}' --label ${OLD}`;
    // The previous version has no such command, so the new one is installed first.
    expect(restored.putAside![0]!.bringBack).toMatch(
      new RegExp(`^echo-context upgrade --label ${OLD} --expected-artifact-digest e{64} --expected-promotion-receipt-digest f{64} && `),
    );
    expect(restored.putAside![0]!.bringBack.endsWith(` && ${fromCopy}`)).toBe(true);
    expect(again.putAside![0]!.bringBack).toBe(fromCopy);
  });

  describe('bringing a copy back', () => {
    it('goes through the one write path: what is there is copied aside first, then replaced, and the service accepts the database', async () => {
      const { copy, events } = await copyToBringBack();
      const copyBytes = bytesOf(copied(copy)).slice(0, 2);
      const inode = statSync(db()).ino;
      const overwrites = watchOverwrites();

      const result = await scratch.bringBack(copy);

      expect(result).toMatchObject({ outcome: 'brought_back', label: OLD });
      expect(overwrites).toMatchObject([{ identical: true, touched: 'copy' }]);
      expect(recorded()).toEqual([copy, overwrites[0]!.copy]);
      // The turn stored since is in the new copy, and the database holds the old one's rows.
      expect(turnsNothingElseHolds(copied(recorded()[1]!))).toBe(1);
      expect(turnsNothingElseHolds()).toBe(0);
      expect(holdsAfterUpgrade()).toBe(true);
      expect(state()).toMatchObject({ schemaVersion: latestSchemaVersion(), events: events + 1 });
      expect(statSync(db()).ino).toBe(inode);
      expect(bytesOf(copied(copy)).slice(0, 2)).toEqual(copyBytes);
      expect(result.putAside?.map((each) => each.path)).toEqual(recorded());
      expect(result.putAside![1]).toMatchObject({ notInReplacement: 1 });
      expect(scratch.plistOf(OLD)).toContain(`<string>${state().id}</string>`);
      expect(readUpgradeRecord(OLD)?.step).toBe('done');
      await expectOneHealthyAgent(OLD);
    });

    it('is refused, with the service still running, for a folder the record does not name, a damaged copy, and under the previous version', async () => {
      const { copy } = await copyToBringBack();
      const calls: string[] = [];
      fakeLaunchd.onChange = (call) => calls.push(call);
      const asLeft = state();

      await expect(scratch.bringBack(join(scratch.home, 'elsewhere'))).rejects.toThrow(
        /is not a copy that the record of .* names/,
      );
      damage(copied(copy), 'pages');
      await expect(scratch.bringBack(copy)).rejects.toThrow(/cannot be brought back: .*(quick_check|malformed)/);
      expect(calls).toEqual([]);
      expect(state()).toEqual(asLeft);
      expect(fakeLaunchd.running()).toEqual([OLD]);

      fakeLaunchd.onChange = null;
      await scratch.restore();
      await expect(scratch.bringBack(recorded()[1]!)).rejects.toThrow(
        /is on the version the upgrade replaced; run upgrade first/,
      );
      expect(fakeLaunchd.running()).toEqual([OLD]);
    });

    it('does not write over a database another process is writing, and starts the service again', async () => {
      const { copy } = await copyToBringBack();
      const asLeft = state();
      overwrite.copied = () => {
        overwrite.copied = null;
        storeOneMoreEventLater();
      };

      await expect(scratch.bringBack(copy)).rejects.toThrow(
        /was not brought back: .* was written after it was copied.*was not replaced, and .* was started again/,
      );

      expect(state().events).toBe(asLeft.events + 1);
      expect(turnsNothingElseHolds()).toBe(1);
      await eventually(() => fakeLaunchd.isHealthy(OLD));
      expect(fakeLaunchd.running()).toEqual([OLD]);
    });
  });

  describe('what a return needs is checked before anything is stopped', () => {
    async function upgradedAndCapturing(): Promise<{ events: number; calls: string[] }> {
      const before = await oldVersionInstalled();
      await scratch.upgrade();
      storeOneMoreEvent();
      const calls: string[] = [];
      fakeLaunchd.onChange = (call) => calls.push(call);
      return { events: before.events + 1, calls };
    }
    async function expectUntouched({ events, calls }: { events: number; calls: string[] }): Promise<void> {
      expect(calls).toEqual([]);
      expect(readUpgradeRecord(OLD)?.step).toBe('done');
      expect(state()).toMatchObject({ schemaVersion: latestSchemaVersion(), events });
      expect(fakeLaunchd.running()).toEqual([OLD]);
      expect(fakeLaunchd.isHealthy(OLD)).toBe(true);
      // The new version is running, so upgrade has nothing to do.
      expect(await scratch.upgrade()).toMatchObject({ outcome: 'unchanged' });
    }

    it('a backup replaced by another is refused with the service still running', async () => {
      const upgraded = await upgradedAndCapturing();
      // The same schema, id and rows would pass for the backup; its bytes do not.
      const live = new Database(db());
      await live.backup(backup());
      live.close();

      await expect(scratch.restore()).rejects.toThrow(/is not the backup this upgrade took/);
      await expectUntouched(upgraded);
    });

    it('a backup that is gone is refused with the service still running', async () => {
      const upgraded = await upgradedAndCapturing();
      rmSync(backup());

      await expect(scratch.restore()).rejects.toThrow(/the backup .* is gone/);
      await expectUntouched(upgraded);
    });

    it('a previous release that is gone is refused with the service still running', async () => {
      const upgraded = await upgradedAndCapturing();
      rmSync(scratch.installedRelease);

      await expect(scratch.restore()).rejects.toThrow(/would refuse to start: runtime artifact manifest not found/);
      await expectUntouched(upgraded);
    });

    it('a previous release that would refuse to start, over one stray file in its prefix, is refused with the service still running', async () => {
      const upgraded = await upgradedAndCapturing();
      writeFileSync(scratch.installedRelease, 'installed tree does not match the promotion receipt');

      await expect(scratch.restore()).rejects.toThrow(
        /cannot be returned to: the release at .* would refuse to start: installed tree does not match the promotion receipt; this command stopped and changed nothing/,
      );
      await expectUntouched(upgraded);
    });

    it('a previous release that is no longer the installed artifact is refused', async () => {
      const upgraded = await upgradedAndCapturing();
      writeFileSync(scratch.installedRelease, '9'.repeat(64));

      await expect(scratch.restore()).rejects.toThrow(/would refuse to start: promotion receipt artifact digest mismatch/);
      await expectUntouched(upgraded);
    });

    it('a volume without room for the copy and the write is refused with the service still running', async () => {
      const upgraded = await upgradedAndCapturing();
      volume.freeBytes = Math.floor(statSync(db()).size * 1.5);

      await expect(scratch.restore()).rejects.toThrow(/bytes free and the return needs/);
      volume.freeBytes = undefined;
      await expectUntouched(upgraded);
    });

    it('an upgrade is refused, before it starts, when the installed release could not be returned to', async () => {
      await oldVersionInstalled();
      rmSync(scratch.installedRelease);

      await expect(scratch.upgrade()).rejects.toThrow(/could not be undone.*would refuse to start/);
      expect(existsSync(upgradeRecordPath(OLD))).toBe(false);
      expect(fakeLaunchd.running()).toEqual([OLD]);
    });
  });

  it('names the agents it finds and --from-label when the label has no agent, never install', async () => {
    await oldVersionInstalled();

    const refused = scratch.upgrade({ label: NEW, plain: true });

    await expect(refused).rejects.toThrow(
      new RegExp(`no launch agent ${NEW} is installed.*found ${OLD}.*upgrade --from-label ${OLD}`),
    );
    await expect(refused).rejects.not.toThrow(/\binstall\b/);
    expect(fakeLaunchd.running()).toEqual([OLD]);
  });

  it('sends a machine with no agent of this package to install', async () => {
    await expect(scratch.upgrade()).rejects.toThrow(
      /no launch agent .* is installed.*a first installation is made with install/,
    );
  });

  it('upgrades again when another release was installed over the one it recorded', async () => {
    await oldVersionInstalled();
    await scratch.upgrade();
    // install --replace with the old release, over the upgraded agent.
    await scratch.reinstallOld();
    expect(scratch.plistOf(OLD)).not.toContain('f'.repeat(64));

    expect(await scratch.upgrade()).toMatchObject({ outcome: 'upgraded' });

    expect(scratch.plistOf(OLD)).toContain('f'.repeat(64));
    await expectOneHealthyAgent(OLD);
  });

  it('adopts an agent under a versioned label into the one label, and goes back to it', async () => {
    const before = await oldVersionInstalled();

    expect(await scratch.upgrade({ label: NEW })).toMatchObject({ outcome: 'upgraded', label: NEW });
    expect(existsSync(scratch.plistPath(OLD))).toBe(false);
    expect(scratch.plistOf(NEW)).toContain(scratch.oldConfig.dbPath);
    await expectOneHealthyAgent(NEW);

    expect(await scratch.restore(NEW)).toMatchObject({ outcome: 'restored', label: OLD });
    expect(existsSync(scratch.plistPath(NEW))).toBe(false);
    expect(scratch.plistOf(OLD)).toBe(before.plist);
    expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
    await expectOneHealthyAgent(OLD);
  });

  describe('killed at any step', () => {
    interface Point {
      after: string;
      step: string;
      launchd: LaunchdState;
      files: string;
    }
    const kept = (): string[] => [
      agentsDir(),
      join(scratch.home, '.echo-context-authority'),
      scratch.oldConfig.home,
    ];

    /** Run a command to its end, keeping the machine as it was before and
     * after every launchctl call and every record or plist write. */
    async function pointsOf(label: string, command: () => Promise<unknown>): Promise<Point[]> {
      const points: Point[] = [];
      fakeLaunchd.onChange = (after) => {
        const files = join(scratch.home, 'points', String(points.length));
        for (const [index, dir] of kept().entries()) {
          if (!existsSync(dir)) continue;
          // The operation lock belongs to the process a kill would end.
          cpSync(dir, join(files, String(index)), {
            recursive: true,
            filter: (source) => !source.includes('authority-operation.pid'),
          });
        }
        points.push({
          after,
          step: readUpgradeRecord(label)?.step ?? 'none',
          launchd: fakeLaunchd.capture(),
          files,
        });
      };
      await command().finally(() => {
        fakeLaunchd.onChange = null;
      });
      return points;
    }

    async function returnTo(point: Point): Promise<void> {
      await fakeLaunchd.powerOff();
      for (const [index, dir] of kept().entries()) {
        rmSync(dir, { recursive: true, force: true });
        const saved = join(point.files, String(index));
        if (existsSync(saved)) cpSync(saved, dir, { recursive: true });
        else mkdirSync(dir, { recursive: true });
      }
      await fakeLaunchd.restore(point.launchd);
    }

    /** One of each state a kill can leave: what is on disk and in launchd. */
    function distinct(points: Point[]): Point[] {
      const seen = new Set<string>();
      return points.filter((point) => {
        const plists = readdirSync(join(point.files, '0'))
          .sort()
          .map((name) => [name, sha(join(point.files, '0', name))]);
        const database = join(point.files, '2', 'data', 'context.db');
        const key = JSON.stringify([
          point.step,
          point.launchd,
          plists,
          readDatabaseState(database, { check: false }).schemaVersion,
          point.after.startsWith('before'),
        ]);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    }

    const finishedOrUndoneFromEveryStep = (label: string) => async (): Promise<void> => {
      const before = await oldVersionInstalled();
      const points = distinct(await pointsOf(label, () => scratch.upgrade({ label })));
      expect(points.map((point) => point.step)).toEqual(
        expect.arrayContaining(['none', 'recorded', 'stopped', 'backed_up', 'migrated', 'installed', 'done']),
      );

      for (const point of points) {
        for (const loginFirst of [false, true]) {
          const where = `killed after ${point.after} (record ${point.step})${loginFirst ? ', then a login' : ''}`;
          await returnTo(point);
          if (loginFirst) {
            await fakeLaunchd.rebootAndLogin();
            expect(fakeLaunchd.loaded().length, where).toBeLessThanOrEqual(1);
          }
          const again = await scratch.upgrade({ label });
          expect(['upgraded', 'unchanged'], where).toContain(again.outcome);
          expect(state().schemaVersion, where).toBe(latestSchemaVersion());
          expect(state(backup()), where).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
          expect(readUpgradeRecord(label)?.step, where).toBe('done');
          await expectOneHealthyAgent(label, where);
        }

        if (point.step === 'none') continue;
        const where = `killed after ${point.after} (record ${point.step}), then restore`;
        await returnTo(point);
        expect(await scratch.restore(label), where).toMatchObject({ outcome: 'restored', label: OLD });
        expect(state(), where).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
        expect(scratch.plistOf(OLD), where).toBe(before.plist);
        await expectOneHealthyAgent(OLD, where);
      }
    };

    it(
      'an upgrade in place is finished by running it again, or undone by restore',
      finishedOrUndoneFromEveryStep(OLD),
      240_000,
    );
    it(
      'an upgrade adopting a versioned label is finished by running it again, or undone by restore',
      finishedOrUndoneFromEveryStep(NEW),
      240_000,
    );

    it('a return to the old version is finished by running restore or upgrade again: a fresh copy before every overwrite, and none once the database is back', async () => {
      const before = await oldVersionInstalled();
      await scratch.upgrade();
      storeOneMoreEvent();
      const first = watchOverwrites();
      const points = distinct(await pointsOf(OLD, () => scratch.restore()));
      expect(first).toMatchObject([{ identical: true, step: 'restoring', touched: 'copy' }]);

      const interrupted = points.filter((candidate) =>
        ['restoring', 'returned'].includes(candidate.step),
      );
      expect(interrupted.map((point) => point.step)).toEqual(
        expect.arrayContaining(['restoring', 'returned']),
      );
      // The database restored and the new version's plist still in place.
      expect(
        interrupted.some(
          (point) =>
            readDatabaseState(join(point.files, '2', 'data', 'context.db'), { check: false })
              .schemaVersion === OLD_SCHEMA &&
            readFileSync(join(point.files, '0', `${OLD}.plist`), 'utf8') !== before.plist,
        ),
      ).toBe(true);
      for (const point of interrupted) {
        for (const finish of ['restore', 'upgrade'] as const) {
          const where = `killed after ${point.after} (record ${point.step}), then ${finish}`;
          await returnTo(point);
          const copiesAtTheKill = copiesPutAside();
          const bytesAtTheKill = copiesAtTheKill.map((copy) => bytesOf(copied(copy)));
          // Something captured after the kill, into whatever the database was then.
          storeATurnNothingElseHolds();
          const eventsAtTheKill = state().events;
          const overwrites = watchOverwrites();

          const result = await (finish === 'restore' ? scratch.restore() : scratch.upgrade());

          expect(result, where).toMatchObject({ outcome: 'restored', label: OLD });
          for (const written of overwrites) {
            // Its own copy, recorded, of exactly what it replaced, and nothing
            // opened the database before that copy or between it and the write.
            expect(written, where).toMatchObject({ identical: true, step: 'restoring', touched: 'copy' });
            expect(copiesAtTheKill, where).not.toContain(written.copy);
          }
          expect(new Set(overwrites.map((written) => written.copy)).size, where).toBe(overwrites.length);
          if (point.step === 'returned') {
            // Once the record says the database is back, whatever is in it stays.
            expect(overwrites, where).toEqual([]);
            expect(turnsNothingElseHolds(), where).toBe(1);
            expect(state(), where).toMatchObject({ schemaVersion: OLD_SCHEMA, events: eventsAtTheKill });
          } else {
            expect(overwrites, where).toHaveLength(1);
            expect(turnsNothingElseHolds(), where).toBe(0);
            expect(turnsNothingElseHolds(copied(overwrites[0]!.copy!)), where).toBe(1);
            expect(state(copied(overwrites[0]!.copy!)).events, where).toBe(eventsAtTheKill);
            expect(state(), where).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
          }
          // No copy a kill left, recorded or not, is changed or removed by the run that finishes:
          // the first is still the database the new version left.
          expect(copiesAtTheKill.map((copy) => bytesOf(copied(copy))), where).toEqual(bytesAtTheKill);
          if (copiesAtTheKill.length > 0) {
            expect(state(copied(copiesAtTheKill[0]!)), where).toMatchObject({
              schemaVersion: latestSchemaVersion(),
              events: before.events + 1,
            });
          }
          expect(scratch.plistOf(OLD), where).toBe(before.plist);
          await expectOneHealthyAgent(OLD, where);
        }
      }
    }, 120_000);

    /** A restore killed when the database is back and the record does not say so yet. */
    async function killedWithTheDatabaseBack(): Promise<Point> {
      await oldVersionInstalled();
      await scratch.upgrade();
      storeOneMoreEvent();
      const points = await pointsOf(OLD, () => scratch.restore());
      const killed = points.find(
        (point) =>
          point.step === 'restoring' &&
          point.after.startsWith('before write') &&
          readDatabaseState(join(point.files, '2', 'data', 'context.db'), { check: false })
            .schemaVersion === OLD_SCHEMA,
      );
      expect(killed).toBeDefined();
      return killed!;
    }

    it.each([
      [
        'a service was started by hand and captured',
        () => {
          fakeLaunchd.disabled.delete(OLD);
          fakeLaunchd.spawnSync('/bin/launchctl', ['bootstrap', 'gui/0', scratch.plistPath(OLD)]);
          expect(fakeLaunchd.running()).toEqual([OLD]);
        },
      ],
      ['the first copy was deleted to make room', () => rmSync(recorded()[0]!, { recursive: true })],
    ])('a killed return, run again after %s, copies the database again before it writes over it', async (_what, between) => {
      const killed = await killedWithTheDatabaseBack();

      for (const finish of ['restore', 'upgrade'] as const) {
        await returnTo(killed);
        const [first] = recorded();
        expect(recorded()).toHaveLength(1);
        const firstBytes = bytesOf(copied(first!));
        between();
        storeATurnNothingElseHolds();

        const result = await (finish === 'restore' ? scratch.restore() : scratch.upgrade());

        expect(result, finish).toMatchObject({ outcome: 'restored', label: OLD });
        expect(turnsNothingElseHolds(), finish).toBe(0);
        const [, second] = recorded();
        expect(recorded(), finish).toHaveLength(2);
        expect(second, finish).not.toBe(first);
        // The turn that was in no backup and no session file is in the new copy.
        expect(turnsNothingElseHolds(copied(second!)), finish).toBe(1);
        expect(result.putAside?.map((copy) => copy.path), finish).toEqual(
          recorded().filter((copy) => existsSync(copy)),
        );
        expect(result.putAside?.at(-1), finish).toMatchObject({ notInReplacement: 1 });
        if (existsSync(first!)) expect(bytesOf(copied(first!)), finish).toEqual(firstBytes);
        await expectOneHealthyAgent(OLD, finish);
      }
    }, 60_000);

    it('a killed return, run again, does not write over a database that another process is writing', async () => {
      await returnTo(await killedWithTheDatabaseBack());
      // A daemon that is not one of the two agents: this process, which is alive.
      const asLeft = state();
      const writer = acquireDatabaseAuthority(db());

      try {
        await expect(scratch.restore()).rejects.toThrow(/already has a live writer/);
      } finally {
        writer?.release();
      }

      // The writer row is read from the copy the refused run made, not from the database.
      expect(recorded()).toHaveLength(2);
      expect(readUpgradeRecord(OLD)?.step).toBe('restoring');
      expect(state()).toEqual(asLeft);
      expect(await scratch.restore()).toMatchObject({ outcome: 'restored' });
    }, 60_000);

    it('a return that cannot be finished is left by upgrade, which goes forward; restore says why', async () => {
      const before = await oldVersionInstalled();
      await scratch.upgrade();
      storeOneMoreEvent();
      const points = distinct(await pointsOf(OLD, () => scratch.restore())).filter((candidate) =>
        ['restoring', 'returned'].includes(candidate.step),
      );
      const obstacles: Array<[string, () => void, RegExp]> = [
        ['the previous release gone', () => rmSync(scratch.installedRelease), /would refuse to start/],
        ['the backup gone', () => rmSync(backup()), /the backup .* is gone/],
      ];

      for (const point of points) {
        for (const [what, remove, reason] of obstacles) {
          const where = `killed after ${point.after} (record ${point.step}), ${what}`;
          await returnTo(point);
          writeFileSync(scratch.installedRelease, 'a'.repeat(64));
          remove();
          const databaseAsLeft = sha(db());
          // Once the database is back, the return no longer needs the backup.
          const stillPossible = what === 'the backup gone' && point.step === 'returned';

          if (!stillPossible) {
            await expect(scratch.restore(), where).rejects.toThrow(reason);
            await expect(scratch.restore(), where).rejects.toThrow(/run upgrade to go forward/);
            expect(sha(db()), where).toBe(databaseAsLeft);
          }
          const kept = recorded();
          const result = await scratch.upgrade();
          expect(recorded().slice(0, kept.length), where).toEqual(kept);
          expect(result.putAside?.map((copy) => copy.path) ?? [], where).toEqual(recorded());
          if (stillPossible) {
            expect(result, where).toMatchObject({ outcome: 'restored', label: OLD });
            continue;
          }
          expect(result, where).toMatchObject({ outcome: 'upgraded', label: OLD });
          expect(result.did.join('\n'), where).toMatch(/could not return to .*going forward/s);
          expect(state().schemaVersion, where).toBe(latestSchemaVersion());
          expect(state().events, where).toBeGreaterThanOrEqual(before.events);
          expect(readUpgradeRecord(OLD)?.step, where).toBe('done');
          // The row only the new version stored is in the database or in the copy kept of it.
          const holders = [db(), ...copiesPutAside().map(copied)].filter((path) => {
            const held = new Database(path, { readonly: true });
            try {
              return held.prepare("SELECT 1 FROM events WHERE id = 'after-upgrade'").get() !== undefined;
            } finally {
              held.close();
            }
          });
          expect(holders.length, where).toBeGreaterThan(0);
          await expectOneHealthyAgent(OLD, where);
        }
      }
    }, 240_000);

    it.each(['pages', 'header'] as const)('upgrade does not go forward onto a database with its %s damaged when the return cannot be made', async (where) => {
      const before = await oldVersionInstalled();
      await scratch.upgrade();
      storeOneMoreEvent();
      const points = await pointsOf(OLD, () => scratch.restore());
      // The return was begun: the service is stopped and the database not yet replaced.
      await returnTo(
        points.find(
          (point) =>
            point.step === 'restoring' &&
            point.launchd.jobs.length === 0 &&
            readDatabaseState(join(point.files, '2', 'data', 'context.db'), { check: false })
              .schemaVersion === latestSchemaVersion(),
        )!,
      );
      damage(db(), where);
      const damaged = bytesOf(db())[0];
      rmSync(scratch.installedRelease);

      const refused = scratch.upgrade();
      await expect(refused).rejects.toThrow(
        /cannot go forward .*does not pass SQLite's check.*cannot be returned to: .*would refuse to start/,
      );
      await expect(refused).rejects.not.toThrow(/run upgrade to go forward/);

      expect(fakeLaunchd.running()).toEqual([]);
      expect(readUpgradeRecord(OLD)?.step).toBe('restoring');
      expect(bytesOf(db())[0]).toBe(damaged);

      // With the previous release back, the same command returns to the backup.
      writeFileSync(scratch.installedRelease, 'a'.repeat(64));
      expect(await scratch.upgrade()).toMatchObject({ outcome: 'restored', label: OLD });
      expect(state()).toMatchObject({ schemaVersion: OLD_SCHEMA, events: before.events });
      await expectOneHealthyAgent(OLD);
    }, 60_000);

    it('killed at any point, is finished by running it again, and what was in the database is in a copy', async () => {
      const { copy } = await copyToBringBack();
      const points = distinct(await pointsOf(OLD, () => scratch.bringBack(copy)));
      expect(points.length).toBeGreaterThan(3);

      for (const point of points) {
        const where = `killed after ${point.after}`;
        await returnTo(point);

        expect(await scratch.bringBack(copy), where).toMatchObject({ outcome: 'brought_back' });

        expect(holdsAfterUpgrade(), where).toBe(true);
        expect(turnsNothingElseHolds(), where).toBe(0);
        expect(
          recorded().filter((each) => existsSync(copied(each)) && turnsNothingElseHolds(copied(each)) === 1).length,
          where,
        ).toBeGreaterThan(0);
        await expectOneHealthyAgent(OLD, where);
      }
    }, 120_000);

    it('a copy made under the previous version is brought back and migrated', async () => {
      await returnTo(await killedWithTheDatabaseBack());
      // The old version, started by hand, stores a turn; the next run keeps it in a copy.
      storeATurnNothingElseHolds();
      await scratch.restore();
      const copy = recorded()[1]!;
      expect(state(copied(copy)).schemaVersion).toBe(OLD_SCHEMA);
      await scratch.upgrade();

      expect(await scratch.bringBack(copy)).toMatchObject({ outcome: 'brought_back' });

      expect(turnsNothingElseHolds()).toBe(1);
      expect(state()).toMatchObject({
        schemaVersion: latestSchemaVersion(),
        events: state(backup()).events + 1,
      });
      await expectOneHealthyAgent(OLD);
    }, 60_000);

    it('install is refused under a label, in a home or on a database that an unfinished upgrade names', async () => {
      await oldVersionInstalled();
      const points = await pointsOf(NEW, () => scratch.upgrade({ label: NEW }));
      await returnTo(points.find((point) => point.step === 'backed_up')!);
      const elsewhere = { home: scratch.newConfig.home, dbPath: scratch.newConfig.dbPath };
      const refusal = new RegExp(
        `an upgrade of ${OLD} was interrupted at "backed_up".*${upgradeRecordPath(NEW)}.*` +
          `echo-context restore --label ${NEW}.*echo-context upgrade --label ${NEW} --from-label ${OLD}`,
      );

      for (const [label, config] of [
        [NEW, elsewhere],
        [OLD, elsewhere],
        ['test.echo.context.other', { ...elsewhere, home: scratch.oldConfig.home }],
        ['test.echo.context.other', { ...elsewhere, dbPath: db() }],
      ] as const) {
        expect(() => assertNoUnfinishedUpgrade(label, config), `${label} ${config.home}`).toThrow(refusal);
      }
      expect(() => assertNoUnfinishedUpgrade('test.echo.context.other', elsewhere)).not.toThrow();

      // Finished either way, it is in nobody's way.
      await scratch.restore(NEW);
      expect(() => assertNoUnfinishedUpgrade(OLD, scratch.oldConfig)).not.toThrow();
    });

    it('refuses another artifact while an upgrade is part-way, and names both ways out', async () => {
      await oldVersionInstalled();
      const points = await pointsOf(OLD, () => scratch.upgrade());
      await returnTo(points.find((point) => point.step === 'backed_up')!);

      await expect(scratch.upgrade({ sameArtifact: true })).rejects.toThrow(
        /was interrupted at "backed_up"; finish it by running upgrade .* or return to .* with restore/,
      );
    });
  });

  it('install creates a missing database, and backs an older one up before migrating it', async () => {
    rmSync(scratch.oldConfig.home, { recursive: true, force: true });
    await scratch.installOld();
    expect(state().schemaVersion).toBe(latestSchemaVersion());
    await eventually(() => fakeLaunchd.isHealthy(OLD));

    fakeLaunchd.bootout(OLD);
    const old = new Database(db());
    old.exec('DROP TABLE context_database');
    old.pragma(`user_version = ${OLD_SCHEMA}`);
    old.close();
    await scratch.reinstallOld();

    expect(state().schemaVersion).toBe(latestSchemaVersion());
    expect(
      state(join(scratch.oldConfig.home, 'backup', 'context.before-install.db')).schemaVersion,
    ).toBe(OLD_SCHEMA);
  });
});
