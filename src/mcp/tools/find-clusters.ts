// `find_clusters`: the turns of a time window, grouped by the project or thread each
// row stored. Returns group headers and atom ids; bodies come from `get_atoms`.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Storage } from '../../storage/interface.js';
import {
  buildDiscoveryGroups,
  cursorForGroupPage,
  cursorForMemberPage,
  decodeDiscoveryCursor,
  DiscoveryCursorError,
  discoveryGroupSetDigest,
  FIND_CLUSTERS_CURSOR_MAX_CHARS,
  FIND_CLUSTERS_REPRESENTATIVE_DEFAULT,
  type DiscoveryCursor,
  type DiscoveryGroup,
  type DiscoveryGroupBy,
  type DiscoveryGroupModel,
  type DiscoveryQuery,
} from '../internal/discovery-groups.js';
import {
  DEFAULT_LOOKBACK_HOURS,
  readDiscoveryWindow,
  type DiscoveryWindow,
} from '../internal/discovery-window.js';
import { assertIsoWithOffset, isoStringWithOffset } from '../util/iso8601.js';
import { assertAbsoluteRepoPath, resolveRepoPath } from '../util/repo-path.js';
import { strictInputSchema } from '../util/strict-input.js';
import { jsonByteLength, largestFitting } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';

export const FIND_CLUSTERS_DESCRIPTION =
  'List what happened in a time window, grouped by `group_by`: `"thread"` (default; a root thread with its sub-agents, per project and app) or `"project"`. `since`/`until` set the window; with neither it is the last 4 hours. `repo_path` keeps one project. Groups are newest first and every turn is in exactly one; nothing is ranked or left out.\n\n' +
  'A group gives counts, apps, a time range and `representative_atom_ids` (the newest row of each app, then the newest rows; `representative_limit` of them, default 3) to read with `get_atoms`. On a thread, `unanswered_question_atom_id` is its last turn in this window and project, present only where a person is known to have started that turn and the assistant’s last text there ends with a question mark; a later answer outside the window or project is not seen. To continue, send only `cursor`: the top-level `next_cursor` for more groups, or a group’s `membership_cursor` for its remaining atom IDs.';

const groupBySchema = z.enum(['project', 'thread']);

export interface FindClustersParams {
  since?: string;
  until?: string;
  /** Absolute project root; keeps the rows of that project. */
  repo_path?: string;
  group_by?: DiscoveryGroupBy;
  /** Directly hydratable preview IDs per group. */
  representative_limit?: number;
  /** Opaque continuation. Continuation calls are cursor-only. */
  cursor?: string;
}

export interface FindClustersResult {
  schema_version: 1;
  tool: 'find_clusters';
  /** The query as resolved: a continuation answers the same one. */
  query: DiscoveryQuery;
  mode: 'groups' | 'members';
  groups: DiscoveryGroup[];
  membership_page?: {
    group_id: string;
    atom_ids: string[];
    atoms_returned: number;
    atoms_total: number;
  };
  /** Group-page or member-page continuation. */
  next_cursor: string | null;
  /** Totals over the whole window, whatever this page holds. */
  result_caps: {
    groups_returned: number;
    groups_total: number;
    unique_turns_total: number;
    segments_total: number;
    raw_observations_total: number;
    source_breakdown: Record<string, number>;
    /** A read budget stopped the scan: the window may hold more. */
    truncated: boolean;
    counts_complete: boolean;
  };
  warnings: string[];
}

function assertCursorOnly(params: FindClustersParams): void {
  const conflicting = (
    ['since', 'until', 'repo_path', 'group_by', 'representative_limit'] as const
  ).filter((key) => params[key] !== undefined);
  if (conflicting.length > 0) {
    throw new Error(
      `find_clusters: cursor continuation must be cursor-only; remove ${conflicting.join(', ')}`,
    );
  }
}

async function resolveQuery(params: FindClustersParams, now: Date): Promise<DiscoveryQuery> {
  assertIsoWithOffset('find_clusters', 'since', params.since);
  assertIsoWithOffset('find_clusters', 'until', params.until);
  const representativeLimit = params.representative_limit ?? FIND_CLUSTERS_REPRESENTATIVE_DEFAULT;
  if (!Number.isSafeInteger(representativeLimit) || representativeLimit < 1) {
    throw new Error('find_clusters: representative_limit must be a positive integer');
  }
  if (params.repo_path !== undefined) assertAbsoluteRepoPath('find_clusters', params.repo_path);
  const until = params.until ?? now.toISOString();
  return {
    since:
      params.since ??
      new Date(Date.parse(until) - DEFAULT_LOOKBACK_HOURS * 60 * 60 * 1000).toISOString(),
    until,
    repo_path:
      params.repo_path === undefined
        ? null
        : (await resolveRepoPath(params.repo_path)).normalized_path,
    group_by: params.group_by ?? 'thread',
    representative_limit: representativeLimit,
  };
}

function assertFreshCursor(cursor: DiscoveryCursor, actualDigest: string, subject: string): void {
  if (cursor.snapshot_digest !== actualDigest) {
    throw new DiscoveryCursorError(
      'STALE',
      `${subject} changed inside the frozen window; restart grouped discovery`,
    );
  }
}

export async function findClusters(
  storage: Storage,
  params: FindClustersParams,
  now: Date = new Date(),
  signal?: AbortSignal,
  responseByteCeiling: number = RESULT_BYTE_CEILING,
): Promise<FindClustersResult> {
  let cursor: DiscoveryCursor | undefined;
  let query: DiscoveryQuery;
  if (params.cursor !== undefined) {
    assertCursorOnly(params);
    cursor = decodeDiscoveryCursor(params.cursor);
    query = {
      since: cursor.since,
      until: cursor.until,
      repo_path: cursor.repo_path,
      group_by: cursor.group_by,
      representative_limit: cursor.representative_limit,
    };
  } else {
    query = await resolveQuery(params, now);
  }

  const window: DiscoveryWindow = await readDiscoveryWindow(
    storage,
    query.since,
    query.until,
    query.repo_path === null ? null : await resolveRepoPath(query.repo_path),
    signal,
  );
  const models = buildDiscoveryGroups(window.atoms, query.group_by, query.representative_limit);

  const sourceBreakdown: Record<string, number> = {};
  for (const atom of window.atoms) {
    sourceBreakdown[atom.source.app] = (sourceBreakdown[atom.source.app] ?? 0) + 1;
  }
  const total = (count: (group: DiscoveryGroupModel['wire']) => number): number =>
    models.reduce((sum, model) => sum + count(model.wire), 0);
  const result = (
    page: Pick<FindClustersResult, 'mode' | 'groups' | 'next_cursor' | 'membership_page'>,
  ): FindClustersResult => ({
    schema_version: 1,
    tool: 'find_clusters',
    query,
    ...page,
    result_caps: {
      groups_returned: page.groups.length,
      groups_total: models.length,
      unique_turns_total: total((group) => group.unique_turn_count),
      segments_total: total((group) => group.segment_count),
      raw_observations_total: total((group) => group.raw_observation_count),
      source_breakdown: sourceBreakdown,
      truncated: window.truncated,
      counts_complete: !window.truncated,
    },
    warnings: window.warnings,
  });

  if (cursor?.kind === 'members') {
    const group = models.find((candidate) => candidate.wire.group_id === cursor.group_id);
    if (group === undefined) {
      throw new DiscoveryCursorError(
        'STALE',
        'selected group no longer exists inside the frozen window',
      );
    }
    assertFreshCursor(cursor, group.snapshot_digest, 'selected group membership');
    const offset = cursor.offset;
    if (offset >= group.member_order.length) {
      throw new DiscoveryCursorError('STALE', 'member offset is beyond the current group');
    }
    const memberPage = (count: number): FindClustersResult => {
      const atomIds = group.member_order.slice(offset, offset + count);
      return result({
        mode: 'members',
        groups: [{ ...group.wire, membership_cursor: null }],
        next_cursor:
          offset + count < group.member_order.length
            ? cursorForMemberPage(query, group, offset + count)
            : null,
        membership_page: {
          group_id: group.wire.group_id,
          atom_ids: atomIds,
          atoms_returned: atomIds.length,
          atoms_total: group.member_order.length,
        },
      });
    };
    const count = largestFitting(
      group.member_order.length - offset,
      (n) => jsonByteLength(memberPage(n)) <= responseByteCeiling,
    );
    if (count === 0) {
      throw new Error(
        `find_clusters: one member ID exceeds the ${responseByteCeiling}-byte response ceiling`,
      );
    }
    return memberPage(count);
  }

  const snapshotDigest = discoveryGroupSetDigest(models);
  if (cursor !== undefined) assertFreshCursor(cursor, snapshotDigest, 'group result set');
  const offset = cursor?.offset ?? 0;
  if (offset > models.length) {
    throw new DiscoveryCursorError('STALE', 'group offset is beyond the current result set');
  }
  const groupPage = (count: number): FindClustersResult =>
    result({
      mode: 'groups',
      groups: models.slice(offset, offset + count).map((model) => {
        const representatives = model.wire.representative_atom_ids.length;
        return {
          ...model.wire,
          // Starts right after the representatives, so the two together are
          // the whole membership once.
          membership_cursor:
            model.member_order.length > representatives
              ? cursorForMemberPage(query, model, representatives)
              : null,
        };
      }),
      next_cursor:
        offset + count < models.length
          ? cursorForGroupPage(query, offset + count, snapshotDigest)
          : null,
    });
  const count = largestFitting(
    models.length - offset,
    (n) => jsonByteLength(groupPage(n)) <= responseByteCeiling,
  );
  if (count === 0 && models.length > offset) {
    throw new Error(
      `find_clusters: one group header exceeds the ${responseByteCeiling}-byte response ceiling; lower representative_limit`,
    );
  }
  return groupPage(count);
}

const findClustersOutputSchema = {
  schema_version: z.literal(1),
  tool: z.literal('find_clusters'),
  query: z.object({
    since: z.string(),
    until: z.string(),
    repo_path: z.string().nullable(),
    group_by: groupBySchema,
    representative_limit: z.number().int().positive(),
  }),
  mode: z.enum(['groups', 'members']),
  groups: z.array(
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
      representative_atom_ids: z.array(z.string()),
      source_breakdown: z.record(z.string(), z.number().int().nonnegative()),
      time_range: z.object({ from: z.string(), to: z.string() }),
      thread_count: z.number().int().nonnegative().optional(),
      unanswered_question_atom_id: z.string().optional(),
      membership_cursor: z.string().nullable(),
    }),
  ),
  membership_page: z
    .object({
      group_id: z.string(),
      atom_ids: z.array(z.string()),
      atoms_returned: z.number().int().nonnegative(),
      atoms_total: z.number().int().nonnegative(),
    })
    .optional(),
  next_cursor: z.string().nullable(),
  result_caps: z.object({
    groups_returned: z.number().int().nonnegative(),
    groups_total: z.number().int().nonnegative(),
    unique_turns_total: z.number().int().nonnegative(),
    segments_total: z.number().int().nonnegative(),
    raw_observations_total: z.number().int().nonnegative(),
    source_breakdown: z.record(z.string(), z.number().int().nonnegative()),
    truncated: z.boolean(),
    counts_complete: z.boolean(),
  }),
  warnings: z.array(z.string()),
};

export function registerFindClusters(server: McpServer, storage: Storage): void {
  server.registerTool(
    'find_clusters',
    {
      description: FIND_CLUSTERS_DESCRIPTION,
      inputSchema: strictInputSchema(
        'find_clusters',
        {
          since: isoStringWithOffset.optional(),
          until: isoStringWithOffset.optional(),
          repo_path: z.string().max(4096).optional().describe('Absolute project root.'),
          group_by: groupBySchema.optional(),
          representative_limit: z.number().int().min(1).optional(),
          cursor: z
            .string()
            .min(1)
            .max(FIND_CLUSTERS_CURSOR_MAX_CHARS)
            .optional()
            .describe(
              'A returned `next_cursor` or `membership_cursor`, sent by itself. It fails if the window’s rows changed since.',
            ),
        },
        {
          keyGuidance: {
            membership_cursor:
              'find_clusters: `membership_cursor` is a response field, not an input parameter — pass that group’s `membership_cursor` value in the `cursor` parameter, by itself',
            next_cursor:
              'find_clusters: `next_cursor` is a response field, not an input parameter — pass the returned `next_cursor` value in the `cursor` parameter, by itself',
            window_hours:
              'find_clusters: `window_hours` was removed — groups are formed by stored project and thread identity, not by time gaps; use `since`/`until` for the window',
          },
        },
      ),
      outputSchema: findClustersOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input, extra) => {
      try {
        const result = await findClusters(
          storage,
          input as FindClustersParams,
          new Date(),
          extra.signal,
        );
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result as unknown as Record<string, unknown>,
        };
      } catch (err) {
        if (
          err instanceof Error &&
          (err instanceof DiscoveryCursorError || err.message.startsWith('find_clusters: '))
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
