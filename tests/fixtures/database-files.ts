import { createHash } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import Database from 'better-sqlite3';

/** A digest of each file that holds a database's content. A read-only SQLite
 * reader of a write-ahead-log database creates a shared-memory index and, for
 * a cleanly closed source, an empty log beside it; neither holds content. */
export function databaseFiles(dbPath: string): Record<string, string> {
  const dir = dirname(dbPath);
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.startsWith(basename(dbPath)) && !name.endsWith('-shm'))
      .filter((name) => statSync(join(dir, name)).size > 0)
      .sort()
      .map((name) => [
        name,
        createHash('sha256').update(readFileSync(join(dir, name))).digest('hex'),
      ]),
  );
}

/** Add one event and leave the files as a daemon killed without closing
 * leaves them: the last write is in the write-ahead log only, so any
 * connection that can write merges it into the main file when it closes. */
export function leaveUnmergedLog(dbPath: string, id: string): void {
  const dir = dirname(dbPath);
  const writer = new Database(dbPath);
  writer.pragma('wal_autocheckpoint = 0');
  writer
    .prepare('INSERT INTO events (id, source, timestamp, content, metadata) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'fs:/tmp/session.jsonl', '2026-07-20T12:00:09.000Z', 'late turn', '{}');
  const held = mkdtempSync(join(tmpdir(), 'echo-context-unmerged-'));
  const names = readdirSync(dir).filter((name) => name.startsWith(basename(dbPath)));
  for (const name of names) copyFileSync(join(dir, name), join(held, name));
  writer.close();
  for (const name of names) copyFileSync(join(held, name), join(dir, name));
  rmSync(held, { recursive: true, force: true });
}

/** Damage a database file as a failing disk does: `pages` overwrites two
 * blocks in its middle, `header` the start of the file, after which SQLite
 * no longer takes it for a database. `write version` and `page size` change
 * that one field of the header, after which SQLite reads the file, or part
 * of it, and refuses every write to it as to a read-only database. */
export function damage(
  dbPath: string,
  what: 'pages' | 'header' | 'write version' | 'page size',
): void {
  const fd = openSync(dbPath, 'r+');
  try {
    if (what === 'write version') {
      writeSync(fd, Buffer.from([9]), 0, 1, 18);
    } else if (what === 'page size') {
      writeSync(fd, Buffer.from([0x02, 0x00]), 0, 2, 16);
    } else {
      const at = what === 'header' ? 0 : Math.floor(statSync(dbPath).size / 2 / 4_096) * 4_096;
      writeSync(fd, Buffer.alloc(8_192, 0x5a), 0, 8_192, at);
    }
  } finally {
    closeSync(fd);
  }
}
