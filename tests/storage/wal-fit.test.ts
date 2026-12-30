import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertWalFitsDatabase } from '../../src/storage/wal-fit.js';

const sha = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

describe('a write-ahead log left beside a database file', () => {
  let dir: string;
  let images = 0;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-wal-fit-'));
    images = 0;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function ledger(path: string): { db: Database.Database; add: (rows: number) => void } {
    const db = new Database(path);
    db.pragma('journal_mode = WAL');
    // Checkpoint often, so the log is restarted many times.
    db.pragma('wal_autocheckpoint = 40');
    db.exec(
      'CREATE TABLE events (id INTEGER PRIMARY KEY, source TEXT, body TEXT);' +
        'CREATE INDEX events_source ON events (source, id);',
    );
    const insert = db.prepare('INSERT INTO events (source, body) VALUES (?, ?)');
    let next = 0;
    return {
      db,
      add: (rows) => {
        for (let n = 0; n < rows; n += 1) {
          insert.run(`fs:/sessions/${next % 7}.jsonl`, `${next} ${'x'.repeat(3_000)}`);
          next += 1;
        }
      },
    };
  }

  /** What a killed process leaves: the database file and its log, as they
   * are while the writer still has them open. */
  function killedImage(path: string): string {
    images += 1;
    const image = join(dir, `killed-${images}`);
    mkdirSync(image);
    copyFileSync(path, join(image, 'context.db'));
    if (existsSync(`${path}-wal`)) copyFileSync(`${path}-wal`, join(image, 'context.db-wal'));
    return join(image, 'context.db');
  }

  function integrity(path: string): string {
    const db = new Database(path);
    try {
      return (db.pragma('integrity_check') as Array<{ integrity_check: string }>)[0]!
        .integrity_check;
    } finally {
      db.close();
    }
  }

  it('accepts the log of a process killed at any point, and the database is sound', () => {
    const { db, add } = ledger(join(dir, 'context.db'));
    for (const rows of [1, 7, 30, 31, 64, 5, 200, 3, 90]) {
      add(rows);
      const killed = killedImage(join(dir, 'context.db'));
      expect(() => assertWalFitsDatabase(killed)).not.toThrow();
      expect(integrity(killed)).toBe('ok');
    }
    db.close();
    expect(() => assertWalFitsDatabase(join(dir, 'context.db'))).not.toThrow();
  });

  it('refuses a database file copied over while the log of a killed process was left behind', async () => {
    const { db, add } = ledger(join(dir, 'context.db'));
    add(300);
    const backup = join(dir, 'backup.db');
    await db.backup(backup);
    add(600);
    const restored = killedImage(join(dir, 'context.db'));
    db.close();
    copyFileSync(backup, restored);

    expect(() => assertWalFitsDatabase(restored)).toThrow(
      /context\.db-wal does not belong to this database file/,
    );
    // Nothing was opened, so the restored file is still what the backup held.
    expect(sha(restored)).toBe(sha(backup));

    // Without the check the stale log is replayed into the restored file.
    const unchecked = join(dir, 'unchecked.db');
    copyFileSync(restored, unchecked);
    copyFileSync(`${restored}-wal`, `${unchecked}-wal`);
    expect(integrity(unchecked)).not.toBe('ok');

    rmSync(`${restored}-wal`);
    expect(() => assertWalFitsDatabase(restored)).not.toThrow();
    expect(integrity(restored)).toBe('ok');
    const reopened = new Database(restored);
    expect(reopened.prepare('SELECT count(*) AS rows FROM events').get()).toEqual({ rows: 300 });
    reopened.close();
  });

  it('accepts a database with no log, an empty log, and a log that is not one', () => {
    const path = join(dir, 'context.db');
    const { db, add } = ledger(path);
    add(10);
    db.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
    expect(() => assertWalFitsDatabase(path)).not.toThrow();
    writeFileSync(`${path}-wal`, '');
    expect(() => assertWalFitsDatabase(path)).not.toThrow();
    writeFileSync(`${path}-wal`, Buffer.alloc(4_096, 7));
    expect(() => assertWalFitsDatabase(path)).not.toThrow();
    expect(() => assertWalFitsDatabase(join(dir, 'absent.db'))).not.toThrow();
  });

  // SQLite never writes the page that holds its file locks, at the first
  // byte past one gibibyte, so no log has it.
  it('does not expect the lock page in the log when the database grows past one gibibyte', () => {
    const path = join(dir, 'context.db');
    const pageSize = 4_096;
    const lockPage = 0x40000000 / pageSize + 1;
    writeFileSync(path, '');
    truncateSync(path, (lockPage - 1) * pageSize);
    const frame = (page: number, sizeAfterCommit: number): Buffer => {
      const bytes = Buffer.alloc(24 + pageSize);
      bytes.writeUInt32BE(page, 0);
      bytes.writeUInt32BE(sizeAfterCommit, 4);
      bytes.writeUInt32BE(11, 8);
      bytes.writeUInt32BE(22, 12);
      return bytes;
    };
    const header = Buffer.alloc(32);
    header.writeUInt32BE(0x377f0682, 0);
    header.writeUInt32BE(3_007_000, 4);
    header.writeUInt32BE(pageSize, 8);
    header.writeUInt32BE(11, 16);
    header.writeUInt32BE(22, 20);

    writeFileSync(
      `${path}-wal`,
      Buffer.concat([header, frame(lockPage + 1, 0), frame(lockPage + 2, lockPage + 2)]),
    );
    expect(() => assertWalFitsDatabase(path)).not.toThrow();

    writeFileSync(
      `${path}-wal`,
      Buffer.concat([header, frame(lockPage + 1, 0), frame(lockPage + 3, lockPage + 3)]),
    );
    expect(() => assertWalFitsDatabase(path)).toThrow(/does not belong to this database file/);
  });
});
