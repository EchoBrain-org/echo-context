import { describe, expect, it } from 'vitest';
import {
  resolveSources,
  waitForNewTurns,
  WAIT_PER_POLL_LIMIT_PER_SOURCE,
} from '../../src/mcp/tools/wait-for-new-turns.js';
import { MemoryStorage } from '../../src/storage/memory.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import type { CaptureEvent } from '../../src/storage/interface.js';

function ev(
  source: string,
  ts: string,
  content = 'turn',
  metadata?: Record<string, unknown>,
): Omit<CaptureEvent, 'id'> {
  return metadata === undefined
    ? { source, timestamp: ts, content }
    : { source, timestamp: ts, content, metadata };
}

describe('wait_for_new_turns — source resolution', () => {
  it('source_app names map to PREFIX MATCH (different from echo_resolve_mru MRU)', () => {
    const r = resolveSources(['cursor', 'claude_code']);
    expect(r.exact).toEqual([]);
    expect(r.prefixes).toHaveLength(2);
    expect(r.prefixes[0]).toContain('Cursor');
    expect(r.prefixes[1]).toContain('.claude/projects');
  });

  it('literal source paths are EXACT match', () => {
    const r = resolveSources(['fs:/Users/x/state.vscdb', 'git:/repo']);
    expect(r.exact).toEqual(['fs:/Users/x/state.vscdb', 'git:/repo']);
    expect(r.prefixes).toEqual([]);
  });

  it('mixed: literals + source_apps in one call', () => {
    const r = resolveSources(['fs:/exact.jsonl', 'codex']);
    expect(r.exact).toEqual(['fs:/exact.jsonl']);
    expect(r.prefixes).toHaveLength(1);
    expect(r.prefixes[0]).toContain('.codex/sessions');
  });

  it('de-duplicates repeated exact and app selectors before polling', () => {
    const r = resolveSources(['fs:/exact.jsonl', 'codex', 'fs:/exact.jsonl', 'codex']);
    expect(r.exact).toEqual(['fs:/exact.jsonl']);
    expect(r.prefixes).toHaveLength(1);
  });
});

describe('wait_for_new_turns — validation', () => {
  it('rejects empty sources', async () => {
    const store = new MemoryStorage();
    await expect(
      waitForNewTurns(store, { sources: [], since: '2026-05-09T00:00:00.000Z' }),
    ).rejects.toThrow(/non-empty/);
  });

  it('watches as many sources as the caller names', async () => {
    const store = new MemoryStorage();
    const sources = Array.from({ length: 12 }, (_, i) => `fs:/x-${i}`);
    const ids: string[] = [];
    for (const [i, source] of sources.entries()) {
      ids.push(
        await store.append({
          source,
          timestamp: `2026-05-09T00:00:${String(i + 1).padStart(2, '0')}.000Z`,
          content: `turn ${i}`,
        }),
      );
    }
    const result = await waitForNewTurns(
      store,
      { sources, since: '2026-05-09T00:00:00.000Z', timeout: 0 },
      { now: () => new Date('2026-05-09T01:00:00.000Z') },
    );
    expect(result.turn_ids).toEqual(ids);
  });

  it('rejects malformed since', async () => {
    const store = new MemoryStorage();
    await expect(
      waitForNewTurns(store, { sources: ['fs:/x'], since: 'not-a-date' }),
    ).rejects.toThrow(/ISO 8601/);
  });

  it('stops immediately when the caller cancels', async () => {
    const store = new MemoryStorage();
    const controller = new AbortController();
    controller.abort(new Error('test cancellation'));
    await expect(
      waitForNewTurns(
        store,
        { sources: ['fs:/x'], since: '2026-05-09T00:00:00.000Z', timeout: 60 },
        { signal: controller.signal },
      ),
    ).rejects.toThrow('test cancellation');
  });

  it('rejects invalid ISO calendar since', async () => {
    const store = new MemoryStorage();
    await expect(
      waitForNewTurns(store, { sources: ['fs:/x'], since: '2026-05-99T00:00:00.000Z' }),
    ).rejects.toThrow(/wait_for_new_turns: since must be a valid ISO 8601 timestamp/);
  });

  it('accepts timeout=0 (no wait, immediate return)', async () => {
    const store = new MemoryStorage();
    const startMs = Date.now();
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/nope'], since: '2026-05-09T00:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(Date.now() - startMs).toBeLessThan(1_000);
    expect(r.timed_out).toBe(true);
  });

  // The WAIT_MAX_TIMEOUT_SECONDS cap is not exercised: falsifying it would
  // mean waiting over 60 seconds.
});

describe('wait_for_new_turns — happy path', () => {
  it('returns immediately when content already exists newer than `since`', async () => {
    const store = new MemoryStorage();
    await store.append(ev('fs:/A', '2026-05-09T10:01:00.000Z'));
    const r = await waitForNewTurns(
      store,
      {
        sources: ['fs:/A'],
        since: '2026-05-09T10:00:00.000Z',
        timeout: 30,
      },
      { pollIntervalMs: 50 },
    );
    expect(r.turn_ids).toHaveLength(1);
    const [atom] = await store.getByIds(r.turn_ids);
    expect(atom!.source).toBe('fs:/A');
    expect(r.timed_out).toBe(false);
  });

  it('STRICT-after `since`: rows AT the boundary timestamp are dropped (acceptance #3)', async () => {
    const store = new MemoryStorage();
    const boundary = '2026-05-09T10:00:00.000Z';
    await store.append(ev('fs:/A', boundary, 'boundary turn (must be dropped)'));
    await store.append(ev('fs:/A', '2026-05-09T10:00:01.000Z', 'after turn (must be kept)'));
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: boundary, timeout: 5 },
      { pollIntervalMs: 50 },
    );
    expect(r.turn_ids).toHaveLength(1);
    const [atom] = await store.getByIds(r.turn_ids);
    expect(atom!.content).toContain('after turn');
  });

  it('STRICT-after `since` with +0900 offset excludes the boundary turn', async () => {
    const store = new MemoryStorage();
    await store.append(ev('fs:/A', '2026-05-09T14:00:00.000Z', 'boundary turn (must be dropped)'));
    await store.append(ev('fs:/A', '2026-05-09T14:00:01.000Z', 'after turn (must be kept)'));
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T23:00:00.000+0900', timeout: 5 },
      { pollIntervalMs: 50 },
    );
    expect(r.turn_ids).toHaveLength(1);
    const [atom] = await store.getByIds(r.turn_ids);
    expect(atom!.content).toContain('after turn');
  });

  it('times out with empty turn_ids + timed_out=true when no content lands', async () => {
    const store = new MemoryStorage();
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 50 },
    );
    expect(r.turn_ids).toEqual([]);
    expect(r.timed_out).toBe(true);
    expect(r.next_since).toBe('2026-05-09T10:00:00.000Z');
  });

  it('wakes when content lands during the wait (poll loop)', async () => {
    const store = new MemoryStorage();
    setTimeout(() => {
      void store.append(ev('fs:/A', '2026-05-09T10:01:00.000Z', 'late arrival'));
    }, 30);

    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 2 },
      { pollIntervalMs: 20 },
    );
    expect(r.turn_ids.length).toBeGreaterThanOrEqual(1);
    expect(r.timed_out).toBe(false);
  });

  it('source_app PREFIX match catches content under the app prefix (NOT just MRU exact-source)', async () => {
    const store = new MemoryStorage();
    await store.append(
      ev(
        `fs:${process.env['HOME'] ?? ''}/Library/Application Support/Cursor/sess-1.vscdb`,
        '2026-05-09T10:01:00.000Z',
        'cursor session 1',
      ),
    );
    await store.append(
      ev(
        `fs:${process.env['HOME'] ?? ''}/Library/Application Support/Cursor/sess-2.vscdb`,
        '2026-05-09T10:02:00.000Z',
        'cursor session 2',
      ),
    );

    const r = await waitForNewTurns(
      store,
      { sources: ['cursor'], since: '2026-05-09T10:00:00.000Z', timeout: 1 },
      { pollIntervalMs: 50 },
    );
    expect(r.turn_ids.length).toBeGreaterThanOrEqual(2);
  });
});

describe('wait_for_new_turns — logical-observation freshness', () => {
  it('adaptively pages byte-heavy SQLite rows without retaining their bodies', async () => {
    const store = new SqliteStorage(':memory:');
    const source = 'fs:/large-turns.jsonl';
    const expected: string[] = [];
    try {
      for (let index = 1; index <= 9; index += 1) {
        expected.push(
          await store.append(
            ev(
              source,
              new Date(Date.parse('2026-05-09T10:00:00.000Z') + index * 1_000).toISOString(),
              'x'.repeat(4 * 1024 * 1024 - 16 * 1024),
              { observation_kind: 'original' },
            ),
          ),
        );
      }

      const result = await waitForNewTurns(
        store,
        {
          sources: [source],
          since: '2026-05-09T10:00:00.000Z',
          timeout: 0,
        },
        { pollIntervalMs: 10 },
      );

      expect(result.turn_ids).toEqual(expected);
      expect(result.warnings).toEqual([]);
    } finally {
      store.close();
    }
  });

  it('does not wake for a newly observed inherited copy of old logical work', async () => {
    const store = new MemoryStorage();
    const since = '2026-05-09T10:00:00.000Z';
    await store.append(
      ev('fs:/fork.jsonl', '2026-05-09T10:05:00.000Z', 'copied parent turn', {
        logical_turn_id: 'parent-turn',
        occurred_at: '2026-05-09T08:00:00.000Z',
        observed_at: '2026-05-09T10:05:00.000Z',
        observation_kind: 'inherited',
      }),
    );

    const result = await waitForNewTurns(
      store,
      { sources: ['fs:/fork.jsonl'], since, timeout: 0 },
      { pollIntervalMs: 10 },
    );

    expect(result.turn_ids).toEqual([]);
    expect(result.timed_out).toBe(true);
    expect(result.next_since).toBe(since);
  });

  it('skips a full inherited candidate window and wakes on genuine work behind it', async () => {
    const store = new MemoryStorage();
    const source = 'fs:/fork.jsonl';
    const baseMs = Date.parse('2026-05-09T10:00:00.000Z');
    for (let index = 1; index <= WAIT_PER_POLL_LIMIT_PER_SOURCE; index += 1) {
      const observedAt = new Date(baseMs + index * 1_000).toISOString();
      await store.append(
        ev(source, observedAt, `inherited ${index}`, {
          logical_turn_id: `parent-${index}`,
          occurred_at: '2026-05-09T08:00:00.000Z',
          observed_at: observedAt,
          observation_kind: 'inherited',
        }),
      );
    }
    const genuineTimestamp = new Date(
      baseMs + (WAIT_PER_POLL_LIMIT_PER_SOURCE + 1) * 1_000,
    ).toISOString();
    const genuineId = await store.append(
      ev(source, genuineTimestamp, 'genuine local turn', {
        logical_turn_id: 'local-turn',
        occurred_at: genuineTimestamp,
        observed_at: genuineTimestamp,
        observation_kind: 'original',
      }),
    );

    const result = await waitForNewTurns(
      store,
      {
        sources: [source],
        since: '2026-05-09T10:00:00.000Z',
        timeout: 0,
      },
      { pollIntervalMs: 10 },
    );

    expect(result.turn_ids).toEqual([genuineId]);
    expect(result.timed_out).toBe(false);
    expect(result.next_since).toBe(genuineTimestamp);
  });

  it('keeps legacy, unknown, and malformed observation markers wake-eligible', async () => {
    const store = new MemoryStorage();
    const source = 'fs:/legacy.jsonl';
    const legacyId = await store.append(
      ev(source, '2026-05-09T10:01:00.000Z', 'legacy without marker'),
    );
    const unknownId = await store.append(
      ev(source, '2026-05-09T10:02:00.000Z', 'explicitly unknown', {
        observation_kind: 'unknown',
      }),
    );
    const malformedId = await store.append(
      ev(source, '2026-05-09T10:03:00.000Z', 'unrecognised marker', {
        observation_kind: 'copied-ish',
      }),
    );

    const result = await waitForNewTurns(
      store,
      {
        sources: [source],
        since: '2026-05-09T10:00:00.000Z',
        timeout: 0,
      },
      { pollIntervalMs: 10 },
    );

    expect(result.turn_ids).toEqual([legacyId, unknownId, malformedId]);
  });
});

describe('wait_for_new_turns — stateless (acceptance #3 — 3 parallel calls with disjoint sources)', () => {
  it('3 parallel calls with disjoint `sources[]` are independent of each other (no cross-talk)', async () => {
    const store = new MemoryStorage();
    await store.append(ev('fs:/A', '2026-05-09T10:01:00.000Z', 'A turn'));
    await store.append(ev('fs:/B', '2026-05-09T10:02:00.000Z', 'B turn'));
    await store.append(ev('fs:/C', '2026-05-09T10:03:00.000Z', 'C turn'));

    const since = '2026-05-09T10:00:00.000Z';
    const [rA, rB, rC] = await Promise.all([
      waitForNewTurns(store, { sources: ['fs:/A'], since, timeout: 1 }, { pollIntervalMs: 30 }),
      waitForNewTurns(store, { sources: ['fs:/B'], since, timeout: 1 }, { pollIntervalMs: 30 }),
      waitForNewTurns(store, { sources: ['fs:/C'], since, timeout: 1 }, { pollIntervalMs: 30 }),
    ]);

    const [atomA] = await store.getByIds(rA.turn_ids);
    const [atomB] = await store.getByIds(rB.turn_ids);
    const [atomC] = await store.getByIds(rC.turn_ids);
    expect(atomA!.source).toBe('fs:/A');
    expect(atomB!.source).toBe('fs:/B');
    expect(atomC!.source).toBe('fs:/C');
  });

  it('a second invocation with same sources returns the same result (idempotent — no per-call state)', async () => {
    const store = new MemoryStorage();
    await store.append(ev('fs:/A', '2026-05-09T10:01:00.000Z', 'A turn'));
    const since = '2026-05-09T10:00:00.000Z';
    const r1 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since, timeout: 0 },
      { pollIntervalMs: 30 },
    );
    const r2 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since, timeout: 0 },
      { pollIntervalMs: 30 },
    );
    expect(r1.turn_ids).toEqual(r2.turn_ids);
  });
});

describe('wait_for_new_turns repo_path (item 037 / AC5)', () => {
  it('AC5: baseline (no repo_path) returns all matching turns', async () => {
    const store = new MemoryStorage();
    await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:01:00.000Z',
      content: 'turn',
      metadata: { repo_root: '/repo-a' },
    });
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 30 },
    );
    expect(r.turn_ids).toHaveLength(1);
  });

  it('AC5: filters per-source results by metadata.repo_root', async () => {
    const store = new MemoryStorage();
    await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:01:00.000Z',
      content: 'in repo a',
      metadata: { repo_root: '/repo-a' },
    });
    await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:02:00.000Z',
      content: 'in repo b',
      metadata: { repo_root: '/repo-b' },
    });
    const r = await waitForNewTurns(
      store,
      {
        sources: ['fs:/A'],
        since: '2026-05-09T10:00:00.000Z',
        timeout: 0,
        repo_path: '/repo-a',
      },
      { pollIntervalMs: 30 },
    );
    const atoms = await store.getByIds(r.turn_ids);
    expect(atoms.map((a) => a.content)).toEqual(['in repo a']);
  });

  it('AC5: rejects non-absolute repo_path with a clear error', async () => {
    const store = new MemoryStorage();
    await expect(
      waitForNewTurns(
        store,
        {
          sources: ['fs:/A'],
          since: '2026-05-09T10:00:00.000Z',
          timeout: 0,
          repo_path: 'relative',
        },
        { pollIntervalMs: 30 },
      ),
    ).rejects.toThrow(/repo_path must be absolute/);
  });

  it('AC5: trailing-slash normalises to no-slash form', async () => {
    const store = new MemoryStorage();
    await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:01:00.000Z',
      content: 'normalised',
      metadata: { repo_root: '/Users/x/Project_echo' },
    });
    const r = await waitForNewTurns(
      store,
      {
        sources: ['fs:/A'],
        since: '2026-05-09T10:00:00.000Z',
        timeout: 0,
        repo_path: '/Users/x/Project_echo/',
      },
      { pollIntervalMs: 30 },
    );
    const atoms = await store.getByIds(r.turn_ids);
    expect(atoms.map((a) => a.content)).toEqual(['normalised']);
  });
});

describe('wait_for_new_turns — AC4 IDs-only response shape', () => {
  it('(a) returned `turn_ids` carries the matched atom ids in chronological (ASC) delivery order', async () => {
    const store = new MemoryStorage();
    const idA = await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:01:00.000Z',
      content: 'turn 1',
    });
    const idB = await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:02:00.000Z',
      content: 'turn 2',
    });
    const idC = await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:03:00.000Z',
      content: 'turn 3',
    });
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 30 },
    );
    expect(r.turn_ids).toEqual([idA, idB, idC]);
  });

  it('(b) no `content`, `metadata`, or `truncations` fields appear on the response', async () => {
    const store = new MemoryStorage();
    await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:01:00.000Z',
      content: 'large content '.repeat(10_000),
      metadata: { workspace_id: 'a' },
    });
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 30 },
    );
    expect(Object.keys(r).sort()).toEqual([
      'next_since',
      'schema_version',
      'timed_out',
      'tool',
      'turn_ids',
      'warnings',
    ]);
    expect((r as unknown as Record<string, unknown>)['turns']).toBeUndefined();
    expect((r as unknown as Record<string, unknown>)['content']).toBeUndefined();
    expect((r as unknown as Record<string, unknown>)['metadata']).toBeUndefined();
    expect(JSON.stringify(r).length).toBeLessThan(1_000);
  });

  it('(c) integration: wait → get_atoms round-trip recovers the same atom bodies a single-call wait_for_new_turns would have returned pre-038', async () => {
    const store = new MemoryStorage();
    const idA = await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:01:00.000Z',
      content: 'pre-038 body A',
    });
    const idB = await store.append({
      source: 'fs:/A',
      timestamp: '2026-05-09T10:02:00.000Z',
      content: 'pre-038 body B',
    });

    const w = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 30 },
    );
    expect(w.turn_ids).toEqual([idA, idB]);
    const atoms = await store.getByIds(w.turn_ids);
    expect(atoms.map((a) => a.content)).toEqual(['pre-038 body A', 'pre-038 body B']);
  });
});

describe('wait_for_new_turns — Fix ⑤ lossless chaining (next_since + overflow paging)', () => {
  it('chaining-with-ingest-lag: a turn whose event-time predates the wall-clock return moment, appended after the response, is returned by the chained call', async () => {
    const store = new MemoryStorage();
    const tsA = '2026-05-09T10:01:00.000Z';
    const idA = await store.append(ev('fs:/A', tsA, 'turn A'));

    const r1 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r1.turn_ids).toEqual([idA]);
    expect(r1.next_since).toBe(tsA);

    // Turn B occurred before r1 returned but lands in storage only after r1's
    // response.
    const idB = await store.append(ev('fs:/A', '2026-05-09T10:02:00.000Z', 'turn B late ingest'));
    const r2 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: r1.next_since, timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r2.turn_ids).toEqual([idB]);
    expect(r2.timed_out).toBe(false);
  });

  it('burst of 25: first call returns the OLDEST 20 + overflow warning; chained call returns the remaining 5', async () => {
    const store = new MemoryStorage();
    const ids: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const ts = `2026-05-09T10:00:${String(i).padStart(2, '0')}.000Z`;
      ids.push(await store.append(ev('fs:/A', ts, `burst turn ${i}`)));
    }

    const r1 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r1.turn_ids).toEqual(ids.slice(0, 20));
    expect(r1.warnings.some((w) => /more than 20 new turns/.test(w))).toBe(true);
    expect(r1.next_since).toBe('2026-05-09T10:00:20.000Z');
    expect(r1.timed_out).toBe(false);

    const r2 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: r1.next_since, timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r2.turn_ids).toEqual(ids.slice(20));
    expect(r2.warnings).toEqual([]);
    expect(r2.next_since).toBe('2026-05-09T10:00:25.000Z');
  });

  it('timeout-empty: next_since echoes the canonicalized caller `since`, not a fresh clock value', async () => {
    const store = new MemoryStorage();
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T23:00:00.000+0900', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r.timed_out).toBe(true);
    expect(r.turn_ids).toEqual([]);
    expect(r.next_since).toBe('2026-05-09T14:00:00.000Z');
  });

  it('same-timestamp group at the page boundary is never split (page may exceed the cap by the tie count)', async () => {
    const store = new MemoryStorage();
    const ids: string[] = [];
    for (let i = 1; i <= 19; i++) {
      const ts = `2026-05-09T10:00:${String(i).padStart(2, '0')}.000Z`;
      ids.push(await store.append(ev('fs:/A', ts, `tie test turn ${i}`)));
    }
    // Three turns share the timestamp at the cap boundary. Splitting the group
    // would skip its unreturned members, so the page includes all three.
    const tieTs = '2026-05-09T10:00:20.000Z';
    for (let i = 0; i < 3; i++) {
      ids.push(await store.append(ev('fs:/A', tieTs, `tie group member ${i}`)));
    }

    const r1 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r1.turn_ids).toHaveLength(22);
    expect(new Set(r1.turn_ids)).toEqual(new Set(ids));
    expect(r1.warnings.some((w) => /more than 20 new turns/.test(w))).toBe(true);
    expect(r1.next_since).toBe(tieTs);

    const r2 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: r1.next_since, timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r2.turn_ids).toEqual([]);
    expect(r2.timed_out).toBe(true);
    expect(r2.next_since).toBe(tieTs);
  });

  // 19 older rows plus a 30-row same-ms group; the 41-row window fetches only
  // 22 of the group. A tie group that cannot be proven complete is held back
  // whole.
  it('window-truncated boundary tie group is held back whole; chaining delivers all 49 turns', async () => {
    const store = new MemoryStorage();
    const olderIds: string[] = [];
    for (let i = 1; i <= 19; i++) {
      const ts = `2026-05-09T10:00:${String(i).padStart(2, '0')}.000Z`;
      olderIds.push(await store.append(ev('fs:/A', ts, `pre-tie turn ${i}`)));
    }
    const tieTs = '2026-05-09T10:00:30.000Z';
    const tieIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      tieIds.push(await store.append(ev('fs:/A', tieTs, `big tie member ${i}`)));
    }

    const r1 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r1.turn_ids).toEqual(olderIds);
    expect(r1.next_since).toBe('2026-05-09T10:00:19.000Z');
    expect(r1.warnings.some((w) => /chain immediately/.test(w))).toBe(true);

    const r2 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: r1.next_since, timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(new Set(r2.turn_ids)).toEqual(new Set(tieIds));
    expect(r2.turn_ids).toHaveLength(30);
    expect(r2.next_since).toBe(tieTs);
  });

  it('a single same-ms group larger than the per-source window is the documented lossy floor — and warns explicitly', async () => {
    const store = new MemoryStorage();
    const tieTs = '2026-05-09T10:00:30.000Z';
    for (let i = 0; i < 45; i++) {
      await store.append(ev('fs:/A', tieTs, `giant tie member ${i}`));
    }

    const r1 = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    // No older rows exist to return instead, so the fetched portion ships —
    // but with a loud, distinct warning that same-timestamp turns may be
    // skipped (the only remaining lossy case, by construction).
    expect(r1.turn_ids).toHaveLength(41);
    expect(r1.warnings.some((w) => /same-timestamp .*may .*skip|may be incomplete/i.test(w))).toBe(
      true,
    );
    expect(r1.next_since).toBe(tieTs);
  });
});

describe('wait_for_new_turns — timezone trap (B3): offset required + next_since clamp', () => {
  it('offset-less `since` is rejected in-process too', async () => {
    const store = new MemoryStorage();
    await expect(
      waitForNewTurns(
        store,
        { sources: ['fs:/A'], since: '2026-05-09T10:00:00', timeout: 0 },
        { pollIntervalMs: 10 },
      ),
    ).rejects.toThrow(/since must be a valid ISO 8601 timestamp with an explicit offset/);
  });

  it('timed-out echo of a future `since` is clamped to server now with a warning', async () => {
    const store = new MemoryStorage();
    const fixedNow = new Date('2026-07-28T12:00:00.000Z');
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-07-28T14:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10, now: () => fixedNow },
    );
    expect(r.timed_out).toBe(true);
    expect(r.next_since).toBe('2026-07-28T12:00:00.000Z');
    expect(r.warnings.some((w) => w.includes('[NEXT_SINCE_CLAMP]'))).toBe(true);
  });

  it('a returned turn timestamped beyond server now clamps next_since too', async () => {
    const store = new MemoryStorage();
    await store.append(ev('fs:/A', '2026-07-28T14:00:00.000Z', 'clock-skewed turn'));
    const fixedNow = new Date('2026-07-28T12:00:00.000Z');
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-07-28T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10, now: () => fixedNow },
    );
    expect(r.turn_ids).toHaveLength(1);
    expect(r.next_since).toBe('2026-07-28T12:00:00.000Z');
    expect(r.warnings.some((w) => w.includes('[NEXT_SINCE_CLAMP]'))).toBe(true);
  });

  it('past-since behavior is unchanged: no clamp warning, next_since still echoes since', async () => {
    const store = new MemoryStorage();
    const r = await waitForNewTurns(
      store,
      { sources: ['fs:/A'], since: '2026-05-09T10:00:00.000Z', timeout: 0 },
      { pollIntervalMs: 10 },
    );
    expect(r.next_since).toBe('2026-05-09T10:00:00.000Z');
    expect(r.warnings).toEqual([]);
  });
});
