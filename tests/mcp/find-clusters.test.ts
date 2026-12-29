import { describe, expect, it } from 'vitest';
import { RESULT_BYTE_CEILING } from '../../src/mcp/wire-shape/caps.js';
import {
  findClusters,
} from '../../src/mcp/tools/find-clusters.js';
import { MemoryStorage } from '../../src/storage/memory.js';
import { normalizeEvent } from '../../src/context-adapters/normalization.js';
import { buildRecentWorkContext } from '../../src/trace/index.js';
import type { CaptureEvent } from '../../src/storage/interface.js';

const PROJECT_ECHO = '/Users/redacted/Desktop/Project_echo';

function claudeCodeTurn(i: number, filePath: string, ts: string): Omit<CaptureEvent, 'id'> {
  // Mirror the shape claude_code/extractor produces: a USER+ASSISTANT pair
  // bag with a `files_referenced` artifact keying the cluster.
  const rootThreadId = `fixture-root:${filePath}`;
  return {
    source: `fs:/Users/redacted/.claude/projects/-Users-redacted-Desktop-Project-echo/sess-${i}.jsonl`,
    timestamp: ts,
    content: `USER: question ${i}\n\nASSISTANT: working on ${filePath}`,
    metadata: {
      surface: 'claude_code',
      files_referenced: [filePath],
      cwd: PROJECT_ECHO,
      session_id: rootThreadId,
      thread_id: rootThreadId,
      root_thread_id: rootThreadId,
      thread_kind: 'root',
      observation_kind: 'original',
      initiator: 'human',
      turn_index: 0,
    },
  };
}

function gitCommit(i: number, filePath: string, ts: string): Omit<CaptureEvent, 'id'> {
  return {
    source: `git:${PROJECT_ECHO}`,
    timestamp: ts,
    content: `commit ${i}: edit ${filePath}`,
    metadata: {
      surface: 'git',
      files_referenced: [filePath],
      sha: `c0ffee${i.toString().padStart(2, '0')}`,
    },
  };
}

describe('find_clusters', () => {
  it('returns FULL atom_ids per cluster — fails the skeleton-wire 50-cap when cluster size > 50 (the load-bearing fix)', async () => {
    // All atoms share one file artifact within the cluster-gap window, so they
    // form one cluster.
    const store = new MemoryStorage();
    const sharedFile = `${PROJECT_ECHO}/src/big.ts`;
    const N = 75;
    for (let i = 0; i < N; i++) {
      const ts = `2026-05-09T10:${(i % 60).toString().padStart(2, '0')}:${Math.floor(i / 60)
        .toString()
        .padStart(2, '0')}.000Z`;
      await store.append(claudeCodeTurn(i, sharedFile, ts));
    }

    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    });

    const bigCluster = r.clusters.find((c) => c.atom_ids.length >= N);
    expect(bigCluster).toBeDefined();
    expect(bigCluster!.atom_ids.length).toBe(N);
  });

  it('graph-membership equality with the un-clipped trace builder (acceptance #1)', async () => {
    const store = new MemoryStorage();
    const fileA = `${PROJECT_ECHO}/src/a.ts`;
    const fileB = `${PROJECT_ECHO}/src/b.ts`;
    for (let i = 0; i < 5; i++) {
      await store.append(
        claudeCodeTurn(100 + i, fileA, `2026-05-09T10:${i.toString().padStart(2, '0')}:00.000Z`),
      );
    }
    await store.append(gitCommit(1, fileA, '2026-05-09T10:30:00.000Z'));
    for (let i = 0; i < 3; i++) {
      await store.append(
        claudeCodeTurn(200 + i, fileB, `2026-05-09T11:${i.toString().padStart(2, '0')}:00.000Z`),
      );
    }

    const since = '2026-05-09T09:00:00.000Z';
    const until = '2026-05-09T12:00:00.000Z';

    const events = await store.query({
      since,
      until,
      limit: 1000,
      exclude_metadata_surface: ['fs'],
    });
    const referenceRwc = buildRecentWorkContext(
      events,
      { since, until, limit: 500, format: 'full' },
      normalizeEvent,
    );

    const r = await findClusters(store, { since, until });

    const refIdentities = referenceRwc.clusters.map((c) => ({
      key: [...c.atom_ids].sort().join(','),
      rank: c.rank,
      size: c.atom_ids.length,
    }));
    const ourIdentities = r.clusters.map((c) => ({
      key: [...c.atom_ids].sort().join(','),
      rank: c.rank,
      size: c.atom_ids.length,
    }));

    expect(new Set(ourIdentities.map((c) => c.key))).toEqual(
      new Set(refIdentities.map((c) => c.key)),
    );
    const refByKey = new Map(refIdentities.map((c) => [c.key, c.rank]));
    for (const our of ourIdentities) {
      expect(our.rank).toBe(refByKey.get(our.key));
    }
  });

  it('cost target — < 10k chars envelope on a 24h-lookback, multi-cluster fixture', async () => {
    const store = new MemoryStorage();
    const baseHour = 10;
    for (let cluster = 0; cluster < 5; cluster++) {
      const file = `${PROJECT_ECHO}/src/feature_${cluster}.ts`;
      for (let i = 0; i < 20; i++) {
        const minute = i % 60;
        const second = i;
        const ts = `2026-05-09T${(baseHour + cluster).toString().padStart(2, '0')}:${minute
          .toString()
          .padStart(2, '0')}:${(second % 60).toString().padStart(2, '0')}.000Z`;
        await store.append(claudeCodeTurn(cluster * 100 + i, file, ts));
      }
    }

    const r = await findClusters(store, {
      since: '2026-05-09T00:00:00.000Z',
      until: '2026-05-10T00:00:00.000Z',
    });

    const envelopeBytes = JSON.stringify(r).length;
    expect(envelopeBytes).toBeLessThan(10_000);
    expect(r.clusters.length).toBeGreaterThan(0);
  });

  it('result_caps mirrors the trace builder truncation summary (renamed from `truncation`)', async () => {
    const store = new MemoryStorage();
    const file = `${PROJECT_ECHO}/src/y.ts`;
    for (let i = 0; i < 8; i++) {
      await store.append(
        claudeCodeTurn(i, file, `2026-05-09T10:${i.toString().padStart(2, '0')}:00.000Z`),
      );
    }
    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    });
    expect(r.result_caps.clusters_returned).toBe(r.clusters.length);
    expect(r.result_caps.atoms_returned).toBe(
      r.clusters.reduce((s, c) => s + c.atom_ids.length, 0),
    );
    expect(typeof r.result_caps.clusters_total).toBe('number');
    expect(typeof r.result_caps.atoms_total_in_window).toBe('number');
    expect(typeof r.result_caps.truncated).toBe('boolean');
  });

  it('does not invent labels from opaque conversation UUIDs', async () => {
    const store = new MemoryStorage();
    const sessionId = '11111111-2222-3333-4444-555555555555';
    for (let i = 0; i < 2; i++) {
      await store.append({
        source: `fs:/Users/redacted/.claude/projects/-Users-redacted-Desktop-Project-echo/${sessionId}.jsonl`,
        timestamp: `2026-05-09T10:0${i}:00.000Z`,
        content: `USER: question ${i}\n\nASSISTANT: answer ${i}`,
        metadata: {
          session_id: sessionId,
          turn_index: i,
        },
      });
    }
    const params = {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    };

    const r = await findClusters(store, params);

    expect(r.clusters[0]!.label).toBeUndefined();
  });

  it('a large cluster carries its full ID list and every open-loop hint', async () => {
    const store = new MemoryStorage();
    const sharedFile = `${PROJECT_ECHO}/src/giant.ts`;
    const startMs = Date.parse('2026-05-09T10:00:00.000Z');
    const N = 510;
    const ids: string[] = [];
    for (let i = 0; i < N; i++) {
      const turn = claudeCodeTurn(i, sharedFile, new Date(startMs + i * 5_000).toISOString());
      turn.content = `USER: we will follow up later on iteration ${i}\n\nASSISTANT: noted`;
      ids.push(await store.append(turn));
    }

    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    });

    expect(r.clusters).toHaveLength(1);
    const cluster = r.clusters[0]!;
    expect([...cluster.atom_ids].sort()).toEqual([...ids].sort());
    expect(cluster.source_breakdown).toEqual({ claude_code: N });
    expect(cluster.open_loop_hints.length).toBeGreaterThan(30);
    expect(Object.keys(cluster).sort()).toEqual([
      'atom_ids',
      'cluster_id',
      'label',
      'open_loop_hints',
      'rank',
      'rank_reason',
      'source_breakdown',
      'time_range',
    ]);
    expect(r.result_caps).toMatchObject({ atoms_returned: N, truncated: false });
    expect(r.warnings).toEqual([]);
    expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
  });

  it('leaves out whole lowest-ranked clusters when the response exceeds the ceiling, and says so', async () => {
    const store = new MemoryStorage();
    const CLUSTERS = 60;
    const ATOMS_PER_CLUSTER = 15;
    for (let cluster = 0; cluster < CLUSTERS; cluster++) {
      const file = `${PROJECT_ECHO}/src/qheavy_${cluster}.ts`;
      const start = Date.parse('2026-05-09T00:00:00.000Z') + cluster * 20 * 60_000;
      for (let i = 0; i < ATOMS_PER_CLUSTER; i++) {
        const ts = new Date(start + i * 14_000).toISOString();
        const t = claudeCodeTurn(cluster * 1000 + i, file, ts);
        t.content = `USER: still confused about ${file}?\n\nASSISTANT: not sure either, what about iteration ${i}?`;
        await store.append(t);
      }
    }

    const r = await findClusters(store, {
      since: '2026-05-09T00:00:00.000Z',
      until: '2026-05-10T00:00:00.000Z',
    });

    expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
    expect(r.clusters.length).toBeGreaterThan(0);
    expect(r.clusters.length).toBeLessThan(CLUSTERS);
    expect(r.clusters.map((cluster) => cluster.rank)).toEqual(
      r.clusters.map((_, index) => index + 1),
    );
    expect(r.clusters.every((cluster) => cluster.atom_ids.length === ATOMS_PER_CLUSTER)).toBe(true);
    expect(r.result_caps).toMatchObject({
      clusters_returned: r.clusters.length,
      clusters_total: CLUSTERS,
      truncated: true,
    });
    expect(r.warnings).toEqual([
      expect.stringContaining(
        `[FIND_CLUSTERS_RESPONSE_CAP] response retained the ${r.clusters.length} highest-ranked of ${CLUSTERS} clusters`,
      ),
    ]);
  });

  it('a cluster larger than one result is left out with a pointer to group_by, which pages every ID', async () => {
    const store = new MemoryStorage();
    const sharedFile = `${PROJECT_ECHO}/src/over-ceiling.ts`;
    const startMs = Date.parse('2026-05-09T10:00:00.000Z');
    const N = 900;
    const ids: string[] = [];
    for (let i = 0; i < N; i++) {
      const turn = claudeCodeTurn(i, sharedFile, new Date(startMs + i * 5_000).toISOString());
      turn.content = `USER: we will follow up later on iteration ${i}\n\nASSISTANT: noted`;
      ids.push(await store.append(turn));
    }
    const params = { since: '2026-05-09T09:00:00.000Z', until: '2026-05-09T12:00:00.000Z' };

    const r = await findClusters(store, params);
    expect(r.clusters).toEqual([]);
    expect(r.result_caps).toMatchObject({ clusters_returned: 0, clusters_total: 1, truncated: true });
    expect(r.warnings.join('\n')).toMatch(/\[FIND_CLUSTERS_RESPONSE_CAP\].*group_by/);

    const groups = await findClusters(store, { ...params, group_by: 'thread' });
    const seen = [...groups.groups![0]!.representative_atom_ids];
    let cursor = groups.groups![0]!.membership_cursor;
    while (cursor !== null) {
      const page: Awaited<ReturnType<typeof findClusters>> = await findClusters(store, { cursor });
      expect(Buffer.byteLength(JSON.stringify(page), 'utf8')).toBeLessThanOrEqual(
        RESULT_BYTE_CEILING,
      );
      seen.push(...page.membership_page!.atom_ids);
      cursor = page.next_cursor ?? null;
    }
    expect(seen.sort()).toEqual([...ids].sort());
  });

  it('AC4: repo_path passes through to recent_work_context and scopes the candidate set', async () => {
    const store = new MemoryStorage();
    const targetRepo = '/Users/x/Desktop/Project_echo';
    const otherRepo = '/Users/x/Desktop/Other';
    const targetFile = `${targetRepo}/src/a.ts`;
    const otherFile = `${otherRepo}/src/b.ts`;
    for (let i = 0; i < 3; i++) {
      const ts = `2026-05-09T10:${(i * 5).toString().padStart(2, '0')}:00.000Z`;
      await store.append({
        source: `fs:/Users/redacted/.claude/projects/-Users-x-Desktop-Project-echo/sess-${i}.jsonl`,
        timestamp: ts,
        content: `USER: q${i}\n\nASSISTANT: a${i}`,
        metadata: {
          surface: 'claude_code',
          repo_root: targetRepo,
          files_referenced: [targetFile],
          cwd: targetRepo,
          session_id: `sess-${i}`,
        },
      });
      await store.append({
        source: `fs:/Users/redacted/.claude/projects/-Users-x-Desktop-Other/sess-${i + 100}.jsonl`,
        timestamp: ts,
        content: `USER: q${i}\n\nASSISTANT: a${i}`,
        metadata: {
          surface: 'claude_code',
          repo_root: otherRepo,
          files_referenced: [otherFile],
          cwd: otherRepo,
          session_id: `sess-${i + 100}`,
        },
      });
    }
    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
      repo_path: targetRepo,
    });
    expect(r.query.repo_path).toBe(targetRepo);
    const allAtomIds = r.clusters.flatMap((c) => c.atom_ids);
    const matching = await store.getByIds(allAtomIds);
    expect(matching.length).toBeGreaterThan(0);
    for (const a of matching) {
      expect(a.metadata?.['repo_root']).toBe(targetRepo);
    }
  });

  it('AC4: query.repo_path is null in baseline (no repo_path passed)', async () => {
    const store = new MemoryStorage();
    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    });
    expect(r.query.repo_path).toBeNull();
  });

  it('AC4: trailing-slash repo_path normalises to no-slash form', async () => {
    const store = new MemoryStorage();
    const targetRepo = '/Users/x/Project_echo';
    for (let i = 0; i < 2; i++) {
      const ts = `2026-05-09T10:${(i * 5).toString().padStart(2, '0')}:00.000Z`;
      await store.append({
        source: `fs:/Users/redacted/.claude/projects/sess-${i}.jsonl`,
        timestamp: ts,
        content: `USER: q${i}\n\nASSISTANT: a${i}`,
        metadata: {
          surface: 'claude_code',
          repo_root: targetRepo,
          files_referenced: [`${targetRepo}/a.ts`],
          cwd: targetRepo,
          session_id: `sess-${i}`,
        },
      });
    }
    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
      repo_path: `${targetRepo}/`,
    });
    expect(r.query.repo_path).toBe(targetRepo);
    expect(r.clusters.length).toBeGreaterThan(0);
  });

});

describe('Item 038 / AC3 — find_clusters({repo_path}) inherits 037 forwarding', () => {
  it('cross-source scopes by metadata.repo_root through the new internal engine', async () => {
    const store = new MemoryStorage();
    const repoA = PROJECT_ECHO;
    const repoB = '/Users/redacted/Desktop/Other_repo';
    for (let i = 0; i < 3; i++) {
      const ts = `2026-05-09T10:0${i}:00.000Z`;
      const ev = claudeCodeTurn(i, `${repoA}/src/x.ts`, ts);
      (ev.metadata as Record<string, unknown>)['repo_root'] = repoA;
      await store.append(ev);
    }
    for (let i = 0; i < 2; i++) {
      const ts = `2026-05-09T10:1${i}:00.000Z`;
      const ev = claudeCodeTurn(100 + i, `${repoB}/src/y.ts`, ts);
      (ev.metadata as Record<string, unknown>)['repo_root'] = repoB;
      // Adjust source so the find_clusters trace input picks both as cc atoms.
      ev.source = `fs:/Users/redacted/.claude/projects/-Users-redacted-Desktop-Other-repo/sess-${100 + i}.jsonl`;
      await store.append(ev);
    }

    const rA = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
      repo_path: repoA,
    });
    expect(rA.query.repo_path).toBe(repoA);
    const allAtomIdsA = rA.clusters.flatMap((c) => c.atom_ids);
    expect(rA.result_caps.atoms_returned).toBeGreaterThan(0);
    expect(rA.result_caps.atoms_returned).toBeLessThanOrEqual(3);
    expect(allAtomIdsA.length).toBeLessThanOrEqual(3);
  });
});

describe('find_clusters — cluster engine contract', () => {
  const file = `${PROJECT_ECHO}/src/gap.ts`;

  async function sixHoursApart(): Promise<MemoryStorage> {
    const store = new MemoryStorage();
    await store.append(claudeCodeTurn(1, file, '2026-05-09T02:00:00.000Z'));
    await store.append(claudeCodeTurn(2, file, '2026-05-09T08:00:00.000Z'));
    return store;
  }

  it('keeps the four-hour grouping gap whatever the lookback span', async () => {
    const store = await sixHoursApart();
    for (const since of ['2026-05-09T00:00:00.000Z', '2026-05-03T00:00:00.000Z']) {
      const r = await findClusters(store, { since, until: '2026-05-10T00:00:00.000Z' });
      expect(r.query.window_hours).toBe(4);
      expect(r.clusters).toHaveLength(2);
    }
  });

  it('lets explicit window_hours widen the grouping gap', async () => {
    const r = await findClusters(await sixHoursApart(), {
      since: '2026-05-09T00:00:00.000Z',
      until: '2026-05-10T00:00:00.000Z',
      window_hours: 8,
    });
    expect(r.query.window_hours).toBe(8);
    expect(r.clusters).toHaveLength(1);
  });

  it('rejects a relative repo_path', async () => {
    await expect(
      findClusters(new MemoryStorage(), { repo_path: 'Desktop/Project_echo' }),
    ).rejects.toThrow(/repo_path/);
  });

  it('rejects offset-less timestamps and accepts explicit offsets', async () => {
    const store = new MemoryStorage();
    await expect(
      findClusters(store, { since: '2026-05-09T00:00:00', until: '2026-05-10T00:00:00.000Z' }),
    ).rejects.toThrow(/since must be a valid ISO 8601 timestamp with an explicit offset/);
    await expect(
      findClusters(store, { group_by: 'project', until: '2026-05-10T00:00:00' }),
    ).rejects.toThrow(/until must be a valid ISO 8601 timestamp with an explicit offset/);
    const explicit = await findClusters(store, {
      since: '2026-05-09T00:00:00.000Z',
      until: '2026-05-10T00:00:00+00:00',
    });
    expect(explicit.warnings).toEqual([]);
  });

  it('counts every source in the window', async () => {
    const store = new MemoryStorage();
    for (let i = 0; i < 3; i++) {
      await store.append(claudeCodeTurn(i, file, `2026-05-09T10:0${i}:00.000Z`));
    }
    await store.append(gitCommit(1, file, '2026-05-09T10:30:00.000Z'));
    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    });
    expect(r.result_caps.source_breakdown).toEqual({ claude_code: 3, git: 1 });
  });

  it('keeps raw file-watcher events from crowding turns out of the retained input', async () => {
    // More newer raw events than the retained-observation cap admits. If they were not
    // excluded at the query, the three older turns would never be read.
    const store = new MemoryStorage();
    for (let i = 0; i < 3; i++) {
      await store.append(claudeCodeTurn(i, file, `2026-05-09T10:0${i}:00.000Z`));
    }
    const base = Date.parse('2026-05-09T11:00:00.000Z');
    for (let i = 0; i < 8_100; i++) {
      await store.append({
        source: `fs:/Users/redacted/Library/Application Support/Cursor/x/${i}.vscdb`,
        timestamp: new Date(base + i * 100).toISOString(),
        content: JSON.stringify({ event_type: 'change', path: `/Users/redacted/x/${i}` }),
        metadata: { surface: 'fs', file_kind: 'cursor-workspace' },
      });
    }
    const r = await findClusters(store, {
      since: '2026-05-09T09:00:00.000Z',
      until: '2026-05-09T12:00:00.000Z',
    });
    expect(r.result_caps.atoms_total_in_window).toBe(3);
    expect(r.result_caps.truncated).toBe(false);
  });
});
