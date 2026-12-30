// `find_clusters`: body-less cross-source discovery. Returns cluster headers and atom ids;
// bodies come from `get_atoms`.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Storage } from '../../storage/interface.js';
import type { Cluster } from '../../trace/types.js';
import {
  DiscoveryCursorError,
  FIND_CLUSTERS_CURSOR_MAX_CHARS,
  type DiscoveryGroup,
  type DiscoveryGroupBy,
} from '../internal/discovery-groups.js';
import { findGroupedClusters } from '../internal/grouped-find-clusters.js';
import { jsonByteLength, largestFitting } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { getRecentWorkContext } from '../internal/cluster-engine.js';
import { isoStringWithOffset } from '../util/iso8601.js';
import { strictInputSchema } from '../util/strict-input.js';

const SCHEMA_VERSION = 1;

export const FIND_CLUSTERS_DESCRIPTION =
  'Discover recent work threads across captured sources without fetching atom bodies. Use `since`/`until` for the lookback; with neither, it is the last 4 hours. `window_hours` explicitly overrides the fixed 4-hour maximum gap used to join atoms; it is not the lookback.\n\n' +
  'Omit `group_by` for ranked clusters, each with its full atom ID list. When the result is full, the lowest-ranked clusters are left out: `result_caps` and a coded warning say how many. Use `group_by="project"` for canonical project routes or `group_by="thread"` for provider-scoped root threads. Grouped mode counts turns, their stored segments and raw observations separately (a long turn is one turn in several segments, and each member ID is one segment), and returns directly hydratable representative IDs (3 per group unless `representative_limit` says otherwise), and opaque cursors; a page holds as many group headers or member IDs as fit one result. `cursor` is the only continuation input: to continue group headers, pass the top-level `next_cursor` value in the `cursor` parameter, by itself. For complete membership, hydrate the representatives first, then pass that group’s `membership_cursor` value in the `cursor` parameter, by itself; member pages continue by passing each new top-level `next_cursor` value in `cursor`, without repeating IDs. A grouped header or member ID is never silently dropped: a shortened page always carries a cursor.';

const groupBySchema = z.enum(['project', 'thread']);

export interface FindClustersParams {
  since?: string;
  until?: string;
  window_hours?: number;
  /** Absolute project root; scopes candidates across sources by canonical project identity. */
  repo_path?: string;
  /** Opt-in grouped projection. */
  group_by?: DiscoveryGroupBy;
  /** Directly hydratable preview IDs per group. Grouped initial calls only. */
  representative_limit?: number;
  /** Opaque grouped continuation. Continuation calls are cursor-only. */
  cursor?: string;
}

export interface FindClustersCluster {
  cluster_id: string;
  rank: number;
  rank_reason: string[];
  atom_ids: string[];
  source_breakdown: Record<string, number>;
  time_range: { from: string; to: string };
  label?: string;
  /** Body-less open-loop hints. */
  open_loop_hints: { atom_id: string; resolved: boolean }[];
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
  /** Response-level budget application. */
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
    segments_total?: number;
    raw_observations_total?: number;
    counts_complete?: boolean;
  };
  warnings: string[];
}

function projectCluster(c: Cluster): FindClustersCluster {
  const out: FindClustersCluster = {
    cluster_id: c.cluster_id,
    rank: c.rank,
    rank_reason: c.rank_reason,
    atom_ids: c.atom_ids,
    source_breakdown: c.source_breakdown,
    time_range: c.time_range,
    open_loop_hints: c.open_loop_hints.map((h) => ({
      atom_id: h.atom_id,
      resolved: h.resolved,
    })),
  };
  if (c.label !== undefined) out.label = c.label;
  return out;
}

export async function findClusters(
  storage: Storage,
  params: FindClustersParams,
  now: Date = new Date(),
  signal?: AbortSignal,
): Promise<FindClustersResult> {
  if (params.group_by !== undefined || params.cursor !== undefined) {
    return findGroupedClusters(
      storage,
      params,
      now,
      RESULT_BYTE_CEILING,
      signal,
    );
  }
  if (params.representative_limit !== undefined) {
    throw new Error('find_clusters: representative_limit requires group_by');
  }
  const rwc = await getRecentWorkContext(
    storage,
    {
      ...(params.since !== undefined ? { since: params.since } : {}),
      ...(params.until !== undefined ? { until: params.until } : {}),
      ...(params.window_hours !== undefined ? { window_hours: params.window_hours } : {}),
      ...(params.repo_path !== undefined ? { repo_path: params.repo_path } : {}),
      format: 'skeleton',
    },
    now,
    'ranked',
    signal,
  );

  const projected = rwc.clusters.map(projectCluster);
  const buildResult = (count: number): FindClustersResult => {
    const cs = projected.slice(0, count);
    const trimmed = count < projected.length;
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
        truncated: rwc.truncation.truncated || trimmed,
      },
      warnings: trimmed
        ? [
            ...rwc.warnings,
            `[FIND_CLUSTERS_RESPONSE_CAP] response retained the ${count} highest-ranked of ${projected.length} clusters under the ${RESULT_BYTE_CEILING}-byte ceiling; narrow since/until, or use group_by for cursor-paged coverage`,
          ]
        : rwc.warnings,
    };
  };

  // Whole lowest-ranked clusters are left out until the envelope fits.
  return buildResult(
    largestFitting(
      projected.length,
      (count) => jsonByteLength(buildResult(count)) <= RESULT_BYTE_CEILING,
    ),
  );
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
        segment_count: z.number().int().nonnegative(),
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
      segments_total: z.number().int().nonnegative().optional(),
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
            'Opt in to canonical project headers or provider-scoped root-thread headers. Omit for the ranked-cluster response.',
          ),
        representative_limit: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            'Grouped initial calls only: directly hydratable preview IDs per group (default 3).',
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
    async (input, extra) => {
      const params = input as FindClustersParams;
      try {
        const result = await findClusters(storage, params, new Date(), extra.signal);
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
