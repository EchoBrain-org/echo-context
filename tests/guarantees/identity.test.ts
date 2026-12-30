import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { findClusters } from '../../src/mcp/tools/find-clusters.js';
import { projectKeyForCanonicalRoot, resolveCanonicalRoot } from '../../src/project-identity.js';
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

describe('which project a row is in', () => {
  const stores: SqliteStorage[] = [];
  const roots: string[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('is the same whether or not the query names a repository, for every way a row has named one', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'Echo-Identity-')));
    roots.push(root);
    const repo = join(root, 'MyRepo');
    const subdir = join(repo, 'packages', 'api');
    mkdirSync(subdir, { recursive: true });
    writeFileSync(join(repo, 'package.json'), '{}');
    const canonical_root = await resolveCanonicalRoot(repo);
    const project_key = projectKeyForCanonicalRoot(canonical_root);

    const shapes: Record<string, Record<string, unknown>> = {
      project_key: { repo_root: subdir, canonical_root, project_key },
      canonical_root_only: { repo_root: repo, canonical_root },
      repo_root_only: { repo_root: repo },
      repo_root_only_subdirectory: { repo_root: subdir },
    };
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    const ids: Record<string, string> = {};
    let minute = 0;
    for (const [name, project] of Object.entries(shapes)) {
      minute += 1;
      const session = `session-${name}`;
      ids[name] = await store.append({
        source: `fs:/Users/dev/.claude/projects/-x/${session}.jsonl`,
        timestamp: `2026-12-01T10:0${minute}:00.000Z`,
        content: `USER: ${name}\n\nASSISTANT: ok`,
        metadata: {
          ...project,
          session_id: session,
          thread_kind: 'root',
          thread_id: session,
          root_thread_id: session,
          observation_kind: 'original',
          logical_turn_id: `turn-${name}`,
        },
      });
    }

    const projectOf = async (repo_path?: string): Promise<Record<string, string | null>> => {
      const result = await findClusters(store, {
        since: SINCE,
        until: UNTIL,
        group_by: 'project',
        representative_limit: 10,
        ...(repo_path !== undefined ? { repo_path } : {}),
      });
      const found: Record<string, string | null> = {};
      for (const group of result.groups ?? []) {
        for (const [name, id] of Object.entries(ids)) {
          if (group.representative_atom_ids.includes(id)) found[name] = group.project_key;
        }
      }
      return found;
    };

    const unscoped = await projectOf();
    expect(Object.keys(unscoped).sort()).toEqual(Object.keys(shapes).sort());
    // A repository query reaches every shape, from the root and from inside.
    expect(await projectOf(repo)).toEqual(unscoped);
    expect(await projectOf(subdir)).toEqual(unscoped);
    expect(unscoped['project_key']).toBe(project_key);
    expect(unscoped['canonical_root_only']).toBe(project_key);
    // A row that stored only a directory never claims a workspace.
    expect(unscoped['repo_root_only']).not.toMatch(/^local:workspace:/);
    expect(unscoped['repo_root_only_subdirectory']).not.toMatch(/^local:workspace:/);
  });
});

// Rows stored by 0.1.0-beta.10 and earlier sit beside stamped rows of the
// same session with no thread ids, and some with no project either.
describe('rows of one session', () => {
  const stores: SqliteStorage[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  it('group together whether or not each one is stamped', async () => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    const unstamped = { session_id: SESSION, thread_kind: 'unknown', observation_kind: 'unknown' };
    const agentSource = SOURCE.replace('.jsonl', '/subagents/agent-a1.jsonl');
    const agent = {
      ...THREAD,
      session_id: 'agent-a1',
      thread_kind: 'subagent',
      thread_id: 'a1',
      initiator: 'agent',
    };
    const rows: Omit<CaptureEvent, 'id'>[] = [
      row(1, { logical_turn_id: 'turn-1' }),
      { ...row(2, {}), metadata: { ...PROJECT, ...unstamped } },
      { ...row(3, {}), metadata: unstamped },
      row(4, { logical_turn_id: 'turn-4' }),
      { ...row(5, { ...agent, logical_turn_id: 'turn-5' }), source: agentSource },
      { ...row(6, {}), source: agentSource, metadata: { ...unstamped, session_id: 'agent-a1' } },
    ];
    for (const event of rows) await store.append(event);

    const threads = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'thread' });
    expect(threads.groups).toHaveLength(1);
    expect(threads.groups![0]).toMatchObject({
      root_thread_id: SESSION,
      project_key: PROJECT.project_key,
      segment_count: 6,
      identity_quality: 'canonical',
    });

    const projects = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'project' });
    expect(projects.groups).toHaveLength(1);
    expect(projects.groups![0]).toMatchObject({
      project_key: PROJECT.project_key,
      segment_count: 6,
      thread_count: 1,
    });
  });

  it('are one thread when only the session id is known, and when nothing in view is stamped', async () => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    const sessionOnly = { session_id: SESSION, thread_kind: 'unknown', observation_kind: 'unknown' };
    await store.append(row(1, { logical_turn_id: 'turn-1' }));
    await store.append({ ...row(2, {}), metadata: { ...PROJECT, ...sessionOnly } });

    const threads = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'thread' });
    expect(threads.groups).toHaveLength(1);

    const later = await findClusters(store, {
      since: '2026-12-01T10:01:30.000Z',
      until: UNTIL,
      group_by: 'thread',
    });
    expect(later.groups).toHaveLength(1);
    expect(later.groups![0]!.group_id).toBe(threads.groups![0]!.group_id);
  });

  it('do not take a project from their session when they carry a broken one of their own', async () => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    await store.append(row(1, { logical_turn_id: 'turn-1' }));
    const broken = await store.append(row(2, { logical_turn_id: 'turn-2', project_key: null }));

    const projects = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'project' });
    const group = projects.groups!.find((candidate) => candidate.representative_atom_ids.includes(broken));
    expect(group!.project_key).toBeNull();
  });
});
