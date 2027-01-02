import { describe, expect, it } from 'vitest';
import { findClusters, type FindClustersParams } from '../../src/mcp/tools/find-clusters.js';
import { getAtoms, GET_ATOMS_MAX_IDS } from '../../src/mcp/tools/get-atoms.js';
import type { Storage } from '../../src/storage/interface.js';
import { buildForkStormFixture } from '../fixtures/fork-storm.js';

const WINDOW = { since: '2026-07-22T10:00:00.000Z', until: '2026-07-22T14:00:00.000Z' };

/** Every id a grouped answer leads to: its representatives and all further pages. */
async function everyId(store: Storage, params: FindClustersParams): Promise<string[]> {
  const ids: string[] = [];
  for (const group of (await findClusters(store, params)).groups) {
    ids.push(...group.representative_atom_ids);
    let cursor = group.membership_cursor;
    while (cursor !== null) {
      const page = await findClusters(store, { cursor });
      ids.push(...(page.membership_page?.atom_ids ?? []));
      cursor = page.next_cursor;
    }
  }
  return ids;
}

// 123 turns in three projects and seven threads, each copied by the forks that
// inherited it: 337 copies, or ten times as many.
describe.each([
  { copyMultiplier: 1, rows: 460 },
  { copyMultiplier: 10, rows: 3_493 },
])('a fork storm of $rows rows', ({ copyMultiplier, rows }) => {
  it('is answered as its 123 turns, each reachable and readable once', async () => {
    const { store } = await buildForkStormFixture(copyMultiplier);
    expect(await store.count()).toBe(rows);

    for (const [group_by, groups] of [['thread', 7], ['project', 3]] as const) {
      const result = await findClusters(store, { ...WINDOW, group_by });
      expect(result.warnings).toEqual([]);
      expect(result.result_caps).toMatchObject({
        groups_total: groups,
        groups_returned: groups,
        segments_total: 123,
        source_breakdown: { codex: 85, claude_code: 38 },
        truncated: false,
      });
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(10_000);

      const ids = await everyId(store, { ...WINDOW, group_by });
      expect(ids).toHaveLength(123);
      expect(new Set(ids).size).toBe(123);
      for (let at = 0; at < ids.length; at += GET_ATOMS_MAX_IDS) {
        const atom_ids = ids.slice(at, at + GET_ATOMS_MAX_IDS);
        const read = await getAtoms(store, { atom_ids, fields: ['content'] });
        expect(read).toMatchObject({ atoms_missing: 0, atoms_deferred: 0 });
        expect(read.atoms).toHaveLength(atom_ids.length);
      }
    }

    for (const [repo_path, turns] of [
      ['/workspace/echo-brain', 72],
      ['/workspace/echo-context', 38],
      ['/workspace/hdc', 13],
    ] as const) {
      const scoped = await findClusters(store, { ...WINDOW, repo_path });
      expect(scoped.result_caps.segments_total, repo_path).toBe(turns);
    }
  });
});
