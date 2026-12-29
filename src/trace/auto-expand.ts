import type { NormalizedContextEvent } from '../normalize/types.js';
import type { Cluster } from './types.js';

export const SINGLE_SOURCE_RECENT_THRESHOLD_MS = 300_000;

/** True iff the cluster has exactly one source app and its latest atom is
 * within SINGLE_SOURCE_RECENT_THRESHOLD_MS of nowMs. False when no atom has
 * a parsable timestamp. */
export function isSingleSourceRecent(
  cluster: Cluster,
  atomsById: Map<string, NormalizedContextEvent>,
  nowMs: number,
): boolean {
  const sourceCount = Object.keys(cluster.source_breakdown).length;
  if (sourceCount !== 1) return false;

  let latestMs = -Infinity;
  for (const id of cluster.atom_ids) {
    const a = atomsById.get(id);
    if (a === undefined) continue;
    const t = Date.parse(a.time.occurred_at);
    if (Number.isNaN(t)) continue;
    if (t > latestMs) latestMs = t;
  }
  if (latestMs === -Infinity) return false;
  return nowMs - latestMs <= SINGLE_SOURCE_RECENT_THRESHOLD_MS;
}

/** True iff every cluster is single-source-recent; vacuously true for none. */
export function noUsefulCluster(
  clusters: readonly Cluster[],
  atomsById: Map<string, NormalizedContextEvent>,
  nowMs: number,
): boolean {
  for (const c of clusters) {
    if (!isSingleSourceRecent(c, atomsById, nowMs)) return false;
  }
  return true;
}
