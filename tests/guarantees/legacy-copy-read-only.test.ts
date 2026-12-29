import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { copyDatabaseForContext } from '../../src/migration/copy-database.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

// AGENTS.md: "Copy legacy SQLite state read-only ... preserve the old database."
function digest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/** The files that hold database content. A read-only SQLite reader of a
 * write-ahead-log database creates a shared-memory index and, for a cleanly
 * closed source, an empty log beside it; neither holds content. */
function databaseFiles(dir: string): Record<string, string> {
  return Object.fromEntries(
    readdirSync(dir)
      .filter((name) => name.startsWith('legacy.db') && !name.endsWith('-shm'))
      .filter((name) => statSync(join(dir, name)).size > 0)
      .sort()
      .map((name) => [name, digest(join(dir, name))]),
  );
}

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
    const before = databaseFiles(root);

    const result = await copyDatabaseForContext(source, join(root, 'next', 'context.db'));

    expect(result.events).toBe(3);
    expect(databaseFiles(root)).toEqual(before);
  });

  it('leaves a source that crashed with an unmerged write-ahead log byte-identical and copies its rows', async () => {
    const live = scratch();
    await seed(join(live, 'legacy.db'), 2);
    // A daemon that dies without closing leaves its last writes in the
    // write-ahead log. Copy the files while a writer still holds them open.
    const writer = new Database(join(live, 'legacy.db'));
    writer.pragma('wal_autocheckpoint = 0');
    writer
      .prepare('INSERT INTO events (id, source, timestamp, content, metadata) VALUES (?, ?, ?, ?, ?)')
      .run('only-in-wal', 'fs:/tmp/session.jsonl', '2026-07-20T12:00:09.000Z', 'late turn', '{}');
    const crashed = scratch();
    for (const name of readdirSync(live)) copyFileSync(join(live, name), join(crashed, name));
    writer.close();
    const before = databaseFiles(crashed);
    expect(Object.keys(before)).toEqual(['legacy.db', 'legacy.db-wal']);

    const destination = join(crashed, 'next', 'context.db');
    const result = await copyDatabaseForContext(join(crashed, 'legacy.db'), destination);

    expect(result.events).toBe(3);
    expect(databaseFiles(crashed)).toEqual(before);
    const copied = new Database(destination, { readonly: true });
    expect(copied.prepare('SELECT id FROM events WHERE id = ?').get('only-in-wal')).toBeDefined();
    copied.close();
  });
});
