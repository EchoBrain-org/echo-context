import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { echoResolveMru } from '../../src/mcp/tools/echo-resolve-mru.js';
import { findClusters } from '../../src/mcp/tools/find-clusters.js';
import { searchMemories } from '../../src/mcp/tools/search-memories.js';
import { waitForNewTurns } from '../../src/mcp/tools/wait-for-new-turns.js';
import { projectKeyForCanonicalRoot, resolveCanonicalRoot } from '../../src/project-identity.js';
import type { StorageSelectPageObservation } from '../../src/storage/budgets.js';
import type { CaptureEvent } from '../../src/storage/interface.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { captureOutput } from '../fixtures/output.js';
import {
  createScratchHome,
  startScratchRuntime,
  type ScratchHome,
  type ScratchRuntime,
} from '../fixtures/scratch-runtime.js';
import { seedClaudeSession, seedCodexSession } from '../fixtures/sessions.js';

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
      expect(result.groups[0]).toMatchObject({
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
    expect(result.groups[0]).toMatchObject({
      unique_turn_count: 4,
      segment_count: 4,
      raw_observation_count: 8,
    });
  });

  it('lists a turn once when a later pass stored it again with only its metadata changed', async () => {
    const turns = [1, 2, 3, 4].map((minute) =>
      row(minute, {
        logical_turn_id: `turn-${minute}`,
        model: 'm1',
        git: { repository_url: 'https://user:token@example.com/x/proj.git' },
      }),
    );
    const store = await seeded([
      ...turns,
      ...turns.map((turn) => ({
        ...turn,
        metadata: {
          ...turn.metadata,
          source_generation: 1,
          model: 'm2',
          git: { repository_url: 'https://example.com/x/proj.git' },
        },
      })),
    ]);

    const result = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'thread' });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      unique_turn_count: 4,
      segment_count: 4,
      raw_observation_count: 8,
    });
  });

  it('lists both versions of a turn stored at one place, and counts the turn once', async () => {
    const turns = [1, 2, 3].map((minute) => row(minute, { logical_turn_id: `turn-${minute}` }));
    const changed = turns.map((turn, index) => ({
      ...turn,
      content: index === 0 ? turn.content.replace('answer', 'another answer') : turn.content,
      metadata: {
        ...turn.metadata,
        source_generation: 1,
        ...(index === 1 ? { tool_calls: [{ name: 'Bash', call_id: 'c1', output: 'changed' }] } : {}),
      },
    }));
    const store = await seeded([...turns, ...changed]);

    const result = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'thread' });
    expect(result.groups).toHaveLength(1);
    // The first two turns were stored again saying something else; the third
    // was stored again unchanged.
    expect(result.groups[0]).toMatchObject({
      unique_turn_count: 3,
      segment_count: 5,
      raw_observation_count: 6,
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
      for (const group of result.groups) {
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
    // A row that stored only a directory is in that directory's workspace.
    expect(unscoped['repo_root_only']).toBe(projectKeyForCanonicalRoot(repo));
    expect(unscoped['repo_root_only_subdirectory']).toBe(projectKeyForCanonicalRoot(subdir));
  });

  it('joins an old row at a workspace\'s own directory to that workspace, and marks a group of only old rows', async () => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    const thread = (session: string) => ({
      session_id: session,
      thread_kind: 'root',
      thread_id: session,
      root_thread_id: session,
      observation_kind: 'original',
    });
    const at = (minute: number, session: string, project: Record<string, unknown>) => ({
      source: `fs:/Users/dev/.claude/projects/-x/${session}.jsonl`,
      timestamp: `2026-12-01T10:0${minute}:00.000Z`,
      content: `USER: q${minute}\n\nASSISTANT: a${minute}`,
      metadata: { ...thread(session), ...project, logical_turn_id: `turn-${minute}` },
    });
    await store.append(at(1, 'old-root', { repo_root: '/srv/repo' }));
    await store.append(at(2, 'old-subdir', { repo_root: '/srv/repo/packages/api' }));
    await store.append(
      at(3, 'current', {
        repo_root: '/srv/repo/packages/api',
        canonical_root: '/srv/repo',
        project_key: 'local:workspace:/srv/repo',
      }),
    );

    const result = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'project' });
    expect(
      result.groups.map((group) => [group.project_key, group.segment_count, group.identity_quality]).sort(),
    ).toEqual([
      ['local:workspace:/srv/repo', 2, 'canonical'],
      ['local:workspace:/srv/repo/packages/api', 1, 'fallback'],
    ]);
  });
});

// Rows stored by 0.1.0-beta.10 and earlier sit beside stamped rows of the
// same session with no thread ids, and some with no project either. They are
// copies of API requests that release stored as extra turns.
describe('rows of one session', () => {
  const stores: SqliteStorage[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
  });

  it('share a thread whether or not each one carries thread ids, and a row with no project is given none', async () => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    const unstamped = { session_id: SESSION, thread_kind: 'unknown', observation_kind: 'unknown' };
    const ids = {
      stamped: await store.append(row(1, { logical_turn_id: 'turn-1' })),
      noThreadIds: await store.append({ ...row(2, {}), metadata: { ...PROJECT, ...unstamped } }),
      noProject: await store.append({ ...row(3, {}), metadata: unstamped }),
      later: await store.append(row(4, { logical_turn_id: 'turn-4' })),
    };

    for (const window of [SINCE, '2026-12-01T10:01:30.000Z', '2026-12-01T10:02:30.000Z']) {
      const groupsOf = async (group_by: 'thread' | 'project') =>
        (await findClusters(store, { since: window, until: UNTIL, group_by, representative_limit: 10 }))
          .groups!;
      const threads = await groupsOf('thread');
      const withProject = threads.find((group) => group.project_key === PROJECT.project_key)!;
      // Every row that names the project is in the session's one thread there.
      expect(withProject.representative_atom_ids).toContain(ids.later);
      expect(withProject.representative_atom_ids.includes(ids.noThreadIds)).toBe(
        window !== '2026-12-01T10:02:30.000Z',
      );
      // Whatever else the query returned, the row with no project has none.
      for (const groups of [threads, await groupsOf('project')]) {
        const holder = groups.find((group) => group.representative_atom_ids.includes(ids.noProject));
        expect(holder === undefined ? null : holder.project_key, window).toBeNull();
        expect(groups.filter((group) => group.project_key === PROJECT.project_key)).toHaveLength(1);
      }
    }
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

  it('are given no project when the one they carry is unusable', async () => {
    const store = new SqliteStorage(':memory:');
    stores.push(store);
    await store.append(row(1, { logical_turn_id: 'turn-1' }));
    const broken = await store.append(row(2, { logical_turn_id: 'turn-2', project_key: null }));

    const projects = await findClusters(store, { since: SINCE, until: UNTIL, group_by: 'project' });
    const group = projects.groups!.find((candidate) => candidate.representative_atom_ids.includes(broken));
    expect(group!.project_key).toBeNull();
  });
});

// The scratch home keeps its sessions in `claude-projects/` and
// `codex-sessions/`: neither path says which app wrote the files.
describe('sessions captured from a directory that does not name its app', () => {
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

  const call = async (tool: string, args: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const result = await daemon!.callTool(tool, args);
    expect(result.isError, result.text).toBe(false);
    return JSON.parse(result.text) as Record<string, unknown>;
  };

  it('are found by app name in every tool, and every stored row says its app, project and thread', async () => {
    const requestCopy = JSON.stringify({
      type: 'api-request-blob',
      sessionId: 'c1a0de00-0000-4000-8000-000000000001',
      hash: 'h',
      message: { role: 'user', content: 'a copy of the request, not a turn' },
    });
    const files = {
      claude_code: seedClaudeSession(scratch.claudeProjectsDir, {
        id: 'c1a0de00-0000-4000-8000-000000000001',
        turns: [
          { user: 'first prompt', assistant: 'first reply' },
          { raw: requestCopy },
          { user: 'second prompt', assistant: 'second reply' },
        ],
      }),
      codex: seedCodexSession(scratch.codexSessionsDir, {
        id: '019f5f43-20f0-7000-8000-0000000000c1',
        turns: [{ user: 'codex prompt', assistant: 'codex reply' }],
      }),
    };
    daemon = await startScratchRuntime(scratch);

    for (const [app, file] of Object.entries(files)) {
      const found = (await call('search_memories', { source_app: app })) as {
        matches: { source: string; metadata: Record<string, unknown> }[];
      };
      expect(found.matches.length, app).toBe(app === 'codex' ? 1 : 2);
      for (const match of found.matches) {
        expect(match.source).toBe(`fs:${file}`);
        expect(match.metadata).toMatchObject({
          source_app: app,
          project_key: expect.stringMatching(/^local:workspace:/),
          root_thread_id: expect.any(String),
          thread_id: expect.any(String),
        });
      }

      const newest = (await call('echo_resolve_mru', { sources: [app] })) as {
        sources: Record<string, { source: string } | null>;
      };
      expect(newest.sources[app]?.source, app).toBe(`fs:${file}`);

      const woken = (await call('wait_for_new_turns', {
        sources: [app],
        since: '2026-01-01T00:00:00.000Z',
        timeout: 0,
      })) as { turn_ids: string[] };
      expect(woken.turn_ids, app).toHaveLength(found.matches.length);
    }

    const threads = (await call('find_clusters', {
      since: '2026-08-03T00:00:00.000Z',
      until: '2026-08-04T00:00:00.000Z',
      group_by: 'thread',
    })) as { groups: { provider: string; unique_turn_count: number }[] };
    expect(
      threads.groups.map((group) => [group.provider, group.unique_turn_count]).sort(),
    ).toEqual([
      ['claude_code', 2],
      ['codex', 1],
    ]);
  });
});

// AGENTS.md: "Keep query/startup memory bounded regardless of database or
// source-history size." Asking for a quiet app must not read a busy one.
describe('asking for one app behind a busier one', () => {
  it('reads only that app\'s rows, in search, most-recent lookup and wait alike', async () => {
    const read: StorageSelectPageObservation[] = [];
    const store = new SqliteStorage(':memory:', { onSelectPage: (page) => read.push(page) });
    try {
      for (let n = 0; n < 3000; n += 1) {
        await store.append({
          source: `fs:/Users/dev/.codex/sessions/2026/12/01/rollout-${n % 7}.jsonl`,
          timestamp: new Date(Date.parse('2026-12-01T00:00:00.000Z') + n * 1000).toISOString(),
          content: `USER: busy ${n}\n\nASSISTANT: ok`,
          metadata: { session_id: `s-${n % 7}` },
        });
      }
      const quiet = await store.append({
        source: 'api:granola',
        timestamp: '2026-11-01T00:00:00.000Z',
        content: 'an old note',
        metadata: { note_id: 'n1' },
      });
      const rowsRead = async (call: () => Promise<unknown>): Promise<number> => {
        read.length = 0;
        await call();
        return read
          .filter((page) => page.phase === 'descriptor')
          .reduce((sum, page) => sum + page.rows, 0);
      };

      expect(
        await rowsRead(async () => {
          const found = await searchMemories(store, { source_app: 'granola' });
          expect(found.matches.map((match) => match.id)).toEqual([quiet]);
        }),
      ).toBe(1);
      expect(
        await rowsRead(async () => {
          const newest = await echoResolveMru(store, { sources: ['granola'] });
          expect(newest.sources['granola']).toEqual({ source: 'api:granola', filter: {} });
        }),
      ).toBe(1);
      expect(
        await rowsRead(async () => {
          const woken = await waitForNewTurns(store, {
            sources: ['granola'],
            since: '2026-10-01T00:00:00.000Z',
            timeout: 0,
          });
          expect(woken.turn_ids).toEqual([quiet]);
        }),
      ).toBe(1);
      expect(
        await rowsRead(() => echoResolveMru(store, { sources: ['cursor'] })),
      ).toBe(0);
    } finally {
      store.close();
    }
  });
});
