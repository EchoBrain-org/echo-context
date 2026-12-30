import type { Storage } from '../../storage/interface.js';
import type { RecentWorkContextResponse } from '../../trace/types.js';
import {
  buildDiscoveryGroups,
  cursorForGroupPage,
  cursorForMemberPage,
  decodeDiscoveryCursor,
  DiscoveryCursorError,
  discoveryGroupSetDigest,
  FIND_CLUSTERS_REPRESENTATIVE_DEFAULT,
  type DiscoveryCursor,
  type DiscoveryGroup,
  type DiscoveryGroupBy,
  type DiscoveryGroupModel,
} from './discovery-groups.js';
import { getRecentWorkContext } from './cluster-engine.js';
import { jsonByteLength, largestFitting } from '../wire-shape/bytes.js';

export interface GroupedFindClustersParams {
  since?: string;
  until?: string;
  window_hours?: number;
  repo_path?: string;
  group_by?: DiscoveryGroupBy;
  representative_limit?: number;
  cursor?: string;
}

export interface GroupedFindClustersMembershipPage {
  group_id: string;
  atom_ids: string[];
  atoms_returned: number;
  atoms_total: number;
}

export interface GroupedFindClustersResult {
  schema_version: 1;
  tool: 'find_clusters';
  query: {
    since: string;
    until: string;
    window_hours: number;
    format: 'skeleton';
    repo_path: string | null;
    group_by: DiscoveryGroupBy;
    representative_limit: number;
  };
  clusters: [];
  mode: 'groups' | 'members';
  groups: DiscoveryGroup[];
  membership_page?: GroupedFindClustersMembershipPage;
  next_cursor: string | null;
  result_caps: {
    clusters_returned: 0;
    clusters_total: number;
    atoms_returned: number;
    atoms_total_in_window: number;
    source_breakdown: Record<string, number>;
    truncated: boolean;
    groups_returned: number;
    groups_total: number;
    unique_turns_total: number;
    segments_total: number;
    raw_observations_total: number;
    counts_complete: boolean;
  };
  warnings: string[];
}

function assertCursorOnly(params: GroupedFindClustersParams): void {
  const conflicting = (
    [
      'since',
      'until',
      'window_hours',
      'repo_path',
      'group_by',
      'representative_limit',
    ] as const
  ).filter((key) => params[key] !== undefined);
  if (conflicting.length > 0) {
    throw new Error(
      `find_clusters: cursor continuation must be cursor-only; remove ${conflicting.join(', ')}`,
    );
  }
}

function groupedRecentWorkParams(
  params: GroupedFindClustersParams,
  cursor: DiscoveryCursor | undefined,
): {
  group_by: DiscoveryGroupBy;
  representative_limit: number;
  recent: {
    since?: string;
    until?: string;
    window_hours?: number;
    repo_path?: string;
    format: 'skeleton';
  };
} {
  if (cursor !== undefined) {
    return {
      group_by: cursor.group_by,
      representative_limit: cursor.representative_limit,
      recent: {
        since: cursor.since,
        until: cursor.until,
        window_hours: cursor.window_hours,
        ...(cursor.repo_path !== null ? { repo_path: cursor.repo_path } : {}),
        format: 'skeleton',
      },
    };
  }
  if (params.group_by === undefined) {
    throw new Error('find_clusters: group_by is required for grouped discovery');
  }
  const representativeLimit =
    params.representative_limit ?? FIND_CLUSTERS_REPRESENTATIVE_DEFAULT;
  if (!Number.isSafeInteger(representativeLimit) || representativeLimit < 1) {
    throw new Error('find_clusters: representative_limit must be a positive integer');
  }
  return {
    group_by: params.group_by,
    representative_limit: representativeLimit,
    recent: {
      ...(params.since !== undefined ? { since: params.since } : {}),
      ...(params.until !== undefined ? { until: params.until } : {}),
      ...(params.window_hours !== undefined ? { window_hours: params.window_hours } : {}),
      ...(params.repo_path !== undefined ? { repo_path: params.repo_path } : {}),
      format: 'skeleton',
    },
  };
}

function groupWithMembershipCursor(
  response: RecentWorkContextResponse,
  groupBy: DiscoveryGroupBy,
  representativeLimit: number,
  model: DiscoveryGroupModel,
): DiscoveryGroup {
  const representativeCount = model.wire.representative_atom_ids.length;
  return {
    ...model.wire,
    membership_cursor:
      model.member_order.length > representativeCount
        ? cursorForMemberPage({
            response,
            group_by: groupBy,
            group: model,
            offset: representativeCount,
            representative_limit: representativeLimit,
          })
        : null,
  };
}

function groupedResult(input: {
  response: RecentWorkContextResponse;
  models: readonly DiscoveryGroupModel[];
  group_by: DiscoveryGroupBy;
  representative_limit: number;
  mode: 'groups' | 'members';
  groups: DiscoveryGroup[];
  atomIdsOnWire: readonly string[];
  next_cursor: string | null;
  membership_page?: GroupedFindClustersMembershipPage;
}): GroupedFindClustersResult {
  const uniqueTurns = input.models.reduce(
    (sum, group) => sum + group.wire.unique_turn_count,
    0,
  );
  const segments = input.models.reduce(
    (sum, group) => sum + group.wire.segment_count,
    0,
  );
  const rawObservations = input.models.reduce(
    (sum, group) => sum + group.wire.raw_observation_count,
    0,
  );
  const result: GroupedFindClustersResult = {
    schema_version: 1,
    tool: 'find_clusters',
    query: {
      since: input.response.query.since,
      until: input.response.query.until,
      window_hours: input.response.query.window_hours,
      format: 'skeleton',
      repo_path: input.response.query.repo_path,
      group_by: input.group_by,
      representative_limit: input.representative_limit,
    },
    clusters: [],
    mode: input.mode,
    groups: input.groups,
    next_cursor: input.next_cursor,
    result_caps: {
      clusters_returned: 0,
      clusters_total: input.response.truncation.clusters_total,
      atoms_returned: new Set(input.atomIdsOnWire).size,
      atoms_total_in_window: input.response.truncation.atoms_total_in_window,
      source_breakdown: input.response.truncation.source_breakdown ?? {},
      truncated: input.response.truncation.truncated,
      groups_returned: input.groups.length,
      groups_total: input.models.length,
      unique_turns_total: uniqueTurns,
      segments_total: segments,
      raw_observations_total: rawObservations,
      counts_complete: !input.response.truncation.truncated,
    },
    warnings: input.response.warnings,
  };
  if (input.membership_page !== undefined) {
    result.membership_page = input.membership_page;
  }
  return result;
}

function assertFreshCursor(
  cursor: DiscoveryCursor,
  actualDigest: string,
  subject: string,
): void {
  if (cursor.snapshot_digest !== actualDigest) {
    throw new DiscoveryCursorError(
      'STALE',
      `${subject} changed inside the frozen window; restart grouped discovery`,
    );
  }
}

function buildGroupPage(input: {
  response: RecentWorkContextResponse;
  models: readonly DiscoveryGroupModel[];
  group_by: DiscoveryGroupBy;
  offset: number;
  representative_limit: number;
  snapshot_digest: string;
  responseByteCeiling: number;
}): GroupedFindClustersResult {
  if (input.offset > input.models.length) {
    throw new DiscoveryCursorError('STALE', 'group offset is beyond the current result set');
  }
  const available = input.models.length - input.offset;
  const page = (count: number): GroupedFindClustersResult => {
    const groups = input.models
      .slice(input.offset, input.offset + count)
      .map((model) =>
        groupWithMembershipCursor(
          input.response,
          input.group_by,
          input.representative_limit,
          model,
        ),
      );
    const nextOffset = input.offset + count;
    return groupedResult({
      response: input.response,
      models: input.models,
      group_by: input.group_by,
      representative_limit: input.representative_limit,
      mode: 'groups',
      groups,
      atomIdsOnWire: groups.flatMap((group) => group.representative_atom_ids),
      next_cursor:
        nextOffset < input.models.length
          ? cursorForGroupPage({
              response: input.response,
              group_by: input.group_by,
              offset: nextOffset,
              representative_limit: input.representative_limit,
              snapshot_digest: input.snapshot_digest,
            })
          : null,
    });
  };
  const count = largestFitting(
    available,
    (n) => jsonByteLength(page(n)) <= input.responseByteCeiling,
  );
  if (count === 0 && available > 0) {
    throw new Error(
      `find_clusters: one grouped header exceeds the ${input.responseByteCeiling}-byte response ceiling; lower representative_limit`,
    );
  }
  return page(count);
}

function buildMemberPage(input: {
  response: RecentWorkContextResponse;
  models: readonly DiscoveryGroupModel[];
  group: DiscoveryGroupModel;
  group_by: DiscoveryGroupBy;
  offset: number;
  representative_limit: number;
  responseByteCeiling: number;
}): GroupedFindClustersResult {
  if (input.offset >= input.group.member_order.length) {
    throw new DiscoveryCursorError('STALE', 'member offset is beyond the current group');
  }
  const page = (count: number): GroupedFindClustersResult => {
    const atomIds = input.group.member_order.slice(input.offset, input.offset + count);
    const nextOffset = input.offset + count;
    return groupedResult({
      response: input.response,
      models: input.models,
      group_by: input.group_by,
      representative_limit: input.representative_limit,
      mode: 'members',
      groups: [{ ...input.group.wire, membership_cursor: null }],
      atomIdsOnWire: atomIds,
      next_cursor:
        nextOffset < input.group.member_order.length
          ? cursorForMemberPage({
              response: input.response,
              group_by: input.group_by,
              group: input.group,
              offset: nextOffset,
              representative_limit: input.representative_limit,
            })
          : null,
      membership_page: {
        group_id: input.group.wire.group_id,
        atom_ids: atomIds,
        atoms_returned: atomIds.length,
        atoms_total: input.group.member_order.length,
      },
    });
  };
  const count = largestFitting(
    input.group.member_order.length - input.offset,
    (n) => jsonByteLength(page(n)) <= input.responseByteCeiling,
  );
  if (count === 0) {
    throw new Error(
      `find_clusters: one member ID exceeds the ${input.responseByteCeiling}-byte response ceiling`,
    );
  }
  return page(count);
}

export async function findGroupedClusters(
  storage: Storage,
  params: GroupedFindClustersParams,
  now: Date,
  responseByteCeiling: number,
  signal?: AbortSignal,
): Promise<GroupedFindClustersResult> {
  let cursor: DiscoveryCursor | undefined;
  if (params.cursor !== undefined) {
    assertCursorOnly(params);
    cursor = decodeDiscoveryCursor(params.cursor);
  }

  const request = groupedRecentWorkParams(params, cursor);
  const response = await getRecentWorkContext(storage, request.recent, now, 'grouped', signal);
  const models = buildDiscoveryGroups(
    response,
    request.group_by,
    request.representative_limit,
  );

  if (cursor?.kind === 'members') {
    const group = models.find((candidate) => candidate.wire.group_id === cursor!.group_id);
    if (group === undefined) {
      throw new DiscoveryCursorError(
        'STALE',
        'selected group no longer exists inside the frozen window',
      );
    }
    assertFreshCursor(cursor, group.snapshot_digest, 'selected group membership');
    return buildMemberPage({
      response,
      models,
      group,
      group_by: request.group_by,
      offset: cursor.offset,
      representative_limit: request.representative_limit,
      responseByteCeiling,
    });
  }

  const snapshotDigest = discoveryGroupSetDigest(models);
  if (cursor !== undefined) {
    assertFreshCursor(cursor, snapshotDigest, 'group result set');
  }
  return buildGroupPage({
    response,
    models,
    group_by: request.group_by,
    offset: cursor?.offset ?? 0,
    representative_limit: request.representative_limit,
    snapshot_digest: snapshotDigest,
    responseByteCeiling,
  });
}
