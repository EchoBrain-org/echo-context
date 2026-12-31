import { afterEach, describe, expect, it, vi } from 'vitest';
import { homedir, tmpdir } from 'node:os';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  SEARCH_MANIFEST_MAX_PAGES,
  SEARCH_SCAN_PAGE_ROWS,
  searchMemories,
} from '../../src/mcp/tools/search-memories.js';
import {
  GRANOLA_SIGNAL_INDEX_SOURCE,
  GRANOLA_SIGNAL_SOURCE,
} from '../../src/mcp/util/granola-signal-runs.js';
import { TestStorage } from '../fixtures/storage.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import {
  STORAGE_MAX_SCANNED_ROWS,
  STORAGE_PAYLOAD_PAGE_BYTES,
} from '../../src/storage/budgets.js';

function timestampForRank(rank: number): string {
  return new Date(Date.UTC(2026, 0, 2, 0, 0, 0) - rank * 1_000).toISOString();
}

async function seedByteBoundaryPage(storage: TestStorage): Promise<{
  ids: string[];
  needleId: string;
}> {
  const ids: string[] = [];
  // Four individually-admissible rows of noise, about 16 MiB, ahead of one small match.
  const largeNoise = 'x'.repeat(STORAGE_PAYLOAD_PAGE_BYTES - 1_024);
  for (let rank = 0; rank < 4; rank += 1) {
    ids.push(
      await storage.append({
        source: 'git:/repo',
        timestamp: timestampForRank(rank),
        content: largeNoise,
      }),
    );
  }
  const needleId = await storage.append({
    source: 'git:/repo',
    timestamp: timestampForRank(4),
    content: `needle-after-byte-boundary-${'y'.repeat(8 * 1_024)}`,
  });
  ids.push(needleId);
  return { ids, needleId };
}

describe('search_memories bounded storage scan', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('finds a sparse match through keyset pages and gives every storage read a row limit', async () => {
    const storage = new TestStorage();
    for (let rank = 0; rank < 300; rank += 1) {
      await storage.append({
        source: `fs:${homedir()}/.codex/sessions/session.jsonl`,
        timestamp: timestampForRank(rank),
        content: rank === 200 ? 'the sparse needle' : `noise-${rank}`,
      });
    }
    const query = vi.spyOn(storage, 'query');

    const result = await searchMemories(storage, { query: 'needle', limit: 1 });

    expect(result.matches.map((match) => match.content)).toEqual(['the sparse needle']);
    expect(query.mock.calls.length).toBeGreaterThan(1);
    for (const [filter] of query.mock.calls) {
      expect(filter?.limit).toBe(SEARCH_SCAN_PAGE_ROWS);
    }
    expect(query.mock.calls[1]![0]?.cursor).toBeDefined();
  });

  it('scans a long range to its end in one call, one row-limited page at a time', async () => {
    const storage = new TestStorage();
    const fullPages = 20;
    const total = SEARCH_SCAN_PAGE_ROWS * fullPages + 25;
    for (let rank = 0; rank < total; rank += 1) {
      await storage.append({
        source: 'git:/repo',
        timestamp: timestampForRank(rank),
        content: rank === total - 1 ? 'the oldest needle' : `non-match-${rank}`,
      });
    }
    const query = vi.spyOn(storage, 'query');

    const found = await searchMemories(storage, { query: 'needle', limit: 10 });

    expect(found.matches.map((match) => match.content)).toEqual(['the oldest needle']);
    expect(found.next_cursor).toBeNull();
    expect(found.warnings).toEqual([]);
    expect(query).toHaveBeenCalledTimes(fullPages + 1);
    expect(query.mock.calls.every(([filter]) => filter?.limit === SEARCH_SCAN_PAGE_ROWS)).toBe(true);

    const absent = await searchMemories(storage, { query: 'absent', limit: 10 });
    expect(absent.matches).toEqual([]);
    expect(absent.next_cursor).toBeNull();
    expect(absent.warnings).toEqual([]);
  });

  it('reads the same pages and keeps one result of matches, however large the limit', async () => {
    const storage = new TestStorage();
    for (let rank = 0; rank < SEARCH_SCAN_PAGE_ROWS * 4; rank += 1) {
      await storage.append({
        source: 'git:/repo',
        timestamp: timestampForRank(rank),
        content: `needle-${rank}-${'y'.repeat(1_024)}`,
      });
    }
    const query = vi.spyOn(storage, 'query');

    const result = await searchMemories(storage, { query: 'needle', limit: 1_000_000 });

    // One page of these matches is more than a result holds, so the scan stops there.
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]?.limit).toBe(SEARCH_SCAN_PAGE_ROWS);
    expect(result.matches.length).toBeLessThan(SEARCH_SCAN_PAGE_ROWS);
    expect(result.next_cursor).not.toBeNull();

    query.mockClear();
    const recent = await searchMemories(storage, { limit: 1_000_000 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]?.limit).toBe(SEARCH_SCAN_PAGE_ROWS);
    expect(recent.matches.length).toBeLessThan(SEARCH_SCAN_PAGE_ROWS);
  });

  it('finds a match behind 16 MiB of non-matching rows in one call', async () => {
    const storage = new TestStorage();
    const { needleId } = await seedByteBoundaryPage(storage);

    const result = await searchMemories(storage, { query: 'needle', limit: 1 });

    expect(result.matches.map((match) => match.id)).toEqual([needleId]);
    expect(result.next_cursor).toBeNull();
    expect(result.warnings).toEqual([]);
  });

  it('reads full pages again once it is past a run of large rows', async () => {
    const storage = new TestStorage();
    const large = 'x'.repeat(STORAGE_PAYLOAD_PAGE_BYTES - 1_024);
    for (let rank = 0; rank < 9; rank += 1) {
      await storage.append({ source: 'git:/repo', timestamp: timestampForRank(rank), content: large });
    }
    for (let rank = 9; rank < 1_009; rank += 1) {
      await storage.append({ source: 'git:/repo', timestamp: timestampForRank(rank), content: 'small' });
    }
    const query = vi.spyOn(storage, 'query');

    const result = await searchMemories(storage, { query: 'needle' });

    expect(result.matches).toEqual([]);
    expect(result.next_cursor).toBeNull();
    // Eight large rows fill the first page by their bytes. The other 1,001
    // rows are read 128 to a page.
    expect(query).toHaveBeenCalledTimes(1 + Math.ceil(1_001 / SEARCH_SCAN_PAGE_ROWS));
  });

  it('reads on past a page that inspected its fill of rows and matched none', async () => {
    const storage = new TestStorage();
    const needleId = await storage.append({
      source: 'git:/needle/repo',
      timestamp: timestampForRank(1),
      content: 'needle beyond the first page',
    });
    const queryImpl = storage.query.bind(storage);
    const resume = { timestamp: timestampForRank(0), id: 'resume' };
    const query = vi.spyOn(storage, 'query').mockImplementation(async (filter) =>
      filter?.cursor === undefined ? { events: [], next: resume } : queryImpl(filter),
    );

    const result = await searchMemories(storage, {
      source_prefix: 'git:/needle',
      query: 'needle',
      limit: 1,
    });

    expect(result.matches.map((match) => match.id)).toEqual([needleId]);
    expect(result.next_cursor).toBeNull();
    expect(result.warnings).toEqual([]);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]![0]?.cursor).toEqual(resume);
  });

  it('reads a bounded number of manifest pages, however many manifests are stored', async () => {
    const storage = new TestStorage();
    const queryImpl = storage.query.bind(storage);
    let manifestReads = 0;
    // Every manifest page is cut short by its bytes and has more behind it.
    vi.spyOn(storage, 'query').mockImplementation(async (filter) => {
      if (filter?.source !== GRANOLA_SIGNAL_INDEX_SOURCE) return queryImpl(filter);
      manifestReads += 1;
      const timestamp = timestampForRank(manifestReads);
      return {
        events: [{ id: `manifest-${manifestReads}`, source: GRANOLA_SIGNAL_INDEX_SOURCE, timestamp, content: '{}' }],
        next: { timestamp, id: `manifest-${manifestReads}` },
      };
    });

    const result = await searchMemories(storage, { source: GRANOLA_SIGNAL_SOURCE });

    expect(manifestReads).toBe(SEARCH_MANIFEST_MAX_PAGES);
    expect(result.warnings.join('\n')).toMatch(/SEARCH_MANIFEST_CAP/);
  });

  it('stops between pages when the request is cancelled', async () => {
    const storage = new TestStorage();
    for (let rank = 0; rank < SEARCH_SCAN_PAGE_ROWS * 3; rank += 1) {
      await storage.append({
        source: 'git:/repo',
        timestamp: timestampForRank(rank),
        content: `non-match-${rank}`,
      });
    }
    const cancel = new AbortController();
    const queryImpl = storage.query.bind(storage);
    const query = vi.spyOn(storage, 'query').mockImplementation(async (filter) => {
      cancel.abort(new Error('cancelled by client'));
      return queryImpl(filter);
    });

    await expect(
      searchMemories(storage, { query: 'absent' }, cancel.signal),
    ).rejects.toThrow('cancelled by client');
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('does not load or return raw fragments', async () => {
    const storage = new TestStorage();
    const blob = 'A'.repeat(STORAGE_PAYLOAD_PAGE_BYTES - 1_024);
    for (let rank = 0; rank < 6; rank += 1) {
      await storage.append({
        source: 'fs:/sessions/s.jsonl',
        timestamp: timestampForRank(rank),
        content: blob,
        metadata: { capture_fragment: 'oversized_jsonl_cluster' },
      });
    }
    const needleId = await storage.append({
      source: 'fs:/sessions/s.jsonl',
      timestamp: timestampForRank(6),
      content: 'needle behind fragments',
    });

    const found = await searchMemories(storage, { query: 'needle' });
    expect(found.matches.map((match) => match.id)).toEqual([needleId]);
    expect(found.next_cursor).toBeNull();
    expect(found.warnings ?? []).toEqual([]);

    const listed = await searchMemories(storage, { query: 'aaaa' });
    expect(listed.matches).toEqual([]);
    expect(listed.next_cursor).toBeNull();
  });

  it('keeps recency-only work to one limit-plus-one storage query', async () => {
    const storage = new TestStorage();
    for (let rank = 0; rank < 100; rank += 1) {
      await storage.append({
        source: `fs:${homedir()}/.codex/sessions/session.jsonl`,
        timestamp: timestampForRank(rank),
        content: `turn-${rank}`,
      });
    }
    const query = vi.spyOn(storage, 'query');

    const result = await searchMemories(storage, { source_app: 'codex', limit: 10 });

    expect(result.matches).toHaveLength(10);
    expect(result.next_cursor).not.toBeNull();
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0]?.limit).toBe(11);
  });

  it('scans past a sparse SQLite source window to the match in one call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-sparse-search-'));
    roots.push(root);
    const storage = new SqliteStorage(join(root, 'context.db'));
    for (let rank = 0; rank < STORAGE_MAX_SCANNED_ROWS; rank += 1) {
      await storage.append({
        source: `fs:/noise/${rank}`,
        timestamp: timestampForRank(rank),
        content: 'noise',
      });
    }
    await storage.append({
      source: 'git:/needle/repo',
      timestamp: timestampForRank(STORAGE_MAX_SCANNED_ROWS + 1),
      content: 'needle',
    });

    const result = await searchMemories(storage, {
      source_prefix: 'git:/needle',
      limit: 1,
    });
    expect(result.matches.map((match) => match.content)).toEqual(['needle']);
    expect(result.next_cursor).toBeNull();
    expect(result.warnings).toEqual([]);
    storage.close();
  });

  it('uses the indexed SQLite source family to skip dense unrelated history', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-source-family-search-'));
    roots.push(root);
    const storage = new SqliteStorage(join(root, 'context.db'));
    for (let rank = 0; rank < STORAGE_MAX_SCANNED_ROWS; rank += 1) {
      await storage.append({
        source: `fs:/noise/${rank}`,
        timestamp: timestampForRank(rank),
        content: 'noise',
      });
    }
    await storage.append({
      source: `fs:${homedir()}/.codex/sessions/needle.jsonl`,
      timestamp: timestampForRank(STORAGE_MAX_SCANNED_ROWS + 1),
      content: 'needle',
    });

    const result = await searchMemories(storage, {
      source_app: 'codex',
      limit: 1,
    });
    expect(result.matches.map((match) => match.content)).toEqual(['needle']);
    expect(result.next_cursor).toBeNull();
    expect(result.warnings).toEqual([]);
    storage.close();
  });
});
