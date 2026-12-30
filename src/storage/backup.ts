import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  truncateSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';
import { readDatabaseId } from './database-id.js';
import { realDatabasePath } from './wal-fit.js';

/** What tells one state of a database from another without reading its rows. */
export interface DatabaseState {
  schemaVersion: number;
  events: number;
  lastRowid: number | null;
  id: string | null;
}

/** Read a database's state without writing to it. With `check`, first require
 * SQLite's `quick_check`, which walks every page of every table and index and
 * fails on a torn or short write, a bad block or a broken free list. */
export function readDatabaseState(dbPath: string, options: { check: boolean }): DatabaseState {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    if (options.check) {
      const result = db.pragma('quick_check') as Array<{ quick_check: string }>;
      if (result.length !== 1 || result[0]?.quick_check !== 'ok') {
        throw new Error(`${dbPath} failed SQLite quick_check: ${result[0]?.quick_check ?? 'no result'}`);
      }
    }
    const hasTable = (name: string): boolean =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !==
      undefined;
    if (!hasTable('events')) throw new Error(`${dbPath} has no events table`);
    const { events, lastRowid } = db
      .prepare('SELECT count(*) AS events, max(rowid) AS lastRowid FROM events')
      .get() as { events: number; lastRowid: number | null };
    return {
      schemaVersion: db.pragma('user_version', { simple: true }) as number,
      events,
      lastRowid,
      id: readDatabaseId(dbPath),
    };
  } finally {
    db.close();
  }
}

/** How many events `dbPath` holds that `otherPath` does not, by id. Neither
 * file is written, and no row is read into memory. */
export function eventsMissingFrom(dbPath: string, otherPath: string): number {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.prepare('ATTACH DATABASE ? AS other').run(otherPath);
    const { missing } = db
      .prepare(
        `SELECT count(*) AS missing FROM main.events AS mine
          WHERE NOT EXISTS (SELECT 1 FROM other.events AS theirs WHERE theirs.id = mine.id)`,
      )
      .get() as { missing: number };
    return missing;
  } finally {
    db.close();
  }
}

function sameState(left: DatabaseState, right: DatabaseState): boolean {
  return (
    left.schemaVersion === right.schemaVersion &&
    left.events === right.events &&
    left.lastRowid === right.lastRowid &&
    left.id === right.id
  );
}

function sync(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Copy a database nothing is writing to `backupPath` with SQLite's backup,
 * and replace an earlier backup there only once the copy has passed
 * `quick_check` and holds the same schema, id, row count and last row. */
export async function backupDatabase(dbPath: string, backupPath: string): Promise<DatabaseState> {
  const partial = `${backupPath}.partial`;
  rmSync(partial, { force: true });
  try {
    // Opened for writing so that SQLite merges a log a killed daemon left.
    const source = new Database(dbPath, { fileMustExist: true });
    try {
      await source.backup(partial);
    } finally {
      source.close();
    }
    chmodSync(partial, 0o600);
    const copied = readDatabaseState(partial, { check: true });
    if (!sameState(copied, readDatabaseState(dbPath, { check: false }))) {
      throw new Error(`the backup of ${dbPath} does not hold what the database holds`);
    }
    // Reading the copy left an empty log beside it.
    for (const suffix of ['-wal', '-shm']) rmSync(`${partial}${suffix}`, { force: true });
    sync(partial);
    renameSync(partial, backupPath);
    sync(dirname(backupPath));
    return copied;
  } catch (err) {
    // A refused copy is as large as the database; it is not left behind.
    for (const suffix of ['', '-wal', '-shm']) rmSync(`${partial}${suffix}`, { force: true });
    throw err;
  }
}

/** Copy a database's files exactly as they are (the file, its log and the
 * log's index, whichever exist) into the new folder `folder`. Nothing is read
 * through SQLite, so a damaged database is copied like any other. The folder
 * takes its name only once it is complete and synced, and one that exists is
 * never written into. */
export function copyDatabaseFiles(path: string, folder: string): void {
  const dbPath = realDatabasePath(path);
  const partial = `${folder}.partial`;
  mkdirSync(partial, { mode: 0o700 });
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (!existsSync(`${dbPath}${suffix}`)) continue;
      const copy = join(partial, `${basename(dbPath)}${suffix}`);
      copyFileSync(
        `${dbPath}${suffix}`,
        copy,
        constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
      );
      chmodSync(copy, 0o600);
      sync(copy);
    }
    sync(partial);
    if (existsSync(folder)) throw new Error(`${folder} exists already`);
    renameSync(partial, folder);
    sync(dirname(folder));
  } catch (err) {
    // An unfinished copy is as large as the database; it is not left behind.
    rmSync(partial, { recursive: true, force: true });
    throw err;
  }
}

/** Whether SQLite failed because another connection has the database open:
 * `SQLITE_BUSY` and `SQLITE_LOCKED` with their extended codes, and
 * `SQLITE_PROTOCOL`, which is a lock on the log's index that never cleared. */
export function isInUse(err: unknown): boolean {
  return /^SQLITE_(BUSY|LOCKED|PROTOCOL)/.test((err as { code?: string }).code ?? '');
}

/** Whether SQLite failed because the file it was given is damaged: not a
 * database, corrupt, cut short, or with a header it will read and not write
 * (`SQLITE_READONLY`). None of these means that another connection has it. */
export function isDamage(err: unknown): boolean {
  return /^SQLITE_(CORRUPT|NOTADB|IOERR_SHORT_READ|READONLY)/.test(
    (err as { code?: string }).code ?? '',
  );
}

/** Put a backup's content into the database file that is there. The file
 * keeps its inode, which releases through 0.1.0-beta.11 are bound to, and
 * SQLite deals with whatever log is beside it. A file too damaged for SQLite
 * to write into is emptied first, in place, and its log removed. `holds` is
 * what the backup held when it was taken. `beforeWrite` runs once the backup
 * has passed its check, as the last thing before the database is written,
 * and stops the restore by throwing. */
export async function restoreDatabase(
  backupPath: string,
  path: string,
  holds: DatabaseState,
  beforeWrite?: () => void,
): Promise<DatabaseState> {
  const dbPath = realDatabasePath(path);
  const expected = readDatabaseState(backupPath, { check: true });
  if (!sameState(expected, holds)) {
    throw new Error(`${backupPath} is not the backup that was recorded; it was replaced`);
  }
  const write = async (): Promise<void> => {
    const source = new Database(backupPath, { readonly: true, fileMustExist: true });
    try {
      await source.backup(dbPath);
    } finally {
      source.close();
    }
  };
  beforeWrite?.();
  try {
    await write();
  } catch (err) {
    if (!isDamage(err)) throw err;
    truncateSync(dbPath, 0);
    for (const suffix of ['-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true });
    await write();
  }
  const restored = readDatabaseState(dbPath, { check: true });
  if (!sameState(restored, expected)) {
    throw new Error(`${dbPath} does not hold what its backup ${backupPath} holds`);
  }
  return restored;
}
