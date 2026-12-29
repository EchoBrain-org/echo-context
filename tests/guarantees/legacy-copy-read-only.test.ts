import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { copyDatabaseForContext } from '../../src/migration/copy-database.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { databaseFiles, leaveUnmergedLog } from '../fixtures/database-files.js';

// AGENTS.md: "Copy legacy SQLite state read-only ... preserve the old database."
async function seed(path: string, turns: number): Promise<void> {
  const store = new SqliteStorage(path);
  for (let index = 0; index < turns; index += 1) {
    await store.append({
      source: 'fs:/tmp/session.jsonl',
      timestamp: `2026-07-20T12:00:0${index}.000Z`,
      content: `USER: question ${index}\n\nASSISTANT: answer ${index}`,
    });
  }
  store.close();
}

describe('copying a legacy database', () => {
  const roots: string[] = [];
  const scratch = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-legacy-copy-'));
    roots.push(root);
    return root;
  };
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('leaves the files of a cleanly closed source byte-identical', async () => {
    const root = scratch();
    const source = join(root, 'legacy.db');
    await seed(source, 3);
    const before = databaseFiles(source);

    const result = await copyDatabaseForContext(source, join(root, 'next', 'context.db'));

    expect(result.events).toBe(3);
    expect(databaseFiles(source)).toEqual(before);
  });

  it('leaves a source that crashed with an unmerged write-ahead log byte-identical and copies its rows', async () => {
    const crashed = scratch();
    const source = join(crashed, 'legacy.db');
    await seed(source, 2);
    leaveUnmergedLog(source, 'only-in-wal');
    const before = databaseFiles(source);
    expect(Object.keys(before)).toEqual(['legacy.db', 'legacy.db-wal']);

    const destination = join(crashed, 'next', 'context.db');
    const result = await copyDatabaseForContext(source, destination);

    expect(result.events).toBe(3);
    expect(databaseFiles(source)).toEqual(before);
    const copied = new Database(destination, { readonly: true });
    expect(copied.prepare('SELECT id FROM events WHERE id = ?').get('only-in-wal')).toBeDefined();
    copied.close();
  });
});
