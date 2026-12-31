import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  STORAGE_DEFAULT_ROW_LIMIT,
  STORAGE_DESCRIPTOR_ID_BYTES,
  STORAGE_DESCRIPTOR_SOURCE_BYTES,
  STORAGE_DESCRIPTOR_TIMESTAMP_BYTES,
  STORAGE_GET_BY_IDS_MAX_IDS,
  STORAGE_MAX_ROW_LIMIT,
  STORAGE_MAX_SCANNED_ROWS,
  STORAGE_PAYLOAD_PAGE_BYTES,
  STORAGE_QUERY_STORED_BYTES,
  type StorageSelectPageObservation,
} from '../../src/storage/budgets.js';
import type { CaptureEvent, QueryFilter } from '../../src/storage/interface.js';
import { normalizePathLikeSource } from '../../src/storage/source-match.js';
import { buildEventScan, SqliteStorage } from '../../src/storage/sqlite.js';
import { allEvents } from '../fixtures/storage.js';

function timestampAt(second: number): string {
  return new Date(Date.UTC(2026, 0, 1) + second * 1_000).toISOString();
}

/** A storage that records what each read inspected and what it loaded. */
function observed(path: string): {
  storage: SqliteStorage;
  inspected: () => number;
  loaded: () => StorageSelectPageObservation[];
  reset: () => void;
} {
  const observations: StorageSelectPageObservation[] = [];
  const storage = new SqliteStorage(path, {
    onSelectPage: (observation) => observations.push(observation),
  });
  return {
    storage,
    inspected: () =>
      observations
        .filter((item) => item.phase === 'descriptor')
        .reduce((rows, item) => rows + item.rows, 0),
    loaded: () => observations.filter((item) => item.phase === 'payload'),
    reset: () => {
      observations.length = 0;
    },
  };
}

function storedBytes(event: CaptureEvent): number {
  return (
    Buffer.byteLength(event.id) +
    Buffer.byteLength(event.source) +
    Buffer.byteLength(event.timestamp) +
    Buffer.byteLength(event.content) +
    (event.metadata === undefined ? 0 : Buffer.byteLength(JSON.stringify(event.metadata)))
  );
}

describe('SqliteStorage hard read budgets', () => {
  let dir: string;
  let dbPath: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'echo-storage-budget-'));
    dbPath = join(dir, 'context.db');
    new SqliteStorage(dbPath).close();

    const db = new Database(dbPath);
    const insert = db.prepare(
      `INSERT INTO events (id, source, source_key, timestamp, content, metadata)
       VALUES (@id, @source, @source_key, @timestamp, @content, @metadata)`,
    );
    const seed = db.transaction(() => {
      insert.run({
        id: 'wanted',
        source: 'fs:/wanted/session.jsonl',
        source_key: normalizePathLikeSource('fs:/wanted/session.jsonl'),
        timestamp: timestampAt(0),
        content: 'wanted',
        metadata: JSON.stringify({ composer_id: 'wanted' }),
      });
      insert.run({
        id: 'codex-wanted',
        source: 'fs:/benchmark-home/.codex/sessions/wanted.jsonl',
        source_key: normalizePathLikeSource('fs:/benchmark-home/.codex/sessions/wanted.jsonl'),
        timestamp: timestampAt(0),
        content: 'codex wanted',
        metadata: JSON.stringify({ composer_id: 'codex-wanted' }),
      });
      insert.run({
        id: 'other-home-codex',
        source: 'fs:/other-home/.codex/sessions/newer.jsonl',
        source_key: normalizePathLikeSource('fs:/other-home/.codex/sessions/newer.jsonl'),
        timestamp: timestampAt(STORAGE_MAX_SCANNED_ROWS + 1),
        content: 'same family, wrong prefix',
        metadata: JSON.stringify({ composer_id: 'other-home' }),
      });
      for (let i = 1; i <= STORAGE_MAX_SCANNED_ROWS; i += 1) {
        const source = `fs:/other/session-${i}.jsonl`;
        insert.run({
          id: `noise-${i.toString().padStart(5, '0')}`,
          source,
          source_key: normalizePathLikeSource(source),
          timestamp: timestampAt(i),
          content: 'noise',
          metadata: JSON.stringify({ surface: 'fs', composer_id: 'noise' }),
        });
      }
    });
    seed();
    db.close();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('applies a finite default and hard maximum row cap to a page', async () => {
    const storage = new SqliteStorage(dbPath);
    const byDefault = await storage.query();
    expect(byDefault.events).toHaveLength(STORAGE_DEFAULT_ROW_LIMIT);
    expect(byDefault.next).toEqual({
      timestamp: byDefault.events.at(-1)!.timestamp,
      id: byDefault.events.at(-1)!.id,
    });
    expect((await storage.query({ limit: Number.MAX_SAFE_INTEGER })).events).toHaveLength(
      STORAGE_MAX_ROW_LIMIT,
    );
    expect(await storage.query({ limit: 0 })).toEqual({ events: [], next: null });
    storage.close();
  });

  it('uses the normalized exact-source index to reach a sparse old path directly', async () => {
    const { storage, inspected } = observed(dbPath);
    const page = await storage.query({ source: 'fs:\\wanted\\session.jsonl', limit: 1 });
    expect(page.events.map((row) => row.id)).toEqual(['wanted']);
    expect(inspected()).toBe(1);
    storage.close();
  });

  it('ends a sparse source-prefix scan at the scan budget with a cursor to read on from', async () => {
    const { storage, inspected, loaded } = observed(dbPath);
    const first = await storage.query({ source_prefix: 'fs:/wanted', limit: 1 });
    expect(first.events).toEqual([]);
    expect(first.next).not.toBeNull();
    expect(inspected()).toBe(STORAGE_MAX_SCANNED_ROWS);
    expect(loaded()).toHaveLength(0);

    const resumed = await storage.query({
      source_prefix: 'fs:/wanted',
      cursor: first.next!,
      limit: 1,
    });
    expect(resumed.events.map((row) => row.id)).toEqual(['wanted']);
    storage.close();
  });

  it('uses the app index to reach a sparse old app directly', async () => {
    const { storage, inspected, loaded } = observed(dbPath);
    const page = await storage.query({
      source_app: 'codex',
      source_prefix: 'fs:/benchmark-home/.codex/sessions',
      limit: 1,
    });
    expect(page.events.map((row) => row.id)).toEqual(['codex-wanted']);
    expect(inspected()).toBe(2);
    expect(loaded()).toHaveLength(1);
    storage.close();
  });

  it('uses the app index to prove an app is absent', async () => {
    const { storage, inspected, loaded } = observed(dbPath);
    expect(await storage.query({ source_app: 'granola', limit: 1 })).toEqual({
      events: [],
      next: null,
    });
    expect(inspected()).toBe(0);
    expect(loaded()).toHaveLength(0);
    storage.close();
  });

  it('steps every query in index order, never sorting the rows it might return', () => {
    const db = new Database(dbPath, { readonly: true });
    db.function('echo_path_equals_or_descends_from', { varargs: true }, () => 0);
    const cursor = { timestamp: timestampAt(10), id: 'noise-00010' };
    const shapes: Array<[QueryFilter, RegExp]> = [
      [{}, /idx_events_timestamp_id/],
      [{ order: 'asc', cursor }, /idx_events_timestamp_id/],
      [{ since: timestampAt(1), until: timestampAt(9), cursor }, /idx_events_timestamp_id/],
      [{ source: 'fs:/wanted/session.jsonl', cursor }, /idx_events_source_key_timestamp_id/],
      [{ source: 'fs:/wanted/session.jsonl', order: 'asc' }, /idx_events_source_key_timestamp_id/],
      [{ source: 'git:repo', cursor }, /idx_events_source_timestamp_id/],
      [{ source_app: 'codex', cursor }, /idx_events_source_app_timestamp_id/],
      [{ source_app: 'codex', order: 'asc', since: timestampAt(1) }, /idx_events_source_app_timestamp_id/],
      [{ source_prefix: 'fs:/wanted', project_key: 'local:workspace:/wanted' }, /idx_events_timestamp_id/],
      [
        { metadata_match: { session_id: 's' }, exclude_metadata_surface: ['fs'], exclude_capture_fragments: true },
        /idx_events_timestamp_id/,
      ],
    ];
    for (const [filter, index] of shapes) {
      const scan = buildEventScan(filter);
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${scan.sql}`).all(scan.params) as Array<{ detail: string }>
      )
        .map((row) => row.detail)
        .join('\n');
      expect(plan, JSON.stringify(filter)).toMatch(index);
      expect(plan, JSON.stringify(filter)).not.toMatch(/TEMP B-TREE/);
    }
    db.close();
  });

  it('seeks to the cursor, so a page deep in a time range steps no row before it', () => {
    const db = new Database(dbPath, { readonly: true });
    const cursor = { timestamp: timestampAt(5_000), id: 'noise-05000' };
    const range = { since: timestampAt(1), until: timestampAt(8_000) };
    // SQLite seeks on one bound a side. Given the range's bound and the
    // cursor on the same side it took the range's, and stepped over every row
    // between the two, on every page, uncounted.
    const shapes: QueryFilter[] = [
      { cursor, ...range },
      { cursor, ...range, order: 'asc' },
      { cursor, until: range.until },
      { cursor, since: range.since, order: 'asc' },
      { cursor, ...range, source_app: 'codex' },
      { cursor, ...range, source: 'git:repo', order: 'asc' },
      { cursor, ...range, source: 'fs:/wanted/session.jsonl' },
    ];
    for (const filter of shapes) {
      const scan = buildEventScan(filter);
      const plan = (
        db.prepare(`EXPLAIN QUERY PLAN ${scan.sql}`).all(scan.params) as Array<{ detail: string }>
      )
        .map((row) => row.detail)
        .join('\n');
      expect(plan, JSON.stringify(filter)).toMatch(
        filter.order === 'asc' ? /\(timestamp,id\)>\(\?,\?\)/ : /\(timestamp,id\)<\(\?,\?\)/,
      );
    }
    db.close();
  });

  it.each(['desc', 'asc'] as const)(
    'pages a time range (%s) to exactly its rows, wherever the cursor it is given lies',
    async (order) => {
      const storage = new SqliteStorage(':memory:');
      const ids: string[] = [];
      for (let second = 0; second < 10; second += 1) {
        ids.push(await storage.append({ source: 'git:range', timestamp: timestampAt(second), content: `${second}` }));
      }
      const filter: QueryFilter = { order, since: timestampAt(2), until: timestampAt(8), limit: 2 };
      const inRange = order === 'asc' ? ids.slice(2, 8) : ids.slice(2, 8).reverse();
      expect((await allEvents(storage, filter)).map((event) => event.id)).toEqual(inRange);

      const at = (second: number): QueryFilter['cursor'] => ({ timestamp: timestampAt(second), id: ids[second]! });
      const from = async (second: number): Promise<string[]> =>
        (await allEvents(storage, { ...filter, cursor: at(second) })).map((event) => event.id);
      // Before the range in the query's order: the whole range.
      expect(await from(order === 'asc' ? 0 : 9)).toEqual(inRange);
      // On the range's own edge, inside it, and past its far end.
      expect(await from(order === 'asc' ? 2 : 8)).toEqual(order === 'asc' ? inRange.slice(1) : inRange);
      expect(await from(5)).toEqual(order === 'asc' ? ids.slice(6, 8) : ids.slice(2, 5).reverse());
      expect(await from(order === 'asc' ? 9 : 0)).toEqual([]);
      storage.close();
    },
  );

  it('stops scanning when a page is full', async () => {
    const { storage, inspected } = observed(dbPath);
    // The newest row is the only one of its kind: finding the next would
    // inspect every other row.
    const page = await storage.query({ metadata_match: { composer_id: 'other-home' }, limit: 1 });
    expect(page.events.map((row) => row.id)).toEqual(['other-home-codex']);
    expect(page.next).toEqual({ timestamp: page.events[0]!.timestamp, id: 'other-home-codex' });
    expect(inspected()).toBe(1);
    storage.close();
  });

  it('ends a sparse metadata scan at the scan budget, and says when the range itself ends', async () => {
    const { storage, inspected, loaded, reset } = observed(dbPath);
    const filter: QueryFilter = {
      metadata_match: { composer_id: 'wanted' },
      exclude_metadata_surface: ['fs'],
      limit: 1,
    };
    const first = await storage.query(filter);
    expect(first.events).toEqual([]);
    expect(first.next).not.toBeNull();
    expect(inspected()).toBe(STORAGE_MAX_SCANNED_ROWS);
    expect(loaded()).toHaveLength(0);

    const resumed = await storage.query({ ...filter, cursor: first.next! });
    expect(resumed.events.map((row) => row.id)).toEqual(['wanted']);

    // 8,195 rows, none matching: one full scan budget, then the three left.
    reset();
    const none: QueryFilter = { metadata_match: { composer_id: 'nobody' } };
    const budget = await storage.query(none);
    expect(budget).toMatchObject({ events: [] });
    expect(budget.next).not.toBeNull();
    expect(await storage.query({ ...none, cursor: budget.next! })).toEqual({ events: [], next: null });
    expect(inspected()).toBe(STORAGE_MAX_SCANNED_ROWS + 3);
    storage.close();
  });

  it('rejects an oversized append without creating a durable poison row', async () => {
    const storage = new SqliteStorage(':memory:');
    await expect(
      storage.append({
        source: 'git:repo',
        timestamp: timestampAt(0),
        content: 'x'.repeat(STORAGE_PAYLOAD_PAGE_BYTES),
      }),
    ).rejects.toMatchObject({ code: 'event_too_large', operation: 'append' });
    expect(await storage.count()).toBe(0);
    storage.close();
  });

  it('rejects oversized descriptor inputs before append/query/getByIds work', async () => {
    const observations: StorageSelectPageObservation[] = [];
    const storage = new SqliteStorage(':memory:', {
      onSelectPage: (observation) => observations.push(observation),
    });
    await expect(
      storage.append({
        source: 's'.repeat(STORAGE_DESCRIPTOR_SOURCE_BYTES + 1),
        timestamp: timestampAt(0),
        content: 'never stored',
      }),
    ).rejects.toMatchObject({
      code: 'descriptor_field_too_large',
      operation: 'append',
      field: 'source',
    });
    await expect(
      storage.append({
        source: 'git:repo',
        timestamp: 't'.repeat(STORAGE_DESCRIPTOR_TIMESTAMP_BYTES + 1),
        content: 'never stored',
      }),
    ).rejects.toMatchObject({
      code: 'descriptor_field_too_large',
      operation: 'append',
      field: 'timestamp',
    });
    await expect(
      storage.query({ source_prefix: 's'.repeat(STORAGE_DESCRIPTOR_SOURCE_BYTES + 1) }),
    ).rejects.toMatchObject({
      code: 'descriptor_field_too_large',
      operation: 'query',
      field: 'source',
    });
    await expect(
      storage.getByIds(['i'.repeat(STORAGE_DESCRIPTOR_ID_BYTES + 1)]),
    ).rejects.toMatchObject({
      code: 'descriptor_field_too_large',
      operation: 'getByIds',
      field: 'id',
    });
    await expect(
      storage.query({ cursor: { timestamp: timestampAt(0), id: 'i'.repeat(STORAGE_DESCRIPTOR_ID_BYTES + 1) } }),
    ).rejects.toMatchObject({
      code: 'descriptor_field_too_large',
      operation: 'query',
      field: 'id',
    });
    expect(await storage.count()).toBe(0);
    expect(observations).toHaveLength(0);
    storage.close();
  });

  it.each([
    {
      field: 'id',
      id: 'i'.repeat(STORAGE_DESCRIPTOR_ID_BYTES + 1),
      source: 'git:legacy',
      timestamp: timestampAt(0),
    },
    {
      field: 'source',
      id: 'legacy-source',
      source: 's'.repeat(STORAGE_DESCRIPTOR_SOURCE_BYTES + 1),
      timestamp: timestampAt(0),
    },
    {
      field: 'timestamp',
      id: 'legacy-timestamp',
      source: 'git:legacy',
      timestamp: 'z'.repeat(STORAGE_DESCRIPTOR_TIMESTAMP_BYTES + 1),
    },
  ] as const)(
    'refuses a legacy oversized $field without loading the row',
    async ({ field, id, source, timestamp }) => {
      const poisonPath = join(dir, `legacy-${field}-descriptor.db`);
      new SqliteStorage(poisonPath).close();
      const db = new Database(poisonPath);
      db.prepare(
        `INSERT INTO events (id, source, timestamp, content)
         VALUES (?, ?, ?, 'must stay native')`,
      ).run(id, source, timestamp);
      db.close();

      const { storage, loaded } = observed(poisonPath);
      await expect(storage.query({ limit: 1 })).rejects.toMatchObject({
        code: 'descriptor_field_too_large',
        operation: 'query',
        field,
      });
      if (field !== 'id') {
        await expect(storage.getByIds([id])).rejects.toMatchObject({
          code: 'descriptor_field_too_large',
          operation: 'getByIds',
          field,
        });
      }
      expect(loaded()).toHaveLength(0);
      storage.close();
    },
  );

  it('fails migration before a huge legacy source reaches the normalizer', () => {
    const poisonPath = join(dir, 'legacy-v4-huge-source.db');
    const db = new Database(poisonPath);
    db.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata TEXT,
        embedding BLOB
      );
      PRAGMA user_version = 4;
    `);
    db.prepare(
      `INSERT INTO events (id, source, timestamp, content) VALUES (?, ?, ?, 'poison')`,
    ).run('legacy', 's'.repeat(STORAGE_DESCRIPTOR_SOURCE_BYTES + 1), timestampAt(0));
    db.close();

    expect(() => new SqliteStorage(poisonPath)).toThrow(/CHECK constraint failed/);
    const unchanged = new Database(poisonPath);
    expect(unchanged.pragma('user_version', { simple: true })).toBe(4);
    unchanged.close();
  });

  it('fails the source-family migration before an oversized v5 descriptor is classified', () => {
    const poisonPath = join(dir, 'legacy-v5-huge-source.db');
    const db = new Database(poisonPath);
    db.exec(`
      CREATE TABLE events (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        content TEXT NOT NULL,
        metadata TEXT,
        embedding BLOB,
        source_key TEXT
      );
      PRAGMA user_version = 5;
    `);
    db.prepare(
      `INSERT INTO events (id, source, timestamp, content) VALUES (?, ?, ?, 'poison')`,
    ).run('legacy', 's'.repeat(STORAGE_DESCRIPTOR_SOURCE_BYTES + 1), timestampAt(0));
    db.close();

    expect(() => new SqliteStorage(poisonPath)).toThrow(/CHECK constraint failed/);
    const unchanged = new Database(poisonPath);
    expect(unchanged.pragma('user_version', { simple: true })).toBe(5);
    const columns = unchanged.pragma('table_xinfo(events)') as Array<{ name: string }>;
    expect(columns.some((column) => column.name === 'source_family_mask')).toBe(false);
    unchanged.close();
  });

  it('refuses a stored event over the event budget in a query and in a fetch by id, without loading it', async () => {
    const poisonPath = join(dir, 'legacy-poison.db');
    new SqliteStorage(poisonPath).close();
    const db = new Database(poisonPath);
    db.prepare(
      `INSERT INTO events (id, source, timestamp, content)
       VALUES ('poison', 'git:poison', ?, ?)`,
    ).run(timestampAt(0), 'x'.repeat(STORAGE_PAYLOAD_PAGE_BYTES + 1));
    db.close();
    const { storage, loaded } = observed(poisonPath);
    await expect(storage.query({ source: 'git:poison', limit: 1 })).rejects.toMatchObject({
      code: 'event_too_large',
      operation: 'query',
    });
    await expect(storage.getByIds(['poison'])).rejects.toMatchObject({
      code: 'event_too_large',
      operation: 'getByIds',
    });
    expect(loaded()).toHaveLength(0);
    storage.close();
  });

  it('refuses a stored event whose metadata is over the event budget without reading the metadata', async () => {
    const poisonPath = join(dir, 'legacy-poison-metadata.db');
    new SqliteStorage(poisonPath).close();
    const db = new Database(poisonPath);
    db.prepare(
      `INSERT INTO events (id, source, timestamp, content, metadata)
       VALUES ('poison', 'git:poison', ?, 'small', ?)`,
    ).run(
      timestampAt(0),
      JSON.stringify({ surface: 'fs', padding: 'x'.repeat(STORAGE_PAYLOAD_PAGE_BYTES) }),
    );
    db.close();
    const { storage, loaded } = observed(poisonPath);
    // A filter that reads metadata would have to read all of it to say the
    // row does not match, so the row is refused before the filter sees it.
    for (const filter of [
      { exclude_metadata_surface: ['fs'] },
      { metadata_match: { session_id: 'none' } },
      { exclude_capture_fragments: true, headers_only: true },
      { project_key: 'local:workspace:/elsewhere' },
    ] satisfies QueryFilter[]) {
      await expect(storage.query(filter), JSON.stringify(filter)).rejects.toMatchObject({
        code: 'event_too_large',
        operation: 'query',
      });
    }
    expect(loaded()).toHaveLength(0);
    storage.close();
  });

  describe('events that together exceed a page', () => {
    // Eight events of exactly the event budget fill a page to its last byte.
    const source = 'git:large';
    const idBytes = 36;
    const content = 'x'.repeat(
      STORAGE_PAYLOAD_PAGE_BYTES - idBytes - source.length - timestampAt(0).length,
    );
    let storage: SqliteStorage;
    let loaded: () => StorageSelectPageObservation[];
    let reset: () => void;
    const ids: string[] = [];

    beforeAll(async () => {
      ({ storage, loaded, reset } = observed(':memory:'));
      for (let i = 0; i < 9; i += 1) {
        ids.push(await storage.append({ source, timestamp: timestampAt(i), content }));
      }
    });
    afterAll(() => storage.close());

    it.each(['desc', 'asc'] as const)(
      'a %s page holds what fits its byte budget and the next page has the rest',
      async (order) => {
        reset();
        const expected = order === 'asc' ? ids : [...ids].reverse();
        const first = await storage.query({ order, limit: 9 });
        expect(first.events.map((event) => event.id)).toEqual(expected.slice(0, 8));
        expect(first.events.reduce((bytes, event) => bytes + storedBytes(event), 0)).toBe(
          STORAGE_QUERY_STORED_BYTES,
        );
        expect(first.next).toEqual({ timestamp: first.events[7]!.timestamp, id: expected[7] });

        const rest = await storage.query({ order, limit: 9, cursor: first.next! });
        expect(rest.events.map((event) => event.id)).toEqual(expected.slice(8));
        expect(rest.next).toBeNull();
        for (const page of loaded()) {
          expect(page.stored_bytes).toBeLessThanOrEqual(STORAGE_QUERY_STORED_BYTES);
        }
      },
    );

    it('a fetch by id returns what fits its byte budget and says which ids remain', async () => {
      reset();
      const request = [ids[3]!, 'missing', ids[3]!, ...ids, ids[0]!];
      const first = await storage.getByIds(request);
      // ids[3] is read once however often it is asked for, so eight distinct
      // events fit: ids[3] and ids[0..7].
      expect(first.events.map((event) => event.id)).toEqual([ids[3], ids[3], ...ids.slice(0, 8)]);
      expect(first.remaining).toEqual([ids[8], ids[0]]);
      const rest = await storage.getByIds(first.remaining);
      expect(rest.events.map((event) => event.id)).toEqual([ids[8], ids[0]]);
      expect(rest.remaining).toEqual([]);
      for (const page of loaded()) {
        expect(page.stored_bytes).toBeLessThanOrEqual(STORAGE_QUERY_STORED_BYTES);
      }
    });
  });

  it.each(['desc', 'asc'] as const)(
    'pages every matching row exactly once (%s), through shared timestamps, large rows and rows stored between pages',
    async (order) => {
      const storage = new SqliteStorage(':memory:');
      const large = 'x'.repeat(3 * 1024 * 1024);
      const stored: Array<{ id: string; timestamp: string }> = [];
      const add = async (second: number, kind: string, content = 'small'): Promise<void> => {
        const timestamp = timestampAt(second);
        const id = await storage.append({
          source: 'git:paged',
          timestamp,
          content,
          metadata: { session_id: kind },
        });
        if (kind === 'wanted') stored.push({ id, timestamp });
      };
      // Three timestamps of 120 rows each; a third of the rows match, and
      // thirty of those are large enough that eleven fill a page.
      for (let n = 0; n < 360; n += 1) {
        const wanted = n % 3 === 0;
        await add(Math.floor(n / 120), wanted ? 'wanted' : 'other', wanted && n % 36 === 0 ? large : 'small');
      }
      const inOrder = (): string[] =>
        [...stored]
          .sort((a, b) => {
            const byTime = a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0;
            const byId = a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
            return (byTime !== 0 ? byTime : byId) * (order === 'asc' ? 1 : -1);
          })
          .map((row) => row.id);
      const before = inOrder();

      const filter: QueryFilter = { order, limit: 7, metadata_match: { session_id: 'wanted' } };
      const seen: string[] = [];
      let pages = 0;
      let cursor: QueryFilter['cursor'];
      for (;;) {
        const page = await storage.query(cursor === undefined ? filter : { ...filter, cursor });
        expect(page.events.length).toBeLessThanOrEqual(7);
        expect(page.events.reduce((bytes, event) => bytes + storedBytes(event), 0)).toBeLessThanOrEqual(
          STORAGE_QUERY_STORED_BYTES,
        );
        seen.push(...page.events.map((event) => event.id));
        pages += 1;
        if (pages === 3) {
          // Stored between pages: one row behind the cursor, one at the
          // cursor's own timestamp, one ahead of everything read so far.
          await add(order === 'asc' ? -1 : 3, 'wanted');
          await add(order === 'asc' ? 0 : 2, 'wanted');
          await add(order === 'asc' ? 3 : -1, 'wanted');
        }
        if (page.next === null) break;
        cursor = page.next;
      }

      const [behind, tied, ahead] = stored.slice(-3).map((row) => row.id);
      expect(new Set(seen).size).toBe(seen.length);
      expect(seen.filter((id) => id !== tied && id !== ahead)).toEqual(before);
      expect(seen.at(-1)).toBe(ahead);
      expect(seen).not.toContain(behind);
      expect((await allEvents(storage, filter)).map((event) => event.id)).toEqual(inOrder());
      storage.close();
    },
  );

  it('returns ids, sources and times without reading a row when asked for headers only', async () => {
    const { storage, inspected, loaded } = observed(':memory:');
    const kinds = ['original', 'inherited', undefined, 7];
    const ids: string[] = [];
    for (const [second, observation_kind] of kinds.entries()) {
      ids.push(
        await storage.append({
          source: 'git:headers',
          timestamp: timestampAt(second),
          content: 'x'.repeat(1_024),
          metadata: { ...(observation_kind !== undefined ? { observation_kind } : {}) },
        }),
      );
    }

    const page = await storage.query({ headers_only: true, order: 'asc' });
    expect(page.events).toEqual(
      ids.map((id, second) => ({
        id,
        source: 'git:headers',
        timestamp: timestampAt(second),
        content: '',
      })),
    );
    expect(inspected()).toBe(4);
    expect(loaded()).toHaveLength(0);

    // Only a row marked as a copy is left out.
    const own = await storage.query({ exclude_inherited_copies: true, order: 'asc' });
    expect(own.events.map((event) => event.id)).toEqual([ids[0], ids[2], ids[3]]);
    storage.close();
  });

  it('rejects oversized getByIds input before reading anything', async () => {
    const { storage, inspected } = observed(':memory:');
    await expect(
      storage.getByIds(Array.from({ length: STORAGE_GET_BY_IDS_MAX_IDS + 1 }, (_, i) => `${i}`)),
    ).rejects.toThrow(/at most 100 ids/);
    expect(inspected()).toBe(0);
    storage.close();
  });
});
