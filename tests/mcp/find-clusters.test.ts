import { describe, expect, it } from 'vitest';
import { findClusters, type FindClustersResult } from '../../src/mcp/tools/find-clusters.js';
import { getAtoms } from '../../src/mcp/tools/get-atoms.js';
import { searchMemories } from '../../src/mcp/tools/search-memories.js';
import type { CaptureEvent } from '../../src/storage/interface.js';
import { cursorFixture } from '../normalize/fixtures/cursor.js';
import { gitFixture } from '../normalize/fixtures/git.js';
import { TestStorage } from '../fixtures/storage.js';

const REPO = '/Users/redacted/Desktop/Project_echo';
const DAY = { since: '2026-05-09T00:00:00.000Z', until: '2026-05-10T00:00:00.000Z' };

function claudeTurn(
  session: string,
  timestamp: string,
  text: { user?: string; assistant?: string } = {},
  metadata: Record<string, unknown> = {},
): Omit<CaptureEvent, 'id'> {
  return {
    source: `fs:/Users/redacted/.claude/projects/-Users-redacted-Desktop-Project-echo/${session}.jsonl`,
    timestamp,
    content: `USER: ${text.user ?? 'question'}\n\nASSISTANT: ${text.assistant ?? 'answer'}`,
    metadata: {
      session_id: session,
      thread_id: session,
      root_thread_id: session,
      thread_kind: 'root',
      observation_kind: 'original',
      initiator: 'human',
      logical_turn_id: `${session}:${timestamp}`,
      canonical_root: REPO,
      project_key: `local:workspace:${REPO}`,
      ...metadata,
    },
  };
}

function commit(sha: string, timestamp: string, root = REPO): Omit<CaptureEvent, 'id'> {
  return {
    source: `git:${root}`,
    timestamp,
    content: `COMMIT ${sha.slice(0, 7)}: edit\n\n--- DIFF ---\n+line`,
    metadata: { sha, repo_root: root, files_referenced: [`${root}/src/a.ts`] },
  };
}

/** Every ID a grouped result lists, following each group's member pages. */
async function everyId(storage: TestStorage, result: FindClustersResult): Promise<string[]> {
  const ids: string[] = [];
  for (const group of result.groups) {
    ids.push(...group.representative_atom_ids);
    for (let cursor = group.membership_cursor; cursor !== null; ) {
      const page = await findClusters(storage, { cursor });
      ids.push(...page.membership_page!.atom_ids);
      cursor = page.next_cursor;
    }
  }
  return ids;
}

describe('find_clusters', () => {
  it('lists the last four hours by thread when called with nothing', async () => {
    const storage = new TestStorage();
    const now = new Date('2026-05-09T12:00:00.000Z');
    const recent = await storage.append(claudeTurn('recent', '2026-05-09T09:00:00.000Z'));
    await storage.append(claudeTurn('too-old', '2026-05-09T07:59:59.000Z'));

    const result = await findClusters(storage, {}, now);

    expect(result.query).toEqual({
      since: '2026-05-09T08:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
      repo_path: null,
      group_by: 'thread',
      representative_limit: 3,
    });
    expect(result.mode).toBe('groups');
    expect(result.groups.map((group) => group.representative_atom_ids)).toEqual([[recent]]);
    expect(result.result_caps).toEqual({
      groups_returned: 1,
      groups_total: 1,
      unique_turns_total: 1,
      segments_total: 1,
      raw_observations_total: 1,
      source_breakdown: { claude_code: 1 },
      truncated: false,
      counts_complete: true,
    });
    expect(result.warnings).toEqual([]);
  });

  it('lists a thread of any length whole: representatives, then member pages, each ID once', async () => {
    const storage = new TestStorage();
    const stored: string[] = [];
    for (let i = 0; i < 2_500; i += 1) {
      stored.push(
        await storage.append(
          claudeTurn('long', new Date(Date.parse(DAY.since) + i * 1_000).toISOString()),
        ),
      );
    }
    const result = await findClusters(storage, DAY);

    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({ unique_turn_count: 2_500, segment_count: 2_500 });
    const listed = await everyId(storage, result);
    expect(listed).toHaveLength(2_500);
    expect([...listed].sort()).toEqual([...stored].sort());
  });

  it('keeps one project when given repo_path, under its normalised spelling', async () => {
    const storage = new TestStorage();
    const other = '/Users/redacted/Desktop/Other';
    const mine = await storage.append(claudeTurn('mine', '2026-05-09T10:00:00.000Z'));
    await storage.append(
      claudeTurn('theirs', '2026-05-09T10:01:00.000Z', {}, {
        canonical_root: other,
        project_key: `local:workspace:${other}`,
      }),
    );

    for (const groupBy of ['project', 'thread'] as const) {
      const result = await findClusters(storage, { ...DAY, repo_path: `${REPO}/`, group_by: groupBy });
      expect(result.query.repo_path).toBe(REPO);
      expect(result.groups.map((group) => group.representative_atom_ids)).toEqual([[mine]]);
      expect(result.groups[0]).toMatchObject({ repo_path: REPO, canonical_root: REPO });
    }
  });

  it('refuses a relative repo_path and a timestamp without an offset', async () => {
    const storage = new TestStorage();
    await expect(findClusters(storage, { repo_path: 'Desktop/Project_echo' })).rejects.toThrow(
      'find_clusters: repo_path must be absolute',
    );
    await expect(
      findClusters(storage, { since: '2026-05-09T00:00:00', until: DAY.until }),
    ).rejects.toThrow(/since must be a valid ISO 8601 timestamp with an explicit offset/);
    await expect(findClusters(storage, { until: '2026-05-10T00:00:00' })).rejects.toThrow(
      /until must be a valid ISO 8601 timestamp with an explicit offset/,
    );
    expect(
      (await findClusters(storage, { since: DAY.since, until: '2026-05-10T00:00:00+00:00' })).warnings,
    ).toEqual([]);
  });

  it('continues only from a cursor sent by itself', async () => {
    const storage = new TestStorage();
    for (let i = 0; i < 5; i += 1) {
      await storage.append(claudeTurn('s', `2026-05-09T10:0${i}:00.000Z`));
    }
    const first = await findClusters(storage, { ...DAY, representative_limit: 2 });
    const cursor = first.groups[0]!.membership_cursor!;

    await expect(findClusters(storage, { cursor, group_by: 'thread' })).rejects.toThrow(
      'find_clusters: cursor continuation must be cursor-only; remove group_by',
    );
    await expect(findClusters(storage, { cursor: `${cursor.slice(0, -2)}xx` })).rejects.toThrow(
      /FIND_CLUSTERS_CURSOR_INVALID/,
    );
    // A cursor an earlier release issued cannot be continued, only started again.
    const earlier = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')), v: 1 }),
    ).toString('base64url');
    await expect(findClusters(storage, { cursor: earlier })).rejects.toThrow(
      /FIND_CLUSTERS_CURSOR_STALE.*restart the original discovery query without a cursor/,
    );
    const members = await findClusters(storage, { cursor });
    expect(members.mode).toBe('members');
    expect(members.query).toEqual(first.query);
    expect(members.membership_page).toMatchObject({ atoms_returned: 3, atoms_total: 5 });

    await storage.append(claudeTurn('s', '2026-05-09T10:09:00.000Z'));
    await expect(findClusters(storage, { cursor })).rejects.toThrow(/FIND_CLUSTERS_CURSOR_STALE/);
  });

  it('does not let raw file-watcher rows crowd turns out of the window', async () => {
    // More newer raw rows than the window's row budget admits.
    const storage = new TestStorage();
    for (let i = 0; i < 3; i += 1) {
      await storage.append(claudeTurn('s', `2026-05-09T10:0${i}:00.000Z`));
    }
    const base = Date.parse('2026-05-09T11:00:00.000Z');
    for (let i = 0; i < 8_100; i += 1) {
      await storage.append({
        source: `fs:/Users/redacted/Library/Application Support/Cursor/x/${i}.vscdb`,
        timestamp: new Date(base + i * 100).toISOString(),
        content: JSON.stringify({ event_type: 'change', path: `/Users/redacted/x/${i}` }),
        metadata: { surface: 'fs', file_kind: 'cursor-workspace' },
      });
    }
    const result = await findClusters(storage, DAY);
    expect(result.result_caps).toMatchObject({ segments_total: 3, truncated: false });
  });
});

describe('find_clusters over historical rows', () => {
  async function ledger(): Promise<{ storage: TestStorage; ids: Record<string, string> }> {
    const storage = new TestStorage();
    const ids: Record<string, string> = {};
    const withoutId = ({ source, content, metadata }: CaptureEvent): Omit<CaptureEvent, 'id' | 'timestamp'> => ({
      source,
      content,
      ...(metadata !== undefined ? { metadata } : {}),
    });
    ids['session'] = await storage.append(claudeTurn('s1', '2026-05-09T10:00:00.000Z'));
    // A row of the same session stored before capture stamped threads or projects.
    ids['unstamped'] = await storage.append({
      source: 'fs:/Users/redacted/.claude/projects/-x/s1.jsonl',
      timestamp: '2026-05-09T10:05:00.000Z',
      content: 'USER: older row\n\nASSISTANT: ok',
      metadata: { session_id: 's1' },
    });
    ids['commit-a'] = await storage.append(commit('a'.repeat(40), '2026-05-09T10:10:00.000Z'));
    ids['commit-b'] = await storage.append(commit('b'.repeat(40), '2026-05-09T10:20:00.000Z'));
    ids['legacy-commit'] = await storage.append({
      ...withoutId(gitFixture),
      timestamp: '2026-05-09T10:30:00.000Z',
    });
    ids['cursor'] = await storage.append({
      ...withoutId(cursorFixture),
      timestamp: '2026-05-09T10:40:00.000Z',
    });
    ids['granola'] = await storage.append({
      source: 'api:granola',
      timestamp: '2026-05-09T10:50:00.000Z',
      content: '## Customer call',
      metadata: { note_id: 'note_1', granola_atom_type: 'summary' },
    });
    ids['coord'] = await storage.append({
      source: 'coord:strategist',
      timestamp: '2026-05-09T10:55:00.000Z',
      content: 'coordination row',
      metadata: { surface: 'coord' },
    });
    return { storage, ids };
  }

  it('lists every turn, commit and note once in each view, under the identity it stored', async () => {
    const { storage, ids } = await ledger();
    const listedIds = Object.entries(ids)
      .filter(([name]) => name !== 'coord')
      .map(([, id]) => id);
    for (const groupBy of ['project', 'thread'] as const) {
      const result = await findClusters(storage, { ...DAY, group_by: groupBy });
      expect(result.warnings).toEqual([]);
      expect([groupBy, (await everyId(storage, result)).sort()]).toEqual([
        groupBy,
        [...listedIds].sort(),
      ]);
    }

    const threads = await findClusters(storage, DAY);
    const groupOf = (name: string) =>
      threads.groups.find((group) => group.representative_atom_ids.includes(ids[name]!))!;
    expect(groupOf('session')).toMatchObject({ provider: 'claude_code', root_thread_id: 's1' });
    // No stored project, so it is not given the session's: it is that thread's group of such rows.
    expect(groupOf('unstamped')).toMatchObject({ provider: 'claude_code', project_key: null });
    expect(groupOf('commit-a')).toMatchObject({
      project_key: `local:workspace:${REPO}`,
      source_breakdown: { git: 2 },
      identity_quality: 'fallback',
    });
    expect(groupOf('cursor')).toMatchObject({ provider: 'cursor', source_breakdown: { cursor: 1 } });
    expect(groupOf('granola')).toMatchObject({ project_key: null, source_breakdown: { granola: 1 } });
  });

  it('lists a project\'s commits with its sessions in the project view', async () => {
    const { storage, ids } = await ledger();
    const result = await findClusters(storage, { ...DAY, group_by: 'project', repo_path: REPO });
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0]).toMatchObject({
      repo_path: REPO,
      source_breakdown: { claude_code: 1, git: 2 },
      thread_count: 2,
    });
    expect((await everyId(storage, result)).sort()).toEqual(
      [ids['session']!, ids['commit-a']!, ids['commit-b']!].sort(),
    );
  });

  it('leaves every row readable by search and get_atoms, listed or not', async () => {
    const { storage, ids } = await ledger();
    const read = await getAtoms(storage, { atom_ids: Object.values(ids) });
    expect(read.atoms.map((atom) => atom.id)).toEqual(Object.values(ids));
    expect(read.atoms_missing).toBe(0);

    const commits = await searchMemories(storage, { query: 'COMMIT', source_app: 'git' });
    expect(commits.matches.map((match) => match.id).sort()).toEqual(
      [ids['commit-a']!, ids['commit-b']!, ids['legacy-commit']!].sort(),
    );
    const coord = await searchMemories(storage, { source_prefix: 'coord:' });
    expect(coord.matches.map((match) => match.id)).toEqual([ids['coord']]);
  });
});

describe('find_clusters: the unanswered question of a thread', () => {
  it('names the thread\'s last turn when the assistant ended it on a question, until the person answers', async () => {
    const storage = new TestStorage();
    await storage.append(claudeTurn('q', '2026-05-09T10:00:00.000Z'));
    const asked = await storage.append(
      claudeTurn('q', '2026-05-09T10:05:00.000Z', { assistant: 'Should I rebase onto main?' }),
    );
    await storage.append(
      claudeTurn('other', '2026-05-09T10:06:00.000Z', { assistant: 'TODO: follow up tomorrow.' }),
    );

    const open = await findClusters(storage, DAY);
    expect(open.groups.map((group) => group.unanswered_question_atom_id)).toEqual([undefined, asked]);

    await storage.append(claudeTurn('q', '2026-05-09T11:00:00.000Z', { user: 'Yes, rebase.' }));
    const answered = await findClusters(storage, DAY);
    expect(answered.groups.map((group) => group.unanswered_question_atom_id)).toEqual([
      undefined,
      undefined,
    ]);
    // The same thread seen before the answer was given still ends on the question.
    const earlier = await findClusters(storage, { ...DAY, until: '2026-05-09T10:30:00.000Z' });
    expect(earlier.groups.map((group) => group.unanswered_question_atom_id)).toEqual([undefined, asked]);
  });

  it('reads a long reply stored as parts in the order they were stored', async () => {
    const storage = new TestStorage();
    const ends: string[] = [];
    for (let i = 0; i < 8; i += 1) {
      // Parts of one record share its time and its end offset.
      const part = (second: number, assistant: string, partsAfter: number) =>
        storage.append(
          claudeTurn(`parts-${i}`, `2026-05-09T10:00:0${second}.000Z`, { assistant }, {
            logical_turn_id: `turn-${i}`,
            occurred_at: '2026-05-09T10:00:00.000Z',
            byte_offset: 999,
            ...(partsAfter > 0 ? { parts_after: partsAfter } : {}),
          }),
        );
      await part(1, `long text ${i}`, 1);
      ends.push(await part(2, 'end. Shall I?', 0));
    }
    const result = await findClusters(storage, DAY);
    expect(result.groups.map((group) => group.unanswered_question_atom_id).sort()).toEqual(
      [...ends].sort(),
    );
  });
});
