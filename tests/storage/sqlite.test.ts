import Database from 'better-sqlite3';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaptureEvent } from '../../src/storage/interface.js';
import { loadMigrations, migrate } from '../../src/storage/migrate.js';
import { normalizePathLikeSource } from '../../src/storage/source-match.js';
import { sourceAppOf } from '../../src/source-app.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

const MIGRATIONS_DIR = new URL('../../src/storage/migrations/', import.meta.url).pathname;
const MIGRATIONS = loadMigrations(MIGRATIONS_DIR);
const LATEST_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;
const INITIAL_MIGRATION = new URL(
  '../../src/storage/migrations/0001_initial.sql',
  import.meta.url,
).pathname;
const CHECKPOINT_MIGRATION = new URL(
  '../../src/storage/migrations/0002_capture_checkpoints.sql',
  import.meta.url,
).pathname;

function eventInput(overrides: Partial<Omit<CaptureEvent, 'id'>> = {}): Omit<CaptureEvent, 'id'> {
  return {
    source: 'fs:test',
    timestamp: '2026-04-30T12:00:00.000Z',
    content: 'hello',
    ...overrides,
  };
}

describe('SqliteStorage', () => {
  let store: SqliteStorage;

  beforeEach(() => {
    store = new SqliteStorage(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  describe('append + query roundtrip', () => {
    it('preserves all fields including metadata', async () => {
      const input = eventInput({
        source: 'api:github',
        timestamp: '2026-04-30T10:00:00.000Z',
        content: '{"issue":234}',
        metadata: { repo: 'echo', kind: 'issue' },
      });
      const id = await store.append(input);
      const all = (await store.query()).events;
      expect(all).toHaveLength(1);
      const got = all[0]!;
      expect(got.id).toBe(id);
      expect(got.source).toBe(input.source);
      expect(got.timestamp).toBe(input.timestamp);
      expect(got.content).toBe(input.content);
      expect(got.metadata).toEqual(input.metadata);
    });

    it('reads a row an older version stored with an embedding, without the embedding', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'echo-sqlite-embedding-'));
      const dbPath = join(dir, 'echo.db');
      try {
        new SqliteStorage(dbPath).close();
        const db = new Database(dbPath);
        db.prepare(
          `INSERT INTO events (id, source, source_key, timestamp, content, metadata, embedding)
           VALUES ('old', 'git:repo', NULL, '2026-04-30T10:00:00.000Z', 'kept', '{"kind":"commit"}', ?)`,
        ).run(Buffer.from(new Float32Array([0.5, -0.5]).buffer));
        db.close();

        const reopened = new SqliteStorage(dbPath);
        const expected = {
          id: 'old',
          source: 'git:repo',
          timestamp: '2026-04-30T10:00:00.000Z',
          content: 'kept',
          metadata: { kind: 'commit' },
        };
        expect((await reopened.query()).events).toEqual([expected]);
        expect((await reopened.getByIds(['old'])).events).toEqual([expected]);
        await reopened.append(eventInput({ content: 'beside it' }));
        expect(await reopened.count()).toBe(2);
        reopened.close();

        const after = new Database(dbPath, { readonly: true });
        expect(
          after.prepare(`SELECT length(embedding) AS bytes FROM events WHERE id = 'old'`).get(),
        ).toEqual({ bytes: 8 });
        after.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('omits metadata when not supplied', async () => {
      const id = await store.append(eventInput());
      const [evt] = (await store.query()).events;
      expect(evt!.id).toBe(id);
      expect(evt!.metadata).toBeUndefined();
    });

    it('returns events in timestamp DESC order by default (021: keep-newest semantics)', async () => {
      const ids: string[] = [];
      const stamps = [
        '2026-04-30T12:04:00.000Z',
        '2026-04-30T12:00:00.000Z',
        '2026-04-30T12:02:00.000Z',
        '2026-04-30T12:01:00.000Z',
        '2026-04-30T12:03:00.000Z',
      ];
      for (let i = 0; i < stamps.length; i++) {
        ids.push(await store.append(eventInput({ content: `msg-${i}`, timestamp: stamps[i]! })));
      }
      const all = (await store.query()).events;
      expect(all.map((e) => e.timestamp)).toEqual([...stamps].sort().reverse());
    });

    it('returns events in timestamp ASC order when order: "asc" is passed', async () => {
      const stamps = [
        '2026-04-30T12:04:00.000Z',
        '2026-04-30T12:00:00.000Z',
        '2026-04-30T12:02:00.000Z',
        '2026-04-30T12:01:00.000Z',
        '2026-04-30T12:03:00.000Z',
      ];
      for (let i = 0; i < stamps.length; i++) {
        await store.append(eventInput({ content: `msg-${i}`, timestamp: stamps[i]! }));
      }
      const all = (await store.query({ order: 'asc' })).events;
      expect(all.map((e) => e.timestamp)).toEqual([...stamps].sort());
    });
  });

  describe('id uniqueness', () => {
    it('produces 100 distinct ids across 100 appends', async () => {
      const ids = new Set<string>();
      for (let i = 0; i < 100; i++) {
        ids.add(await store.append(eventInput({ content: `c-${i}` })));
      }
      expect(ids.size).toBe(100);
    });
  });

  describe('count', () => {
    it('returns 0 on empty store', async () => {
      expect(await store.count()).toBe(0);
    });

    it('reflects appends accurately', async () => {
      for (let i = 0; i < 7; i++) {
        await store.append(eventInput());
      }
      expect(await store.count()).toBe(7);
    });
  });

  describe('source filter', () => {
    it('returns only events whose source exactly matches', async () => {
      await store.append(
        eventInput({ source: 'fs:cursor', timestamp: '2026-04-30T10:00:00.000Z' }),
      );
      await store.append(
        eventInput({ source: 'api:github', timestamp: '2026-04-30T10:01:00.000Z' }),
      );
      await store.append(
        eventInput({ source: 'fs:cursor', timestamp: '2026-04-30T10:02:00.000Z' }),
      );
      const cursor = (await store.query({ source: 'fs:cursor' })).events;
      expect(cursor).toHaveLength(2);
      expect(cursor.every((e) => e.source === 'fs:cursor')).toBe(true);
    });

    it('returns empty when no events match', async () => {
      await store.append(eventInput({ source: 'fs:cursor' }));
      expect((await store.query({ source: 'api:slack' })).events).toHaveLength(0);
    });
  });

  describe('time-range filter', () => {
    beforeEach(async () => {
      await store.append(eventInput({ timestamp: '2026-04-30T09:00:00.000Z', content: 'a' }));
      await store.append(eventInput({ timestamp: '2026-04-30T10:00:00.000Z', content: 'b' }));
      await store.append(eventInput({ timestamp: '2026-04-30T11:00:00.000Z', content: 'c' }));
      await store.append(eventInput({ timestamp: '2026-04-30T12:00:00.000Z', content: 'd' }));
    });

    it('since is inclusive', async () => {
      const r = (await store.query({ since: '2026-04-30T10:00:00.000Z', order: 'asc' })).events;
      expect(r.map((e) => e.content)).toEqual(['b', 'c', 'd']);
    });

    it('until is exclusive', async () => {
      const r = (await store.query({ until: '2026-04-30T11:00:00.000Z', order: 'asc' })).events;
      expect(r.map((e) => e.content)).toEqual(['a', 'b']);
    });

    it('combined since + until bounds [since, until)', async () => {
      const r = (await store.query({
        since: '2026-04-30T10:00:00.000Z',
        until: '2026-04-30T12:00:00.000Z',
        order: 'asc',
      })).events;
      expect(r.map((e) => e.content)).toEqual(['b', 'c']);
    });

    it('-07:00 query window returns the same atoms as the equivalent Z window', async () => {
      const zWindow = (await store.query({
        since: '2026-04-30T10:00:00.000Z',
        until: '2026-04-30T12:00:00.000Z',
        order: 'asc',
      })).events;
      const offsetWindow = (await store.query({
        since: '2026-04-30T03:00:00.000-07:00',
        until: '2026-04-30T05:00:00.000-07:00',
        order: 'asc',
      })).events;
      expect(offsetWindow.map((e) => e.id)).toEqual(zWindow.map((e) => e.id));
      expect(offsetWindow.map((e) => e.content)).toEqual(['b', 'c']);
    });

    it('+0900 offset query window works', async () => {
      const r = (await store.query({
        since: '2026-04-30T19:00:00+0900',
        until: '2026-04-30T21:00:00+0900',
        order: 'asc',
      })).events;
      expect(r.map((e) => e.content)).toEqual(['b', 'c']);
    });

    it('missing-milliseconds Z query window works', async () => {
      const r = (await store.query({
        since: '2026-04-30T10:00:00Z',
        until: '2026-04-30T12:00:00Z',
        order: 'asc',
      })).events;
      expect(r.map((e) => e.content)).toEqual(['b', 'c']);
    });

    it('naive query window is canonicalized as local time before comparing', async () => {
      await store.append(
        eventInput({
          source: 'fs:local',
          timestamp: new Date('2026-04-30T10:30:00').toISOString(),
          content: 'local-window',
        }),
      );
      const r = (await store.query({
        source: 'fs:local',
        since: '2026-04-30T10:00:00',
        until: '2026-04-30T11:00:00',
        order: 'asc',
      })).events;
      expect(r.map((e) => e.content)).toEqual(['local-window']);
    });

    it('invalid query timestamp throws', async () => {
      await expect(store.query({ since: 'not-a-date' })).rejects.toThrow(
        /invalid timestamp: not-a-date/,
      );
    });
  });

  describe('limit filter', () => {
    it('with default DESC order, caps result at limit and returns the newest N (021)', async () => {
      for (let i = 0; i < 10; i++) {
        await store.append(
          eventInput({ content: `${i}`, timestamp: `2026-04-30T12:0${i}:00.000Z` }),
        );
      }
      const r = (await store.query({ limit: 3 })).events;
      expect(r).toHaveLength(3);
      expect(r.map((e) => e.content)).toEqual(['9', '8', '7']);
    });

    it('with order: "asc", caps result at limit and returns the oldest N', async () => {
      for (let i = 0; i < 10; i++) {
        await store.append(
          eventInput({ content: `${i}`, timestamp: `2026-04-30T12:0${i}:00.000Z` }),
        );
      }
      const r = (await store.query({ limit: 3, order: 'asc' })).events;
      expect(r).toHaveLength(3);
      expect(r.map((e) => e.content)).toEqual(['0', '1', '2']);
    });

    it('returns all when limit exceeds total', async () => {
      for (let i = 0; i < 3; i++) await store.append(eventInput({ content: `${i}` }));
      expect((await store.query({ limit: 100 })).events).toHaveLength(3);
    });
  });

  describe('combined filters', () => {
    beforeEach(async () => {
      await store.append(
        eventInput({ source: 'fs:cursor', timestamp: '2026-04-30T09:00:00.000Z', content: 'cur1' }),
      );
      await store.append(
        eventInput({ source: 'api:github', timestamp: '2026-04-30T10:00:00.000Z', content: 'gh1' }),
      );
      await store.append(
        eventInput({ source: 'fs:cursor', timestamp: '2026-04-30T11:00:00.000Z', content: 'cur2' }),
      );
      await store.append(
        eventInput({ source: 'fs:cursor', timestamp: '2026-04-30T12:00:00.000Z', content: 'cur3' }),
      );
      await store.append(
        eventInput({ source: 'fs:cursor', timestamp: '2026-04-30T13:00:00.000Z', content: 'cur4' }),
      );
    });

    it('source + since + limit compose correctly under default DESC order (021)', async () => {
      const r = (await store.query({
        source: 'fs:cursor',
        since: '2026-04-30T10:30:00.000Z',
        limit: 2,
      })).events;
      expect(r.map((e) => e.content)).toEqual(['cur4', 'cur3']);
    });

    it('source + until rejects out-of-range matches', async () => {
      const r = (await store.query({
        source: 'fs:cursor',
        until: '2026-04-30T11:00:00.000Z',
      })).events;
      expect(r.map((e) => e.content)).toEqual(['cur1']);
    });
  });

  describe('close()', () => {
    it('is safe to call twice', () => {
      const s = new SqliteStorage(':memory:');
      s.close();
      expect(() => s.close()).not.toThrow();
    });
  });
});

describe('SqliteStorage durability', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-sqlite-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('write → close → reopen → identical readback', async () => {
    const dbPath = join(dir, 'echo.db');
    const a = new SqliteStorage(dbPath);
    const id1 = await a.append(
      eventInput({ source: 'api:github', content: 'one', metadata: { x: 1 } }),
    );
    const id2 = await a.append(
      eventInput({
        source: 'fs:cursor',
        content: 'two',
        timestamp: '2026-04-30T12:01:00.000Z',
      }),
    );
    a.close();

    const b = new SqliteStorage(dbPath);
    expect(await b.count()).toBe(2);
    const all = (await b.query()).events;
    const ids = all.map((e) => e.id);
    expect(new Set(ids)).toEqual(new Set([id1, id2]));
    const byContent = new Map(all.map((e) => [e.content, e]));
    expect(byContent.get('one')!.metadata).toEqual({ x: 1 });
    expect(byContent.get('two')!.source).toBe('fs:cursor');
    b.close();
  });
});

describe('migration runner', () => {
  it('starts at user_version 0 on a fresh DB and applies all packaged migrations', () => {
    const db = new Database(':memory:');
    expect(db.pragma('user_version', { simple: true })).toBe(0);
    const v = migrate(db, MIGRATIONS_DIR);
    expect(v).toBe(LATEST_SCHEMA_VERSION);
    expect(db.pragma('temp_store', { simple: true })).toBe(1);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION);
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type='table' AND name IN ('events', 'capture_checkpoints')
         ORDER BY name`,
      )
      .all() as { name: string }[];
    expect(tables.map((row) => row.name)).toEqual(['capture_checkpoints', 'events']);
    db.close();
  });

  it('is a no-op on a DB already at the latest version', () => {
    const db = new Database(':memory:');
    migrate(db, MIGRATIONS_DIR);
    const latest = migrate(db, MIGRATIONS_DIR);
    expect(latest).toBe(LATEST_SCHEMA_VERSION);
    expect(db.pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION);
    db.close();
  });

  it('upgrades the ledger 0.1.0-beta.11 leaves to one app column and one index', () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-source-app-migration-'));
    const dbPath = join(root, 'context.db');
    // Every historical source spelling, with and without a recorded app, and
    // metadata that is absent, not an object, or not JSON at all.
    const sources = [
      'fs:/Users/dev/.claude/projects/-x/s.jsonl',
      'fs:C:\\Users\\Dev\\.CLAUDE\\Projects\\x\\s.jsonl',
      'fs:/Users/dev/.codex/sessions/2026/01/01/rollout.jsonl',
      'fs:/home/.codex/sessions/nested/.claude/projects/a.jsonl',
      'fs:/Users/dev/Library/Application Support/Cursor/User/globalStorage/state.vscdb',
      'fs:/home/dev/.config/Cursor/User/globalStorage/state.vscdb',
      'fs:/data/relocated/sessions/a.jsonl',
      'fs:/Users/dev/.codex/history.jsonl',
      'fs:/Users/dev/.claude/todos/a.json',
      'fs:/Users/dev/.claude/projects-archive/a.jsonl',
      'fs:/Users/dev/Library/Application Support/Cursor Nightly/state.vscdb',
      'fs:/Users/dev/Cursor/User/globalStorage/state.vscdb.backup',
      'fs:/Users/dev/.claude/projects',
      'FS:/Users/dev/.claude/projects/-x/s.jsonl',
      '/Users/dev/.claude/projects/-x/s.jsonl',
      'git:/Users/dev/repo',
      'GIT:/Users/dev/repo',
      'api:granola',
      'api:granola-archive',
      'derived:granola-signals',
      'coord:channel',
      'app:com.example',
    ];
    const metadatas = [
      null,
      '{}',
      '{"source_app":"codex"}',
      '{"source_app":"a_new_provider"}',
      '{"source_app":7}',
      '{"source_app":null}',
      '{"nested":{"source_app":"codex"}}',
      '[]',
      'not json',
    ];
    try {
      const legacy = new Database(dbPath);
      legacy.function(
        'echo_normalize_path_like_source',
        { deterministic: true },
        (source: string) => normalizePathLikeSource(source),
      );
      for (const migration of MIGRATIONS.slice(0, 6)) {
        legacy.transaction(() => {
          legacy.exec(migration.sql);
          legacy.pragma(`user_version = ${migration.version}`);
        })();
      }
      const insert = legacy.prepare(
        `INSERT INTO events (id, source, source_key, timestamp, content, metadata)
         VALUES (?, ?, ?, '2026-04-30T12:00:00.000Z', 'row', ?)`,
      );
      for (const [s, source] of sources.entries()) {
        for (const [m, metadata] of metadatas.entries()) {
          insert.run(`row-${s}-${m}`, source, normalizePathLikeSource(source), metadata);
        }
      }
      legacy.close();

      new SqliteStorage(dbPath).close();
      const inspect = new Database(dbPath, { readonly: true });
      expect(inspect.pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION);
      const rows = inspect
        .prepare('SELECT source, metadata, source_app FROM events')
        .all() as { source: string; metadata: string | null; source_app: string | null }[];
      expect(rows).toHaveLength(sources.length * metadatas.length);
      for (const row of rows) {
        let metadata: unknown;
        try {
          metadata = row.metadata === null ? undefined : JSON.parse(row.metadata);
        } catch {
          metadata = undefined;
        }
        const expected = sourceAppOf({
          source: row.source,
          ...(typeof metadata === 'object' && metadata !== null && !Array.isArray(metadata)
            ? { metadata: metadata as Record<string, unknown> }
            : {}),
        });
        expect(row.source_app, `${row.source} ${row.metadata}`).toBe(expected ?? null);
      }
      expect(new Set(rows.map((row) => row.source_app))).toEqual(
        new Set([null, 'claude_code', 'codex', 'cursor', 'git', 'granola', 'a_new_provider']),
      );
      const columns = (inspect.pragma('table_xinfo(events)') as { name: string }[]).map(
        (column) => column.name,
      );
      expect(columns).toContain('source_app');
      expect(columns).not.toContain('source_family_mask');
      const indexes = inspect
        .prepare(
          `SELECT name FROM sqlite_master
            WHERE type = 'index' AND name LIKE 'idx_events_source_%'
            ORDER BY name`,
        )
        .pluck()
        .all();
      expect(indexes).toEqual([
        'idx_events_source_app_timestamp_id',
        'idx_events_source_key_timestamp_id',
        'idx_events_source_timestamp_id',
      ]);
      inspect.close();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when user_version is newer than the package schema', () => {
    const db = new Database(':memory:');
    db.exec('CREATE TABLE future_authority (value TEXT NOT NULL)');
    db.prepare('INSERT INTO future_authority (value) VALUES (?)').run('preserve');
    db.pragma('user_version = 999');

    expect(() => migrate(db, MIGRATIONS_DIR)).toThrow(
      new RegExp(`schema version 999 is newer than supported version ${LATEST_SCHEMA_VERSION}`),
    );
    expect(db.pragma('user_version', { simple: true })).toBe(999);
    expect(db.prepare('SELECT value FROM future_authority').pluck().get()).toBe('preserve');
    db.close();
  });
});

describe('SqliteStorage timestamp canonicalization migration (item 022 Bug A)', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-canon-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('canonicalizes new offset timestamps at the append seam', async () => {
    const dbPath = join(dir, 'echo.db');
    const a = new SqliteStorage(dbPath);
    await a.append({
      source: 'git:repo',
      timestamp: '2026-05-08T00:00:00.000-07:00', // = 2026-05-08T07:00:00.000Z
      content: 'commit-canonical',
    });
    const inWindow = (await a.query({
      since: '2026-05-08T05:00:00.000Z',
      until: '2026-05-08T09:00:00.000Z',
    })).events;
    expect(inWindow).toHaveLength(1);
    expect(inWindow[0]!.timestamp).toBe('2026-05-08T07:00:00.000Z');
    a.close();
  });

  it('canonicalizes a version-2 legacy ledger once during schema migration', async () => {
    const dbPath = join(dir, 'echo.db');
    const legacy = new Database(dbPath);
    legacy.exec(readFileSync(INITIAL_MIGRATION, 'utf8'));
    legacy.exec(readFileSync(CHECKPOINT_MIGRATION, 'utf8'));
    legacy.pragma('user_version = 2');
    legacy
      .prepare(
        `INSERT INTO events (id, source, timestamp, content)
         VALUES ('legacy-offset', 'git:repo', '2026-05-08T00:18:26.123-07:00', 'legacy')`,
      )
      .run();
    legacy.close();

    const b = new SqliteStorage(dbPath);
    const migrated = (await b.query({
      since: '2026-05-08T05:00:00.000Z',
      until: '2026-05-08T09:00:00.000Z',
    })).events;
    expect(migrated).toHaveLength(1);
    expect(migrated[0]!.timestamp).toBe('2026-05-08T07:18:26.123Z');
    b.close();

    const inspect = new Database(dbPath, { readonly: true });
    expect(inspect.pragma('user_version', { simple: true })).toBe(LATEST_SCHEMA_VERSION);
    expect(inspect.prepare('SELECT timestamp FROM events').pluck().get()).toBe(
      '2026-05-08T07:18:26.123Z',
    );
    inspect.close();
  });

  it('rolls back and leaves version 2 when a legacy timestamp is unparsable', () => {
    const dbPath = join(dir, 'invalid.db');
    const legacy = new Database(dbPath);
    legacy.exec(readFileSync(INITIAL_MIGRATION, 'utf8'));
    legacy.exec(readFileSync(CHECKPOINT_MIGRATION, 'utf8'));
    legacy.pragma('user_version = 2');
    legacy
      .prepare(
        `INSERT INTO events (id, source, timestamp, content)
         VALUES ('invalid', 'git:repo', 'not-a-timestamp', 'preserve')`,
      )
      .run();
    legacy.close();

    expect(() => new SqliteStorage(dbPath)).toThrow(/CHECK constraint failed/);
    const inspect = new Database(dbPath, { readonly: true });
    expect(inspect.pragma('user_version', { simple: true })).toBe(2);
    expect(inspect.prepare('SELECT timestamp FROM events').pluck().get()).toBe('not-a-timestamp');
    inspect.close();
  });
});

describe('SqliteStorage authority permissions', () => {
  const posixIt = process.platform === 'win32' ? it.skip : it;
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-private-db-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  posixIt('creates private database, directory, and live WAL/SHM authority', async () => {
    const authorityDir = join(dir, 'new', 'authority');
    const dbPath = join(authorityDir, 'context.db');
    const storage = new SqliteStorage(dbPath);
    await storage.append(eventInput());

    expect(statSync(authorityDir).mode & 0o777).toBe(0o700);
    expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    for (const suffix of ['-wal', '-shm']) {
      const sidecar = `${dbPath}${suffix}`;
      expect(existsSync(sidecar)).toBe(true);
      expect(statSync(sidecar).mode & 0o777).toBe(0o600);
    }
    storage.close();
  });

  posixIt('does not chmod a pre-existing caller-owned database', () => {
    const dbPath = join(dir, 'existing.db');
    new SqliteStorage(dbPath).close();
    chmodSync(dbPath, 0o640);

    const reopened = new SqliteStorage(dbPath);
    reopened.close();
    expect(statSync(dbPath).mode & 0o777).toBe(0o640);
  });
});

describe('SqliteStorage exclude_metadata_surface filter (item 022 Bug C)', () => {
  let store: SqliteStorage;

  beforeEach(() => {
    store = new SqliteStorage(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('excludes rows whose metadata.surface is in the exclusion list', async () => {
    await store.append({
      source: 'fs:/Users/zhen/.claude/projects/abc/s.jsonl',
      timestamp: '2026-05-08T10:00:00.000Z',
      content: 'turn-pair',
      metadata: { session_id: 'abc' },
    });
    await store.append({
      source: 'fs:/Users/zhen/file.txt',
      timestamp: '2026-05-08T10:01:00.000Z',
      content: '{"event_type":"change","path":"/x","mtime":"...","size":1}',
      metadata: { surface: 'fs', file_kind: 'cursor-workspace' },
    });
    await store.append({
      source: 'git:repo',
      timestamp: '2026-05-08T10:02:00.000Z',
      content: 'commit',
      metadata: { sha: 'abc' },
    });

    const all = (await store.query()).events;
    expect(all).toHaveLength(3);

    const filtered = (await store.query({ exclude_metadata_surface: ['fs'] })).events;
    expect(filtered).toHaveLength(2);
    expect(filtered.map((e) => e.content).sort()).toEqual(['commit', 'turn-pair']);
  });

  it('preserves the conversation-atom path: fs: source-prefix events without surface=fs are kept', async () => {
    await store.append({
      source: 'fs:/Users/zhen/.claude/projects/abc/s.jsonl',
      timestamp: '2026-05-08T10:00:00.000Z',
      content: 'USER: ...\n\nASSISTANT: ...',
      metadata: { session_id: 'abc', repo_root: '/repo' },
    });
    const r = (await store.query({ exclude_metadata_surface: ['fs'] })).events;
    expect(r).toHaveLength(1);
  });

  it('empty exclusion list is a no-op', async () => {
    await store.append({
      source: 'fs:test',
      timestamp: '2026-05-08T10:00:00.000Z',
      content: 'x',
      metadata: { surface: 'fs' },
    });
    expect((await store.query({ exclude_metadata_surface: [] })).events).toHaveLength(1);
  });
});

describe('SqliteStorage composite-key ordering + cursor pagination (item 025)', () => {
  let store: SqliteStorage;

  beforeEach(() => {
    store = new SqliteStorage(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  async function seedSameMs(ts: string, count: number): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(
        await store.append({
          source: 'fs:test',
          timestamp: ts,
          content: `c-${i}`,
        }),
      );
    }
    return ids;
  }

  it('query({}) on same-ms-tied rows returns deterministic id-DESC order across 10 runs', async () => {
    const ts = '2026-05-08T12:00:00.000Z';
    await seedSameMs(ts, 5);
    const baseline = ((await store.query({})).events).map((e) => e.id);
    expect(baseline).toHaveLength(5);
    expect(baseline).toEqual([...baseline].sort().reverse());
    for (let i = 0; i < 10; i++) {
      const next = ((await store.query({})).events).map((e) => e.id);
      expect(next).toEqual(baseline);
    }
  });

  it('query({order: "asc"}) on same-ms-tied rows returns deterministic id-ASC order', async () => {
    const ts = '2026-05-08T12:00:00.000Z';
    await seedSameMs(ts, 5);
    const r = ((await store.query({ order: 'asc' })).events).map((e) => e.id);
    expect(r).toEqual([...r].sort());
  });

  it('cursor: returns rows strictly past (timestamp, id) in the query\'s order', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      ids.push(
        await store.append({
          source: 'fs:test',
          timestamp: `2026-05-08T12:0${i}:00.000Z`,
          content: `c-${i}`,
        }),
      );
    }
    const cursor = { timestamp: '2026-05-08T12:03:00.000Z', id: ids[3]! };
    const older = await store.query({ cursor });
    expect(older.events.map((e) => e.content)).toEqual(['c-2', 'c-1', 'c-0']);
    expect(older.next).toBeNull();
    const newer = await store.query({ cursor, order: 'asc' });
    expect(newer.events.map((e) => e.content)).toEqual(['c-4']);
    expect(newer.next).toBeNull();
  });
});
