import { afterEach, describe, expect, it } from 'vitest';
import { findClusters } from '../../src/mcp/tools/find-clusters.js';
import type { CaptureEvent } from '../../src/storage/interface.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

// Owner decision 5: "a turn is one logical conversational turn even when
// stored as several segments; expose segment counts separately when useful.
// Repository identity must be the same in scoped and unscoped retrieval."

const SINCE = '2026-12-01T00:00:00.000Z';
const UNTIL = '2026-12-02T00:00:00.000Z';
const SESSION = '5b0c8d5e-1111-4222-8333-444455556666';
const SOURCE = `fs:/Users/dev/.claude/projects/-Users-dev-repo/${SESSION}.jsonl`;
const PROJECT = {
  repo_root: '/Users/dev/repo',
  canonical_root: '/users/dev/repo',
  project_key: 'local:workspace:/users/dev/repo',
};
const THREAD = {
  session_id: SESSION,
  thread_kind: 'root',
  thread_id: SESSION,
  root_thread_id: SESSION,
  observation_kind: 'original',
  initiator: 'human',
};

function row(
  minute: number,
  metadata: Record<string, unknown>,
  content = `USER: question ${minute}\n\nASSISTANT: answer ${minute}`,
): Omit<CaptureEvent, 'id'> {
  return {
    source: SOURCE,
    timestamp: `2026-12-01T10:${String(minute).padStart(2, '0')}:00.000Z`,
    content,
    metadata: { ...PROJECT, ...THREAD, byte_offset: 1000 + minute, ...metadata },
  };
}

describe('what a reader is told about turns', () => {
  const stores: SqliteStorage[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });
  const seeded = async (rows: Omit<CaptureEvent, 'id'>[]): Promise<SqliteStorage> => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    for (const event of rows) await store.append(event);
    return store;
  };

  it('counts a turn stored in three segments once, and says it has three segments', async () => {
    const store = await seeded([
      row(1, { logical_turn_id: 'turn-a' }),
      row(2, { logical_turn_id: 'turn-a' }, 'USER: \n\nASSISTANT: carried on'),
      row(3, { logical_turn_id: 'turn-a' }, 'USER: \n\nASSISTANT: and finished'),
      row(4, { logical_turn_id: 'turn-b' }),
    ]);

    for (const group_by of ['project', 'thread'] as const) {
      const result = await findClusters(store, { since: SINCE, until: UNTIL, group_by });
      expect(result.groups).toHaveLength(1);
      expect(result.groups![0]).toMatchObject({
        unique_turn_count: 2,
        segment_count: 4,
        raw_observation_count: 4,
      });
      expect(result.result_caps).toMatchObject({
        unique_turns_total: 2,
        segments_total: 4,
        raw_observations_total: 4,
      });
    }
  });

  it('folds a turn that a later pass over its file stored again', async () => {
    const turns = [1, 2, 3, 4].map((minute) => row(minute, { logical_turn_id: `turn-${minute}` }));
    const store = await seeded([
      ...turns,
      ...turns.map((turn) => ({
        ...turn,
        metadata: { ...turn.metadata, source_generation: 1, turn_index: 99 },
      })),
    ]);

    const result = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'thread' });
    expect(result.groups).toHaveLength(1);
    expect(result.groups![0]).toMatchObject({
      unique_turn_count: 4,
      segment_count: 4,
      raw_observation_count: 8,
      collapsed_observation_count: 4,
    });
  });
});
