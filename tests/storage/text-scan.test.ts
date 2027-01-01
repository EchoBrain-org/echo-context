import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { searchMemories } from '../../src/mcp/tools/search-memories.js';
import {
  STORAGE_PAYLOAD_PAGE_BYTES,
  STORAGE_QUERY_STORED_BYTES,
} from '../../src/storage/budgets.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

const at = (second: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

describe('a search for text', () => {
  let root: string;
  let dbPath: string;
  let storage: SqliteStorage;
  let loadedRows: number;
  let pageBytes: number[];
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'echo-text-scan-'));
    dbPath = join(root, 'context.db');
    loadedRows = 0;
    pageBytes = [];
    storage = new SqliteStorage(dbPath, {
      onSelectPage: ({ phase, rows, stored_bytes }) => {
        if (phase === 'payload') loadedRows += rows;
        else pageBytes.push(stored_bytes);
      },
    });
  });
  afterEach(() => {
    storage.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('loads only the rows that match', async () => {
    for (let second = 0; second < 20; second += 1) {
      await storage.append({ source: 'git:/repo', timestamp: at(second), content: `noise ${second}` });
    }
    await storage.append({ source: 'git:/repo', timestamp: at(30), content: 'the needle' });

    const result = await searchMemories(storage, { query: 'needle' });

    expect(result.matches.map((match) => match.content)).toEqual(['the needle']);
    expect(loadedRows).toBe(1);
  });

  it('does not read the metadata of a row whose text does not match', async () => {
    const id = await storage.append({ source: 'git:/repo', timestamp: at(1), content: 'noise' });
    await storage.append({ source: 'git:/repo', timestamp: at(0), content: 'the needle' });
    // Any filter that reads this row's metadata fails on it.
    const direct = new Database(dbPath);
    direct.prepare("UPDATE events SET metadata = '{not json' WHERE id = ?").run(id);
    direct.close();

    const result = await searchMemories(storage, { query: 'needle' });

    expect(result.matches.map((match) => match.content)).toEqual(['the needle']);
  });

  it('ends a page once it has read its fill of bytes, and still reads to the end', async () => {
    const large = 'x'.repeat(STORAGE_PAYLOAD_PAGE_BYTES - 1_024);
    const rows = (STORAGE_QUERY_STORED_BYTES / STORAGE_PAYLOAD_PAGE_BYTES) * 2 + 1;
    await storage.append({ source: 'git:/repo', timestamp: at(0), content: 'the needle' });
    for (let second = 1; second <= rows; second += 1) {
      await storage.append({ source: 'git:/repo', timestamp: at(second), content: large });
    }

    const result = await searchMemories(storage, { query: 'needle' });

    expect(result.matches.map((match) => match.content)).toEqual(['the needle']);
    expect(pageBytes.length).toBeGreaterThan(1);
    for (const bytes of pageBytes) {
      expect(bytes).toBeLessThan(STORAGE_QUERY_STORED_BYTES + STORAGE_PAYLOAD_PAGE_BYTES);
    }
  });

  it('matches letters of any alphabet whatever their case', async () => {
    await storage.append({ source: 'git:/repo', timestamp: at(0), content: 'RÉSUMÉ ÜBER' });

    expect((await searchMemories(storage, { query: 'résumé über' })).matches).toHaveLength(1);
  });

  it('matches the subject of a derived row whose text does not have it', async () => {
    await storage.append({
      source: 'derived:team-decisions',
      timestamp: at(0),
      content: 'We ship on Friday',
      metadata: { canonical_subject: 'Release Day' },
    });

    expect((await searchMemories(storage, { query: 'release day' })).matches).toHaveLength(1);
  });
});
