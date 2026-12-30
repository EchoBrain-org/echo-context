import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '../../src/storage/interface.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { waitFor } from '../fixtures/jsonl.js';
import { captureOutput } from '../fixtures/output.js';
import {
  createScratchHome,
  startScratchRuntime,
  type ScratchHome,
  type ScratchRuntime,
} from '../fixtures/scratch-runtime.js';
import { seedClaudeSession, seedCodexSession } from '../fixtures/sessions.js';
import { allEvents } from '../fixtures/storage.js';

// README: "The event ledger remains append-only." A stored event is never
// rewritten or removed; a replay of the same observation stores nothing.
const first = {
  source: 'fs:/tmp/session.jsonl',
  timestamp: '2026-07-20T12:00:00.000Z',
  content: 'first observation',
  metadata: { session_id: 's-1', observation: 1 },
};
const replay = {
  source: 'fs:/tmp/session.jsonl',
  timestamp: '2026-07-20T12:00:05.000Z',
  content: 'REWRITTEN',
  metadata: { session_id: 's-1', observation: 2 },
};

describe('the event ledger is append-only', () => {
  const roots: string[] = [];
  const stores: Array<{ close?: () => void }> = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close?.();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });
  const sqlitePath = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-ledger-'));
    roots.push(root);
    return join(root, 'context.db');
  };
  const open = <T extends Storage>(store: T): T => {
    stores.push(store as { close?: () => void });
    return store;
  };

  it('storage keeps the first write when an event is replayed', async () => {
    const store = open(new SqliteStorage(sqlitePath()));

    const id = await store.append(first, { dedupeKey: 'turn-1' });
    const other = await store.append({ ...first, content: 'another turn' }, { dedupeKey: 'turn-2' });
    const replayed = await store.append(replay, { dedupeKey: 'turn-1' });
    const again = await store.append(replay, { dedupeKey: 'turn-1' });

    expect([replayed, again]).toEqual([id, id]);
    expect(await store.count()).toBe(2);
    expect((await store.getByIds([id, other])).events).toEqual([
      { id, ...first },
      { id: other, ...first, content: 'another turn' },
    ]);
    const queried = await allEvents(store, { order: 'asc' });
    expect(queried.map((event) => event.content).sort()).toEqual(['another turn', 'first observation']);
  });

  it('SQLite storage leaves every column of a replayed row as first written, across a reopen', async () => {
    const path = sqlitePath();
    const rows = (): unknown[] => {
      const db = new Database(path, { readonly: true });
      try {
        return db.prepare('SELECT rowid, * FROM events ORDER BY rowid').all();
      } finally {
        db.close();
      }
    };
    const store = new SqliteStorage(path);
    await store.append(first, { dedupeKey: 'turn-1' });
    store.close();
    const written = rows();
    expect(written).toHaveLength(1);

    const reopened = new SqliteStorage(path);
    await reopened.append(replay, { dedupeKey: 'turn-1' });
    reopened.close();

    expect(rows()).toEqual(written);
  });
});

describe('a running daemon only ever adds to the ledger', () => {
  let scratch: ScratchHome;
  let daemon: ScratchRuntime | undefined;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    scratch = createScratchHome();
    output = captureOutput();
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    output.restore();
    scratch.remove();
  });

  /** Every stored event, keyed by id, as the bytes on disk. */
  function ledger(): Map<string, string> {
    const db = new Database(scratch.dbPath, { readonly: true });
    try {
      const rows = db.prepare('SELECT rowid AS row, * FROM events').all() as Array<{ id: string }>;
      return new Map(rows.map((row) => [row.id, JSON.stringify(row)]));
    } finally {
      db.close();
    }
  }

  async function restart(): Promise<void> {
    await daemon?.stop();
    daemon = await startScratchRuntime(scratch);
  }

  it('keeps every stored row unchanged through restarts, a touch, a rewritten turn, lost checkpoints and replayed events', async () => {
    const codex = { id: '019f5f43-20f0-7000-8000-0000000000e1' };
    const claude = { id: '019f5f43-20f0-7000-8000-0000000000e2' };
    const codexPath = seedCodexSession(scratch.codexSessionsDir, {
      ...codex,
      turns: [{ user: 'codex ledger question', assistant: 'codex ledger answer' }],
    });
    seedClaudeSession(scratch.claudeProjectsDir, {
      ...claude,
      turns: [{ user: 'claude ledger question', assistant: 'claude ledger answer' }],
    });
    await restart();
    // A change is found at once when the file-change notification arrives,
    // and on capture's next 60-second pass over its files when a busy machine
    // drops it. Either is correct, so the wait covers both.
    const captured = (done: () => boolean | Promise<boolean>): Promise<void> => waitFor(done, 90_000);
    const stored = async (text: string): Promise<boolean> =>
      (await daemon!.search(text)).some((match) => match.content.includes(text));
    await captured(() => stored('codex ledger answer'));
    await captured(() => stored('claude ledger answer'));
    const posted = {
      source: 'api:granola',
      timestamp: '2026-07-20T00:00:01.000Z',
      content: 'posted ledger note',
    };
    const post = (): Promise<Response> =>
      fetch(`${daemon!.baseUrl}/v1/capture`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(posted),
      });
    expect((await post()).status).toBe(200);
    const snapshots = [ledger()];
    expect(snapshots[0]!.size).toBeGreaterThanOrEqual(3);

    const unchangedSince = (): void => {
      const now = ledger();
      for (const earlier of snapshots) {
        for (const [id, row] of earlier) expect(now.get(id), id).toBe(row);
      }
      snapshots.push(now);
    };

    // A restart, then a file whose modification time alone changed.
    await restart();
    const later = new Date(Date.now() + 60_000);
    utimesSync(codexPath, later, later);
    await restart();
    unchangedSince();

    // The same event posted again, and a turn rewritten in place.
    expect((await post()).status).toBe(200);
    seedCodexSession(scratch.codexSessionsDir, {
      ...codex,
      turns: [{ user: 'codex ledger question', assistant: 'codex ledger answer, rewritten' }],
    });
    seedClaudeSession(scratch.claudeProjectsDir, {
      ...claude,
      turns: [
        { user: 'claude ledger question', assistant: 'claude ledger answer' },
        { user: 'claude second question', assistant: 'claude second answer' },
      ],
    });
    await captured(() => stored('claude second answer'));
    await captured(() => stored('codex ledger answer, rewritten'));
    unchangedSince();

    // The checkpoints are lost, so every file is read again from its start.
    await daemon!.stop();
    daemon = undefined;
    const db = new Database(scratch.dbPath);
    expect(db.prepare('DELETE FROM capture_checkpoints').run().changes).toBeGreaterThan(0);
    db.close();
    await restart();
    await captured(async () => {
      const db2 = new Database(scratch.dbPath, { readonly: true });
      try {
        return (db2.prepare('SELECT COUNT(*) AS n FROM capture_checkpoints').get() as { n: number }).n >= 2;
      } finally {
        db2.close();
      }
    });
    unchangedSince();
  }, 600_000);
});
