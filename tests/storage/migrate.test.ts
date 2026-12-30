import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMigrations, migrate } from '../../src/storage/migrate.js';
import { normalizePathLikeSource } from '../../src/storage/source-match.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

const MIGRATIONS_DIR = new URL('../../src/storage/migrations/', import.meta.url).pathname;

/** A database as schema version 2 left it, before timestamps were made uniform. */
function openAtVersionTwo(): Database.Database {
  const db = new Database(':memory:');
  for (const migration of loadMigrations(MIGRATIONS_DIR)) {
    if (migration.version <= 2) db.exec(migration.sql);
  }
  db.pragma('user_version = 2');
  return db;
}

function seed(db: Database.Database, rows: { id: string; ts: string }[]): void {
  const insert = db.prepare(
    "INSERT INTO events (id, source, timestamp, content) VALUES (?, 'git:repo', ?, 'commit X')",
  );
  for (const r of rows) insert.run(r.id, r.ts);
}

describe('migrating timestamps written by older versions', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = openAtVersionTwo();
  });

  afterEach(() => {
    db.close();
  });

  it('rewrites every older form to the same instant in UTC, keeping milliseconds', () => {
    seed(db, [
      { id: 'utc', ts: '2026-05-08T07:00:00.000Z' },
      { id: 'behind', ts: '2026-05-08T00:00:00.000-07:00' },
      { id: 'ahead', ts: '2026-05-08T14:00:00.000+07:00' },
      { id: 'half-hour', ts: '2026-05-08T13:30:00.000+06:30' },
      { id: 'milliseconds', ts: '2026-05-08T00:18:26.123-07:00' },
      { id: 'no-colon', ts: '2026-05-08T00:00:00.000-0700' },
      { id: 'hours-only', ts: '2026-05-08T00:00:00.000-07' },
      { id: 'no-zone', ts: '2026-05-08T07:00:00.000' },
      { id: 'lower-z', ts: '2026-05-08T07:00:00.000z' },
    ]);

    migrate(db, MIGRATIONS_DIR);

    const rows = db.prepare('SELECT id, timestamp FROM events').all() as {
      id: string;
      timestamp: string;
    }[];
    expect(Object.fromEntries(rows.map((row) => [row.id, row.timestamp]))).toEqual({
      utc: '2026-05-08T07:00:00.000Z',
      behind: '2026-05-08T07:00:00.000Z',
      ahead: '2026-05-08T07:00:00.000Z',
      'half-hour': '2026-05-08T07:00:00.000Z',
      milliseconds: '2026-05-08T07:18:26.123Z',
      'no-colon': '2026-05-08T07:00:00.000Z',
      'hours-only': '2026-05-08T07:00:00.000Z',
      'no-zone': '2026-05-08T07:00:00.000Z',
      'lower-z': '2026-05-08T07:00:00.000Z',
    });
  });

  it('changes nothing else in a row', () => {
    seed(db, [{ id: 'a', ts: '2026-05-08T00:18:26.123-07:00' }]);

    migrate(db, MIGRATIONS_DIR);

    expect(db.prepare('SELECT id, source, content FROM events').all()).toEqual([
      { id: 'a', source: 'git:repo', content: 'commit X' },
    ]);
  });

  it('stops at version 2 with the row unchanged when a timestamp cannot be read', () => {
    seed(db, [{ id: 'unreadable', ts: 'not a time' }]);

    expect(() => migrate(db, MIGRATIONS_DIR)).toThrow(/CHECK constraint failed/);

    expect(db.pragma('user_version', { simple: true })).toBe(2);
    expect(db.prepare('SELECT timestamp FROM events').pluck().all()).toEqual(['not a time']);
  });
});

describe('migrating sources stored before they had a match key', () => {
  it('gives every stored path its key, so an exact-source read still finds its rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'echo-migrate-source-key-'));
    const dbPath = join(dir, 'context.db');
    try {
      const db = new Database(dbPath);
      for (const migration of loadMigrations(MIGRATIONS_DIR)) {
        if (migration.version <= 4) db.exec(migration.sql);
      }
      db.pragma('user_version = 4');
      const sources = [
        'fs:C:\\Users\\Dev\\session.jsonl',
        'fs:/Users/dev/session.jsonl/',
        'git:/Users/dev/repo',
      ];
      const insert = db.prepare(
        "INSERT INTO events (id, source, timestamp, content) VALUES (?, ?, '2026-05-08T07:00:00.000Z', 'x')",
      );
      sources.forEach((source, index) => insert.run(`row-${index}`, source));
      db.close();

      const storage = new SqliteStorage(dbPath);
      const stored = new Database(dbPath, { readonly: true });
      expect(
        stored.prepare('SELECT source, source_key FROM events ORDER BY id').all(),
      ).toEqual(sources.map((source) => ({ source, source_key: normalizePathLikeSource(source) })));
      stored.close();
      expect(normalizePathLikeSource(sources[0]!)).toBe('fs:c:/users/dev/session.jsonl');
      for (const [asked, id] of [
        ['fs:c:/users/dev/session.jsonl', 'row-0'],
        ['fs:/Users/dev/session.jsonl', 'row-1'],
        ['git:/Users/dev/repo', 'row-2'],
      ] as const) {
        expect((await storage.query({ source: asked })).events.map((event) => event.id)).toEqual([id]);
      }
      storage.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('migrate against a database another process is migrating', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-context-migrate-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies nothing twice when the other process finishes first', () => {
    const path = join(dir, 'context.db');
    const first = new Database(path);
    const second = new Database(path);
    // The second process reads the schema version, and before it starts its
    // own migration the first process completes all of them.
    const pragma = second.pragma.bind(second);
    let firstHasMigrated = false;
    vi.spyOn(second, 'pragma').mockImplementation((source, options) => {
      const result = pragma(source, options);
      if (source === 'user_version' && !firstHasMigrated) {
        firstHasMigrated = true;
        migrate(first, MIGRATIONS_DIR);
      }
      return result;
    });

    const latest = loadMigrations(MIGRATIONS_DIR).length;
    expect(migrate(second, MIGRATIONS_DIR)).toBe(latest);
    expect(first.pragma('user_version', { simple: true })).toBe(latest);

    const third = new Database(path);
    expect(migrate(third, MIGRATIONS_DIR)).toBe(latest);
    for (const db of [first, second, third]) db.close();
  });
});
