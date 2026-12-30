import { createHash } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { damage, leaveUnmergedLog } from '../fixtures/database-files.js';
import {
  backupDatabase,
  copyDatabaseFiles,
  eventsMissingFrom,
  isInUse,
  readDatabaseState,
  restoreDatabase,
} from '../../src/storage/backup.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

describe('backing a database up and restoring it', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  async function database(events: number): Promise<{ db: string; backup: string }> {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-backup-'));
    roots.push(root);
    const db = join(root, 'context.db');
    const store = new SqliteStorage(db);
    for (let index = 0; index < events; index += 1) {
      await store.append({
        source: 'fs:/tmp/session.jsonl',
        timestamp: `2026-07-20T12:00:${String(index).padStart(2, '0')}.000Z`,
        content: `turn ${index} ${'x'.repeat(2_000)}`,
      });
    }
    store.close();
    return { db, backup: join(root, 'backup.db') };
  }
  const sha = (path: string): string =>
    createHash('sha256').update(readFileSync(path)).digest('hex');

  it('copies the database, checks the copy, and leaves nothing half-made beside it', async () => {
    const { db, backup } = await database(5);

    const held = await backupDatabase(db, backup);

    expect(held).toEqual(readDatabaseState(db, { check: true }));
    expect(readDatabaseState(backup, { check: true })).toEqual(held);
    expect(held.events).toBe(5);
    expect(existsSync(`${backup}.partial`)).toBe(false);
  });

  it('counts the rows one database holds that another does not', async () => {
    const { db, backup } = await database(3);
    await backupDatabase(db, backup);
    const store = new SqliteStorage(db);
    await store.append({
      source: 'fs:/tmp/session.jsonl',
      timestamp: '2026-07-21T12:00:00.000Z',
      content: 'later',
    });
    store.close();

    expect(eventsMissingFrom(db, backup)).toBe(1);
    expect(eventsMissingFrom(backup, db)).toBe(0);
  });

  it('includes what a killed daemon left only in its write-ahead log', async () => {
    const { db, backup } = await database(2);
    leaveUnmergedLog(db, 'only-in-wal');

    await backupDatabase(db, backup);

    const copy = new Database(backup, { readonly: true });
    expect(
      copy.prepare("SELECT count(*) AS n FROM events WHERE id = 'only-in-wal'").get(),
    ).toEqual({ n: 1 });
    copy.close();
  });

  it('restores into the file that is there: the same inode, the backup\'s content', async () => {
    const { db, backup } = await database(3);
    const held = await backupDatabase(db, backup);
    const inode = statSync(db).ino;
    leaveUnmergedLog(db, 'written-after-the-backup');

    const restored = await restoreDatabase(backup, db, held);

    expect(restored).toEqual(held);
    expect(statSync(db).ino).toBe(inode);
    const after = new Database(db, { readonly: true });
    expect(
      after.prepare("SELECT count(*) AS n FROM events WHERE id = 'written-after-the-backup'").get(),
    ).toEqual({ n: 0 });
    after.close();
  });

  it('refuses a damaged database, keeps the earlier backup and leaves no partial copy', async () => {
    const { db, backup } = await database(40);
    await backupDatabase(db, backup);
    const earlier = sha(backup);
    const fd = openSync(db, 'r+');
    writeSync(fd, Buffer.alloc(8_192, 7), 0, 8_192, Math.floor(statSync(db).size / 2 / 4_096) * 4_096);
    closeSync(fd);

    await expect(backupDatabase(db, backup)).rejects.toThrow(/quick_check|malformed/);

    expect(sha(backup)).toBe(earlier);
    expect(readdirSync(join(backup, '..')).filter((name) => name.includes('.partial'))).toEqual([]);
  });

  it('copies a database\'s files as they are, damaged or not, into a folder that is new', async () => {
    const { db } = await database(40);
    leaveUnmergedLog(db, 'only-in-wal');
    const fd = openSync(db, 'r+');
    writeSync(fd, Buffer.alloc(8_192, 7), 0, 8_192, 0);
    closeSync(fd);
    const folder = join(db, '..', 'aside');

    copyDatabaseFiles(db, folder);

    expect(readdirSync(folder).sort()).toEqual(['context.db', 'context.db-shm', 'context.db-wal']);
    for (const name of readdirSync(folder)) {
      expect(sha(join(folder, name)), name).toBe(sha(join(db, '..', name)));
    }
    const copy = sha(join(folder, 'context.db'));
    // A folder that is there is not written into, and nothing half-made stays.
    expect(() => copyDatabaseFiles(db, folder)).toThrow(/exists already/);
    expect(sha(join(folder, 'context.db'))).toBe(copy);
    expect(readdirSync(join(db, '..')).filter((name) => name.includes('.partial'))).toEqual([]);
  });

  it('copies the log from beside the file a symlink leads to', async () => {
    const { db } = await database(5);
    leaveUnmergedLog(db, 'only-in-wal');
    const link = join(db, '..', 'link.db');
    symlinkSync(db, link);
    const folder = join(db, '..', 'aside');

    copyDatabaseFiles(link, folder);

    expect(readdirSync(folder).sort()).toEqual(['context.db', 'context.db-shm', 'context.db-wal']);
    const copy = new Database(join(folder, 'context.db'), { readonly: true });
    expect(
      copy.prepare("SELECT count(*) AS n FROM events WHERE id = 'only-in-wal'").get(),
    ).toEqual({ n: 1 });
    copy.close();
  });

  it.each([
    ['whose pages are damaged', 'pages', false],
    ['SQLite no longer takes for a database', 'header', false],
    ['SQLite no longer takes for a database, with a log beside it', 'header', true],
    ['whose header names a write version SQLite refuses to write', 'write version', false],
    ['whose header names another page size, with a log beside it', 'page size', true],
  ] as const)('restores a backup into a file %s, and the file keeps its inode', async (_what, where, log) => {
    const { db, backup } = await database(40);
    const held = await backupDatabase(db, backup);
    if (log) leaveUnmergedLog(db, 'written-after-the-backup');
    damage(db, where);
    const inode = statSync(db).ino;

    const restored = await restoreDatabase(backup, db, held);

    expect(restored).toEqual(held);
    expect(statSync(db).ino).toBe(inode);
    expect(readDatabaseState(db, { check: true })).toEqual(held);
  });

  it('will not restore a backup that fails SQLite\'s check, and leaves the database as it was', async () => {
    const { db, backup } = await database(40);
    const held = await backupDatabase(db, backup);
    // A block of the backup lost: zeros over the middle of the file.
    const fd = openSync(backup, 'r+');
    writeSync(fd, Buffer.alloc(8_192), 0, 8_192, Math.floor(statSync(backup).size / 2 / 4_096) * 4_096);
    closeSync(fd);
    const before = sha(db);

    await expect(restoreDatabase(backup, db, held)).rejects.toThrow(/quick_check|malformed/);
    expect(sha(db)).toBe(before);
  });

  it('looks once more, after the backup is checked, before it writes', async () => {
    const { db, backup } = await database(3);
    const held = await backupDatabase(db, backup);
    const before = sha(db);
    const order: string[] = [];

    await expect(
      restoreDatabase(backup, db, held, () => {
        order.push(sha(db) === before ? 'unwritten' : 'written');
        throw new Error('someone has it open');
      }),
    ).rejects.toThrow(/someone has it open/);

    expect(order).toEqual(['unwritten']);
    expect(sha(db)).toBe(before);

    // A backup that fails its check is refused before the look is taken.
    const fd = openSync(backup, 'r+');
    writeSync(fd, Buffer.alloc(8_192), 0, 8_192, 4_096);
    closeSync(fd);
    await expect(
      restoreDatabase(backup, db, held, () => order.push('looked')),
    ).rejects.toThrow(/quick_check|malformed/);
    expect(order).toEqual(['unwritten']);
  });

  it.each([
    ['SQLITE_BUSY', true],
    ['SQLITE_BUSY_RECOVERY', true],
    ['SQLITE_BUSY_SNAPSHOT', true],
    ['SQLITE_LOCKED', true],
    ['SQLITE_LOCKED_SHAREDCACHE', true],
    ['SQLITE_PROTOCOL', true],
    ['SQLITE_CORRUPT', false],
    ['SQLITE_NOTADB', false],
    ['SQLITE_ERROR', false],
  ])('%s means another connection has the database open: %s', (code, expected) => {
    expect(isInUse(Object.assign(new Error('x'), { code }))).toBe(expected);
  });

  it('will not restore a backup that is not the one that was recorded', async () => {
    const { db, backup } = await database(3);
    const held = await backupDatabase(db, backup);
    const store = new SqliteStorage(db);
    await store.append({
      source: 'fs:/tmp/session.jsonl',
      timestamp: '2026-07-21T12:00:00.000Z',
      content: 'later',
    });
    store.close();
    await backupDatabase(db, backup);
    const before = sha(db);

    await expect(restoreDatabase(backup, db, held)).rejects.toThrow(/is not the backup that was recorded/);
    expect(sha(db)).toBe(before);
  });
});
