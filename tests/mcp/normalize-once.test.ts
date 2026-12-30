import { afterEach, describe, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../../src/context-adapters/normalization.js', async (original) => {
  const real = await original<typeof import('../../src/context-adapters/normalization.js')>();
  return {
    normalizeEvent: (event: Parameters<typeof real.normalizeEvent>[0]) => {
      calls.ids.push(event.id);
      return real.normalizeEvent(event);
    },
  };
});

const { findClusters } = await import('../../src/mcp/tools/find-clusters.js');
const { SqliteStorage } = await import('../../src/storage/sqlite.js');

describe('a cluster query', () => {
  afterEach(() => {
    calls.ids.length = 0;
  });

  it('reads each stored row once, and again only a row its session gave a stamp to', async () => {
    const store = new SqliteStorage(':memory:');
    const session = 'a1b2c3d4-0000-4000-8000-000000000001';
    const source = `fs:/Users/dev/.claude/projects/-x/${session}.jsonl`;
    const stamped = {
      session_id: session,
      thread_kind: 'root',
      thread_id: session,
      root_thread_id: session,
      observation_kind: 'original',
      project_key: 'local:workspace:/users/dev/repo',
      canonical_root: '/users/dev/repo',
    };
    const ids: string[] = [];
    for (let minute = 1; minute <= 5; minute += 1) {
      ids.push(
        await store.append({
          source,
          timestamp: `2026-12-01T10:0${minute}:00.000Z`,
          content: `USER: q${minute}\n\nASSISTANT: a${minute}`,
          metadata: { ...stamped, logical_turn_id: `turn-${minute}` },
        }),
      );
    }
    const unstamped = await store.append({
      source,
      timestamp: '2026-12-01T10:06:00.000Z',
      content: 'USER: q6\n\nASSISTANT: a6',
      metadata: { session_id: session, thread_kind: 'unknown' },
    });

    try {
      const result = await findClusters(store, {
        since: '2026-12-01T00:00:00.000Z',
        until: '2026-12-02T00:00:00.000Z',
        group_by: 'thread',
      });
      expect(result.groups).toHaveLength(1);
      expect([...calls.ids].sort()).toEqual([...ids, unstamped, unstamped].sort());
    } finally {
      store.close();
    }
  });
});
