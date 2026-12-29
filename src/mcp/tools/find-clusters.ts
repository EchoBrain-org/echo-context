// `find_clusters`: body-less cross-source discovery. Returns cluster headers and atom ids;
// bodies come from `get_atoms`.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Storage } from '../../storage/interface.js';
import type { Cluster } from '../../trace/types.js';
import {
  DiscoveryCursorError,
  FIND_CLUSTERS_CURSOR_MAX_CHARS,
  FIND_CLUSTERS_GROUP_PAGE_MAX,
  FIND_CLUSTERS_REPRESENTATIVE_MAX,
  type DiscoveryGroup,
  type DiscoveryGroupBy,
} from '../internal/discovery-groups.js';
import { findGroupedClusters } from '../internal/grouped-find-clusters.js';
import { jsonByteLength } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { compactCluster, type ViewMode } from '../wire-shape/compact.js';
import { getRecentWorkContext, MAX_LIMIT } from '../internal/cluster-engine.js';
import { isoStringWithOffset } from '../util/iso8601.js';
import { strictInputSchema } from '../util/strict-input.js';

const SCHEMA_VERSION = 1;
const SKELETON_CLUSTER_OPEN_LOOP_HINTS_CAP = 30;

// Upper bound on atom_ids[] returned per cluster.
export const PER_CLUSTER_ATOM_IDS_HARD_CAP = 200;

export const FIND_CLUSTERS_DESCRIPTION =
  'Discover recent work threads across captured sources without fetching atom bodies. Use `since`/`until` for the lookback. `window_hours` explicitly overrides the fixed 4-hour maximum gap used to join atoms; it is not the lookback. With no time bounds, an unhelpful 4-hour result may auto-expand once to 24 hours and emits `[AUTO_EXPAND]`.\n\n' +
  'Omit `group_by` for the unchanged ranked-cluster response. Use `group_by="project"` for canonical project routes or `group_by="thread"` for provider-scoped root threads. Grouped mode returns unique-turn versus raw-observation counts, a few directly hydratable representative IDs, and opaque cursors. `cursor` is the only continuation input: to continue group headers, pass the top-level `next_cursor` value in the `cursor` parameter, by itself. For complete membership, hydrate the representatives first, then pass that group’s `membership_cursor` value in the `cursor` parameter, by itself; member pages continue by passing each new top-level `next_cursor` value in `cursor`, without repeating IDs.\n\n' +
  '`view="rich"` is the legacy default; `compact` keeps ranking, IDs, source counts, time range, and trust signals while dropping low-value detail. Group headers have one fixed lean shape. A full page never silently drops a grouped header or member ID: shortened pages always carry a cursor. In legacy mode, inspect `atom_ids_truncated`, `atom_ids_total`, `result_caps`, and coded warnings before claiming full coverage.';

const viewSchema = z.enum(['compact', 'rich']);
const groupBySchema = z.enum(['project', 'thread']);

export interface FindClustersParams {
  since?: string;
  until?: string;
  window_hours?: number;
  view?: ViewMode;
  /** Absolute project root; scopes candidates across sources by canonical project identity. */
  repo_path?: string;
  /** Opt-in grouped projection. */
  group_by?: DiscoveryGroupBy;
  /** Group headers per page. Grouped initial calls only. */
  page_size?: number;
  /** Directly hydratable preview IDs per group. Grouped initial calls only. */
  representative_limit?: number;
  /** Opaque grouped continuation. Continuation calls are cursor-only. */
  cursor?: string;
}

export interface FindClustersCluster {
  cluster_id: string;
  rank: number;
  rank_reason: string[];
  /** Complete unless the per-cluster cap fired; then a head+tail slice, with
   *  `atom_ids_truncated` and `atom_ids_total` set. */
  atom_ids: string[];
  atom_ids_truncated?: true;
  atom_ids_total?: number;
  source_breakdown: Record<string, number>;
  time_range: { from: string; to: string };
  label?: string;
  /** Body-less open-loop hints, capped head+tail. */
  open_loop_hints: { atom_id: string; resolved: boolean }[];
  open_loop_hints_omitted?: number;
}

export interface FindClustersResult {
  schema_version: 1;
  tool: 'find_clusters';
  query: {
    since: string;
    until: string;
    window_hours: number;
    format: 'skeleton';
    /** Normalized echo of the input; null when not passed. */
    repo_path: string | null;
    group_by?: DiscoveryGroupBy;
    page_size?: number;
    representative_limit?: number;
  };
  clusters: FindClustersCluster[];
  mode?: 'groups' | 'members';
  groups?: DiscoveryGroup[];
  membership_page?: {
    group_id: string;
    atom_ids: string[];
    atoms_returned: number;
    atoms_total: number;
  };
  /** Group-page or member-page continuation. */
  next_cursor?: string | null;
  /** Response-level budget application. Per-field clipping is reported in `truncations`
   *  on `get_atoms` results. */
  result_caps: {
    clusters_returned: number;
    clusters_total: number;
    atoms_returned: number;
    atoms_total_in_window: number;
    /** Source counts across the scanned window before rank/response caps. */
    source_breakdown: Record<string, number>;
    truncated: boolean;
    groups_returned?: number;
    groups_total?: number;
    unique_turns_total?: number;
    raw_observations_total?: number;
    counts_complete?: boolean;
  };
  warnings: string[];
}

function validateView(view: unknown): ViewMode {
  if (view === undefined) return 'rich';
  if (view === 'compact' || view === 'rich') return view;
  throw new Error('find_clusters: view must be one of "compact" or "rich"');
}

function clipOpenLoopHintsArray<T>(arr: readonly T[], cap: number): { kept: T[]; omitted: number } {
  if (arr.length <= cap) return { kept: [...arr], omitted: 0 };
  const headN = Math.floor(cap / 2);
  const tailN = cap - headN;
  return {
    kept: [...arr.slice(0, headN), ...arr.slice(arr.length - tailN)],
    omitted: arr.length - cap,
  };
}

function projectCluster(
  c: Cluster,
  atomIdCap: number = PER_CLUSTER_ATOM_IDS_HARD_CAP,
): FindClustersCluster {
  // Over the cap, keep head+tail so both ends of the cluster stay visible.
  let atomIds: string[];
  let atomIdsTruncated: true | undefined;
  let atomIdsTotal: number | undefined;
  if (c.atom_ids.length <= atomIdCap) {
    atomIds = [...c.atom_ids];
  } else {
    const headN = Math.floor(atomIdCap / 2);
    const tailN = atomIdCap - headN;
    atomIds = [...c.atom_ids.slice(0, headN), ...c.atom_ids.slice(c.atom_ids.length - tailN)];
    atomIdsTruncated = true;
    atomIdsTotal = c.atom_ids.length;
  }
  const visibleAtomIds = new Set(atomIds);
  // Hints whose atom or resolver evidence is outside the returned id slice count as omitted.
  const visibleHints = c.open_loop_hints.filter(
    (hint) =>
      visibleAtomIds.has(hint.atom_id) &&
      (hint.resolved_by_atom_id === undefined ||
        visibleAtomIds.has(hint.resolved_by_atom_id)),
  );
  const hints = clipOpenLoopHintsArray(
    visibleHints,
    SKELETON_CLUSTER_OPEN_LOOP_HINTS_CAP,
  );
  const hintsOmitted = c.open_loop_hints.length - hints.kept.length;

  const out: FindClustersCluster = {
    cluster_id: c.cluster_id,
    rank: c.rank,
    rank_reason: c.rank_reason,
    atom_ids: atomIds,
    source_breakdown: c.source_breakdown,
    time_range: c.time_range,
    open_loop_hints: hints.kept.map((h) => ({
      atom_id: h.atom_id,
      resolved: h.resolved,
    })),
  };
  if (c.label !== undefined) out.label = c.label;
  if (atomIdsTruncated !== undefined) out.atom_ids_truncated = atomIdsTruncated;
  if (atomIdsTotal !== undefined) out.atom_ids_total = atomIdsTotal;
  if (hintsOmitted > 0) out.open_loop_hints_omitted = hintsOmitted;
  return out;
}

export async function findClusters(
  storage: Storage,
  params: FindClustersParams,
  now: Date = new Date(),
): Promise<FindClustersResult> {
  if (params.group_by !== undefined || params.cursor !== undefined) {
    return findGroupedClusters(
      storage,
      params,
      now,
      RESULT_BYTE_CEILING,
    );
  }
  if (params.page_size !== undefined || params.representative_limit !== undefined) {
    throw new Error(
      'find_clusters: page_size and representative_limit require group_by',
    );
  }
  // MAX_LIMIT maximizes the trace builder's bounded membership. A larger work window stays
  // partial and is reported through result_caps.truncated.
  const view = validateView(params.view);
  const rwc = await getRecentWorkContext(
    storage,
    {
      ...(params.since !== undefined ? { since: params.since } : {}),
      ...(params.until !== undefined ? { until: params.until } : {}),
      ...(params.window_hours !== undefined ? { window_hours: params.window_hours } : {}),
      ...(params.repo_path !== undefined ? { repo_path: params.repo_path } : {}),
      limit: MAX_LIMIT,
      format: 'skeleton',
    },
    now,
  );

  const projectClusters = (atomIdCap: number): FindClustersCluster[] => {
    const rich = rwc.clusters.map((cluster) => projectCluster(cluster, atomIdCap));
    return view === 'compact'
      ? (rich.map(compactCluster) as FindClustersCluster[])
      : rich;
  };
  let activeAtomIdCap = PER_CLUSTER_ATOM_IDS_HARD_CAP;
  let projectedClusters = projectClusters(activeAtomIdCap);

  // Trim lowest-ranked clusters until the envelope fits, reserving room for the cap warning.
  const CAP_WARNING_RESERVE_BYTES = 1_024;
  const sizeBudget = RESULT_BYTE_CEILING - CAP_WARNING_RESERVE_BYTES;
  let clusters = projectedClusters;
  let responseCapFired = false;
  let idBudgetFired = false;
  const buildResult = (cs: FindClustersCluster[], extraWarnings: string[]): FindClustersResult => {
    const perClusterCapFired = cs.some((cluster) => cluster.atom_ids_truncated === true);
    return {
      schema_version: SCHEMA_VERSION,
      tool: 'find_clusters',
      query: {
        since: rwc.query.since,
        until: rwc.query.until,
        window_hours: rwc.query.window_hours,
        format: 'skeleton',
        repo_path: rwc.query.repo_path,
      },
      clusters: cs,
      result_caps: {
        clusters_returned: cs.length,
        clusters_total: rwc.truncation.clusters_total,
        atoms_returned: cs.reduce((s, c) => s + c.atom_ids.length, 0),
        atoms_total_in_window: rwc.truncation.atoms_total_in_window,
        source_breakdown: rwc.truncation.source_breakdown ?? {},
        // Any truncation: upstream cluster cap, per-cluster id cap, or the response trim.
        truncated:
          rwc.truncation.truncated || perClusterCapFired || idBudgetFired || responseCapFired,
      },
      warnings: [...rwc.warnings, ...extraWarnings],
    };
  };

  const fits = (candidate: FindClustersCluster[], warnings: string[] = []): boolean =>
    jsonByteLength(buildResult(candidate, warnings)) <= sizeBudget;

  // Shrink id lists step by step before dropping any cluster header.
  for (const cap of [50, 25, 12, 6, 3, 1]) {
    if (fits(clusters)) break;
    activeAtomIdCap = cap;
    projectedClusters = projectClusters(activeAtomIdCap);
    clusters = projectedClusters;
    idBudgetFired ||= projectedClusters.some((cluster) => cluster.atom_ids_truncated === true);
  }

  while (clusters.length > 0 && !fits(clusters)) {
    clusters = clusters.slice(0, -1);
    responseCapFired = true;
  }

  const extraWarnings: string[] = [];
  if (idBudgetFired) {
    extraWarnings.push(
      `[FIND_CLUSTERS_ID_BUDGET] retained at most ${activeAtomIdCap} IDs per cluster to preserve cluster headers; use atom_ids_total and narrow the time window for full membership`,
    );
  } else if (clusters.some((cluster) => cluster.atom_ids_truncated === true)) {
    extraWarnings.push(
      `[FIND_CLUSTERS_ID_CAP] a cluster exceeded the ${PER_CLUSTER_ATOM_IDS_HARD_CAP}-ID safety cap; narrow the time window for full membership`,
    );
  }
  if (responseCapFired) {
    extraWarnings.push(
      `[FIND_CLUSTERS_RESPONSE_CAP] response retained ${clusters.length} of ${rwc.clusters.length} clusters under the ${RESULT_BYTE_CEILING}-byte ceiling; narrow since/until for full coverage`,
    );
  }

  return buildResult(clusters as FindClustersCluster[], extraWarnings);
}

const findClustersOutputSchema = {
  schema_version: z.literal(1),
  tool: z.literal('find_clusters'),
  query: z
    .object({
      since: z.string(),
      until: z.string(),
      window_hours: z.number(),
      format: z.literal('skeleton'),
      repo_path: z.string().nullable(),
      group_by: groupBySchema.optional(),
      page_size: z.number().int().positive().optional(),
      representative_limit: z.number().int().positive().optional(),
    }),
  clusters: z.array(z.record(z.string(), z.unknown())),
  mode: z.enum(['groups', 'members']).optional(),
  groups: z
    .array(
      z.object({
        group_id: z.string(),
        identity_quality: z.enum(['canonical', 'fallback']),
        project_key: z.string().nullable(),
        canonical_root: z.string().nullable(),
        repo_path: z.string().nullable(),
        provider: z.string().optional(),
        root_thread_id: z.string().optional(),
        unique_turn_count: z.number().int().nonnegative(),
        raw_observation_count: z.number().int().nonnegative(),
        collapsed_observation_count: z.number().int().nonnegative(),
        representative_atom_ids: z.array(z.string()),
        source_breakdown: z.record(z.string(), z.number().int().nonnegative()),
        time_range: z.object({ from: z.string(), to: z.string() }),
        thread_count: z.number().int().nonnegative().optional(),
        membership_cursor: z.string().nullable(),
      }),
    )
    .optional(),
  membership_page: z
    .object({
      group_id: z.string(),
      atom_ids: z.array(z.string()),
      atoms_returned: z.number().int().nonnegative(),
      atoms_total: z.number().int().nonnegative(),
    })
    .optional(),
  next_cursor: z.string().nullable().optional(),
  result_caps: z
    .object({
      clusters_returned: z.number(),
      clusters_total: z.number(),
      atoms_returned: z.number(),
      atoms_total_in_window: z.number(),
      source_breakdown: z.record(z.string(), z.number().int().nonnegative()),
      truncated: z.boolean(),
      groups_returned: z.number().int().nonnegative().optional(),
      groups_total: z.number().int().nonnegative().optional(),
      unique_turns_total: z.number().int().nonnegative().optional(),
      raw_observations_total: z.number().int().nonnegative().optional(),
      counts_complete: z.boolean().optional(),
    }),
  warnings: z.array(z.string()),
};

export function registerFindClusters(server: McpServer, storage: Storage): void {
  server.registerTool(
    'find_clusters',
    {
      description: FIND_CLUSTERS_DESCRIPTION,
      // Unknown input keys are rejected.
      inputSchema: strictInputSchema('find_clusters', {
        since: isoStringWithOffset.optional(),
        until: isoStringWithOffset.optional(),
        window_hours: z.number().min(0.1).max(168).optional(),
        view: viewSchema
          .optional()
          .describe(
            'Legacy cluster mode only: rich (default) or compact. Grouped headers have one lean shape.',
          ),
        repo_path: z
          .string()
          .max(4096)
          .optional()
          .describe(
            'Absolute project root. Filters candidate atoms by canonical project identity across nested adapter working directories.',
          ),
        group_by: groupBySchema
          .optional()
          .describe(
            'Opt in to canonical project headers or provider-scoped root-thread headers. Omit for the unchanged ranked-cluster response.',
          ),
        page_size: z
          .number()
          .int()
          .min(1)
          .max(FIND_CLUSTERS_GROUP_PAGE_MAX)
          .optional()
          .describe(
            `Grouped initial calls only: 1-${FIND_CLUSTERS_GROUP_PAGE_MAX} headers per page.`,
          ),
        representative_limit: z
          .number()
          .int()
          .min(1)
          .max(FIND_CLUSTERS_REPRESENTATIVE_MAX)
          .optional()
          .describe(
            `Grouped initial calls only: 1-${FIND_CLUSTERS_REPRESENTATIVE_MAX} directly hydratable preview IDs per group.`,
          ),
        cursor: z
          .string()
          .min(1)
          .max(FIND_CLUSTERS_CURSOR_MAX_CHARS)
          .optional()
          .describe(
            'The only continuation input: a returned top-level `next_cursor` or per-group `membership_cursor` value, passed by itself. It freezes the prior query and fails closed if the result set changed.',
          ),
      }, {
        keyGuidance: {
          membership_cursor:
            'find_clusters: `membership_cursor` is a response field, not an input parameter — pass that group’s `membership_cursor` value in the `cursor` parameter, by itself',
          next_cursor:
            'find_clusters: `next_cursor` is a response field, not an input parameter — pass the returned `next_cursor` value in the `cursor` parameter, by itself',
        },
      }),
      outputSchema: findClustersOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      const params = input as FindClustersParams;
      try {
        const result = await findClusters(storage, params);
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        if (
          err instanceof Error &&
          (err instanceof DiscoveryCursorError ||
            err.message.startsWith('get_recent_work_context: ') ||
            err.message.startsWith('find_clusters: '))
        ) {
          return {
            isError: true,
            content: [{ type: 'text', text: err.message }],
          };
        }
        throw err;
      }
    },
  );
}
