import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import Database from 'better-sqlite3';
import { processIdentity, sameLiveProcess } from './pid-lock.js';

/** The database's writer row names a process that is still running. */
export class LiveWriterError extends Error {}

export interface DatabaseAuthorityLock {
  dbPath: string;
  release: () => void;
}

/** The process the writer row names, when it still runs and the row was
 * taken on the file at `dbPath`. */
function liveWriter(db: Database.Database, dbPath: string): number | null {
  const dbStat = statSync(dbPath);
  const existing = db
    .prepare(
      `SELECT owner_pid, owner_identity, database_identity
         FROM context_authority
        WHERE lock_name = 'writer'`,
    )
    .get() as
    | { owner_pid: number; owner_identity: string; database_identity: string }
    | undefined;
  return existing !== undefined &&
    existing.database_identity === `${dbStat.dev}:${dbStat.ino}` &&
    sameLiveProcess(existing.owner_pid, existing.owner_identity)
    ? existing.owner_pid
    : null;
}

/** Refuse while a running process holds the writer row of the database at
 * `dbPath`, as read from `copyPath`, a copy of that database's files: the
 * database itself is not opened. */
export function assertNoLiveWriter(copyPath: string, dbPath: string): void {
  const db = new Database(copyPath, { readonly: true, fileMustExist: true });
  try {
    const hasWriterRow =
      db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'context_authority'")
        .get() !== undefined;
    const pid = hasWriterRow ? liveWriter(db, dbPath) : null;
    if (pid !== null) {
      throw new LiveWriterError(`context database already has a live writer (pid ${pid})`);
    }
  } finally {
    db.close();
  }
}

/**
 * Acquire the database's logical writer row in an IMMEDIATE transaction.
 * Unlike a home-scoped PID file, this cannot be bypassed by using a second
 * label, home, symlink, or spelling for the same SQLite database.
 *
 * Returns null, having changed nothing, when no database exists yet or it
 * predates the writer row: nothing can own it, so the caller creates or
 * migrates it and asks again.
 */
export function acquireDatabaseAuthority(
  dbPath: string,
): DatabaseAuthorityLock | null {
  if (!existsSync(dbPath)) return null;
  const db = new Database(dbPath, { fileMustExist: true });
  let hasWriterRow: boolean;
  try {
    hasWriterRow =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'context_authority'",
        )
        .get() !== undefined;
  } catch (err) {
    db.close();
    throw err;
  }
  if (!hasWriterRow) {
    db.close();
    return null;
  }
  const token = randomUUID();
  const identity = processIdentity(process.pid) ?? `pid:${process.pid}`;
  const dbStat = statSync(dbPath);
  const databaseIdentity = `${dbStat.dev}:${dbStat.ino}`;
  try {
    const acquire = db.transaction(() => {
      const pid = liveWriter(db, dbPath);
      if (pid !== null) {
        throw new LiveWriterError(`context database already has a live writer (pid ${pid})`);
      }
      db.prepare(
        `INSERT INTO context_authority(
           lock_name, owner_pid, owner_identity, database_identity,
           owner_token, acquired_at
         ) VALUES ('writer', ?, ?, ?, ?, ?)
         ON CONFLICT(lock_name) DO UPDATE SET
           owner_pid = excluded.owner_pid,
           owner_identity = excluded.owner_identity,
           database_identity = excluded.database_identity,
           owner_token = excluded.owner_token,
           acquired_at = excluded.acquired_at`,
      ).run(
        process.pid,
        identity,
        databaseIdentity,
        token,
        new Date().toISOString(),
      );
    });
    acquire.immediate();
  } catch (err) {
    db.close();
    throw err;
  }

  let released = false;
  return {
    dbPath,
    release: () => {
      if (released) return;
      released = true;
      try {
        db.prepare(
          `DELETE FROM context_authority
            WHERE lock_name = 'writer' AND owner_token = ?`,
        ).run(token);
      } finally {
        db.close();
      }
    },
  };
}
