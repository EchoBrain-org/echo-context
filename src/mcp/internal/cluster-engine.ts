// Cluster-discovery engine behind `find_clusters` and the service API's `/v1/clusters`.

import { normalizeEvent } from '../../context-adapters/normalization.js';
import { logicalTurnKey } from '../../normalize/logical-turns.js';
import type { NormalizedContextEvent } from '../../normalize/types.js';
import {
  eventStoredBytes,
  StorageBudgetExceededError,
  StorageScanBudgetExceededError,
} from '../../storage/budgets.js';
import type { CaptureEvent, QueryFilter, Storage } from '../../storage/interface.js';
import {
  buildRecentWorkContext,
  DEFAULT_WINDOW_HOURS,
  type ClusterMode,
} from '../../trace/index.js';
import type {
  ArtifactHint,
  Query,
  RecentWorkContextResponse,
  ResponseFormat,
} from '../../trace/types.js';
import { withFsExclusion } from '../util/fs-exclusion.js';
import { assertIsoWithOffset } from '../util/iso8601.js';
import {
  assertAbsoluteRepoPath,
  resolveRepoPath,
  type ResolvedRepoPath,
} from '../util/repo-path.js';
import { WIRE_SHAPE_CAPS } from '../wire-shape/caps.js';

export const STORAGE_OVERFETCH = 10;
export const CLUSTER_MAX_STORAGE_SCAN_WINDOWS = 16;
export const CLUSTER_MAX_DELAYED_STORAGE_SCAN_WINDOWS = 4;
export const CLUSTER_STORAGE_PAGE_ROWS = 500;
export const CLUSTER_MAX_RAW_OBSERVATIONS = 4_000;
export const CLUSTER_MAX_RAW_STORED_BYTES = 32 * 1024 * 1024;

export const MINIMAL_CONTENT_CAP = WIRE_SHAPE_CAPS.minimal_action;

export interface RecentWorkContextParams {
  since?: string;
  until?: string;
  artifact_hint?: ArtifactHint;
  limit?: number;
  window_hours?: number;
  format?: ResponseFormat;
  /** Absolute project root; scopes candidates across sources by canonical project key. */
  repo_path?: string;
}

export function truncateForMinimal(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  if (s.length <= MINIMAL_CONTENT_CAP) return s;
  const dropped = s.length - MINIMAL_CONTENT_CAP;
  return (
    s.slice(0, MINIMAL_CONTENT_CAP) +
    `… [truncated; ${dropped} chars omitted; fetch full atom via search_memories]`
  );
}

function applyMinimal(atom: NormalizedContextEvent): NormalizedContextEvent {
  const input = truncateForMinimal(atom.action.input);
  const output = truncateForMinimal(atom.action.output);
  if (input === atom.action.input && output === atom.action.output) {
    return atom;
  }
  const nextAction: NormalizedContextEvent['action'] = { ...atom.action };
  if (input === undefined) delete nextAction.input;
  else nextAction.input = input;
  if (output === undefined) delete nextAction.output;
  else nextAction.output = output;
  return { ...atom, action: nextAction };
}

interface ClusterStoragePage {
  events: CaptureEvent[];
  logicalCandidateCount: number;
  onTimeTruncationReason?: ClusterInputTruncationReason;
  delayedTruncationReason?: ClusterInputTruncationReason;
}

interface CandidateWindow {
  sinceMs?: number;
  untilMs?: number;
}

const LOCAL_WORKSPACE_PROJECT_PREFIX = 'local:workspace:';

/** Rows admitted through legacy repo_root are normalized onto the query's project
 * identity. Rows carrying an explicit identity field are never changed. */
function normalizeLegacyProjectObservation(
  event: CaptureEvent,
  projectKey: string | undefined,
): CaptureEvent {
  if (
    projectKey === undefined ||
    !projectKey.startsWith(LOCAL_WORKSPACE_PROJECT_PREFIX)
  ) {
    return event;
  }
  const canonicalRoot = projectKey.slice(LOCAL_WORKSPACE_PROJECT_PREFIX.length);
  if (canonicalRoot.length === 0) return event;

  const metadata = event.metadata;
  if (
    metadata === undefined ||
    Object.prototype.hasOwnProperty.call(metadata, 'project_key') ||
    Object.prototype.hasOwnProperty.call(metadata, 'canonical_root')
  ) {
    return event;
  }
  const observedRoot = metadata['repo_root'];
  if (typeof observedRoot !== 'string') return event;

  return {
    ...event,
    metadata: {
      ...metadata,
      project_key: projectKey,
      canonical_root: canonicalRoot,
      observed_root: observedRoot,
    },
  };
}

interface LogicalCandidateInspection {
  inWindow: boolean;
  logicalKey?: string;
}

function timestampFallsWithinCandidateWindow(
  timestamp: string,
  window: CandidateWindow,
): boolean {
  const timestampMs = Date.parse(timestamp);
  if (Number.isNaN(timestampMs)) return false;
  if (window.sinceMs !== undefined && timestampMs < window.sinceMs)
    return false;
  if (window.untilMs !== undefined && timestampMs >= window.untilMs)
    return false;
  return true;
}

function inspectLogicalCandidate(
  event: CaptureEvent,
  window: CandidateWindow,
): LogicalCandidateInspection {
  let atom: NormalizedContextEvent | null;
  try {
    atom = normalizeEvent(event);
  } catch {
    // Malformed observations get no logical key, so they cannot satisfy the early-stop target.
    return {
      inWindow: timestampFallsWithinCandidateWindow(event.timestamp, window),
    };
  }
  if (atom === null) return { inWindow: false };

  if (!timestampFallsWithinCandidateWindow(atom.time.occurred_at, window)) {
    return { inWindow: false };
  }
  // Inherited rows cannot satisfy the early-stop target. Rows with no identity stay
  // distinct candidates.
  const logicalKey = logicalTurnKey(atom);
  if (logicalKey !== undefined) {
    return atom.conversation?.observation_kind === 'inherited'
      ? { inWindow: true }
      : { inWindow: true, logicalKey };
  }
  return { inWindow: true, logicalKey: `raw\u0000${event.id}` };
}

function isRequestTooLarge(
  error: unknown,
  operation: 'query' | 'getByIds',
): error is StorageBudgetExceededError {
  return (
    error instanceof StorageBudgetExceededError &&
    error.code === 'request_too_large' &&
    error.operation === operation
  );
}

interface AdaptiveQueryPage {
  rows: CaptureEvent[];
  rowLimit: number;
}

/** Retries the same keyset boundary with a smaller row limit until a page fits the byte
 * budget. The caller advances only after a successful page, so no row is skipped. */
async function queryClusterPage(
  storage: Storage,
  filter: QueryFilter,
  rowLimit: number,
): Promise<AdaptiveQueryPage> {
  try {
    return {
      rows: await storage.query({ ...filter, limit: rowLimit }),
      rowLimit,
    };
  } catch (error) {
    if (!isRequestTooLarge(error, 'query') || rowLimit <= 1) throw error;
    return queryClusterPage(storage, filter, Math.max(1, Math.floor(rowLimit / 2)));
  }
}

type ClusterInputTruncationReason =
  'storage_windows' | 'raw_observations' | 'raw_bytes';
type ClusterRowConsumer = (
  rows: readonly CaptureEvent[],
) => ClusterInputTruncationReason | undefined;

async function hydrateClusterIdBatch(
  storage: Storage,
  ids: readonly string[],
  consume: ClusterRowConsumer,
): Promise<ClusterInputTruncationReason | undefined> {
  if (ids.length === 0) return undefined;
  try {
    return consume(await storage.getByIds(ids));
  } catch (error) {
    if (!isRequestTooLarge(error, 'getByIds') || ids.length <= 1) throw error;
    const middle = Math.floor(ids.length / 2);
    const leftReason = await hydrateClusterIdBatch(storage, ids.slice(0, middle), consume);
    if (leftReason !== undefined) return leftReason;
    return hydrateClusterIdBatch(storage, ids.slice(middle), consume);
  }
}

/** Hydrates matches in byte-budgeted batches so the hydrated set stays under the
 * retained-byte ceiling. */
async function hydrateClusterMatches(
  storage: Storage,
  ids: readonly string[],
  consume: ClusterRowConsumer,
): Promise<ClusterInputTruncationReason | undefined> {
  for (let offset = 0; offset < ids.length; offset += 100) {
    const reason = await hydrateClusterIdBatch(
      storage,
      ids.slice(offset, offset + 100),
      consume,
    );
    if (reason !== undefined) return reason;
  }
  return undefined;
}

function captureEventStoredBytes(event: CaptureEvent): number {
  const encodedMetadata =
    event.metadata === undefined ? null : (JSON.stringify(event.metadata) ?? null);
  return eventStoredBytes({
    id: event.id,
    source: event.source,
    timestamp: event.timestamp,
    content: event.content,
    metadataJson: encodedMetadata,
    embeddingBytes: (event.embedding?.length ?? 0) * Float32Array.BYTES_PER_ELEMENT,
  });
}

interface ClusterLaneScan {
  filter: QueryFilter;
  maxWindows: number;
  order: 'asc' | 'desc';
}

/** Reads cluster input through two bounded lanes: first the indexed `[since, until)`
 * observation window, then observations captured at or after `until` whose occurrence
 * time falls in the window. Both lanes share the retained row/byte ceilings. */
async function queryClusterEvents(
  storage: Storage,
  filter: QueryFilter,
  requested: number,
): Promise<ClusterStoragePage> {
  const events: CaptureEvent[] = [];
  const seen = new Set<string>();
  const logicalCandidates = new Set<string>();
  const candidateWindow: CandidateWindow = {
    ...(filter.since !== undefined
      ? { sinceMs: Date.parse(filter.since) }
      : {}),
    ...(filter.until !== undefined
      ? { untilMs: Date.parse(filter.until) }
      : {}),
  };
  let retainedBytes = 0;

  const appendUnique = (
    rows: readonly CaptureEvent[],
  ): ClusterInputTruncationReason | undefined => {
    for (const storedEvent of rows) {
      if (seen.has(storedEvent.id)) continue;
      const event = normalizeLegacyProjectObservation(
        storedEvent,
        filter.project_key,
      );
      const inspection = inspectLogicalCandidate(event, candidateWindow);
      seen.add(event.id);
      // Out-of-window rows are rejected before the retained-input ceilings are charged.
      if (!inspection.inWindow) continue;
      if (events.length >= CLUSTER_MAX_RAW_OBSERVATIONS) {
        return 'raw_observations';
      }
      const storedBytes = captureEventStoredBytes(event);
      if (retainedBytes + storedBytes > CLUSTER_MAX_RAW_STORED_BYTES) {
        return 'raw_bytes';
      }
      events.push(event);
      retainedBytes += storedBytes;
      if (inspection.logicalKey !== undefined) {
        logicalCandidates.add(inspection.logicalKey);
      }
    }
    return undefined;
  };

  const scanLane = async (
    lane: ClusterLaneScan,
  ): Promise<ClusterInputTruncationReason | undefined> => {
    let cursor = lane.order === 'desc' ? lane.filter.before : lane.filter.after;
    let byteSafePageRows = CLUSTER_STORAGE_PAGE_ROWS;
    const consume: ClusterRowConsumer = appendUnique;

    for (let window = 0; window < lane.maxWindows; window += 1) {
      const remaining = requested - logicalCandidates.size;
      if (remaining <= 0) return undefined;
      const pageLimit = Math.min(
        byteSafePageRows,
        CLUSTER_STORAGE_PAGE_ROWS,
        Math.max(remaining, Math.min(requested, 100)),
      );
      try {
        const page = await queryClusterPage(
          storage,
          {
            ...lane.filter,
            ...(lane.order === 'desc' ? { before: cursor } : { after: cursor }),
          },
          pageLimit,
        );
        byteSafePageRows = Math.min(byteSafePageRows, page.rowLimit);
        const truncationReason = consume(page.rows);
        if (truncationReason !== undefined) {
          return logicalCandidates.size < requested
            ? truncationReason
            : undefined;
        }
        if (
          logicalCandidates.size >= requested ||
          page.rows.length < page.rowLimit
        ) {
          return undefined;
        }
        const last = page.rows[page.rows.length - 1];
        if (last === undefined) return undefined;
        cursor = { timestamp: last.timestamp, id: last.id };
      } catch (error) {
        if (!(error instanceof StorageScanBudgetExceededError)) throw error;
        const truncationReason = await hydrateClusterMatches(
          storage,
          error.matched_ids,
          consume,
        );
        if (truncationReason !== undefined) {
          return logicalCandidates.size < requested
            ? truncationReason
            : undefined;
        }
        cursor = error.resume_cursor;
      }
    }

    return logicalCandidates.size < requested ? 'storage_windows' : undefined;
  };

  const onTimeFilter: QueryFilter = {
    ...filter,
    order: 'desc',
  };
  delete onTimeFilter.after;
  const onTimeTruncationReason = await scanLane({
    filter: onTimeFilter,
    maxWindows: CLUSTER_MAX_STORAGE_SCAN_WINDOWS,
    order: 'desc',
  });

  let delayedTruncationReason: ClusterInputTruncationReason | undefined;
  if (
    onTimeTruncationReason === undefined &&
    logicalCandidates.size < requested &&
    filter.until !== undefined
  ) {
    const delayedFilter: QueryFilter = {
      ...filter,
      since: filter.until,
      order: 'asc',
    };
    delete delayedFilter.until;
    delete delayedFilter.before;
    delete delayedFilter.after;
    delayedTruncationReason = await scanLane({
      filter: delayedFilter,
      maxWindows: CLUSTER_MAX_DELAYED_STORAGE_SCAN_WINDOWS,
      order: 'asc',
    });
  }

  events.sort(compareCaptureEventsNewestFirst);
  return {
    events,
    logicalCandidateCount: logicalCandidates.size,
    ...(onTimeTruncationReason !== undefined ? { onTimeTruncationReason } : {}),
    ...(delayedTruncationReason !== undefined
      ? { delayedTruncationReason }
      : {}),
  };
}

function compareCaptureEventsNewestFirst(left: CaptureEvent, right: CaptureEvent): number {
  if (left.timestamp < right.timestamp) return 1;
  if (left.timestamp > right.timestamp) return -1;
  if (left.id < right.id) return 1;
  if (left.id > right.id) return -1;
  return 0;
}

async function runRecentWorkContextPass(
  storage: Storage,
  since: string,
  until: string,
  limit: number | undefined,
  windowHours: number,
  format: ResponseFormat,
  artifactHint: ArtifactHint | undefined,
  repoPath: ResolvedRepoPath | null,
  mode: ClusterMode,
): Promise<RecentWorkContextResponse> {
  const storageCap = limit === undefined ? Infinity : limit * STORAGE_OVERFETCH;
  const storagePage = await queryClusterEvents(
    storage,
    withFsExclusion({
      since,
      until,
      ...(repoPath !== null
        ? {
            project_key: repoPath.project_key,
            legacy_project_roots: repoPath.legacy_project_roots,
          }
        : {}),
    }),
    storageCap,
  );
  const events = storagePage.events;

  const query: Query = {
    since,
    until,
    window_hours: windowHours,
    format,
  };
  if (limit !== undefined) {
    query.limit = limit;
  }
  if (artifactHint !== undefined) {
    query.artifact_hint = artifactHint;
  }
  if (repoPath !== null) {
    query.repo_path = repoPath.normalized_path;
  }

  const response = buildRecentWorkContext(events, query, normalizeEvent, mode);

  if (storagePage.logicalCandidateCount >= storageCap) {
    response.truncation.truncated = true;
    response.warnings.push(
      'storage cap hit (logical candidates >= limit * STORAGE_OVERFETCH); ' +
        'logical turns in window may be truncated. ' +
        'Narrow since/until or repo_path to retain them.',
    );
  }
  if (storagePage.onTimeTruncationReason !== undefined) {
    response.truncation.truncated = true;
    if (storagePage.onTimeTruncationReason === 'storage_windows') {
      response.warnings.push(
        `[STORAGE_SCAN_BUDGET] indexed on-time cluster input exhausted ${CLUSTER_MAX_STORAGE_SCAN_WINDOWS} bounded storage windows; clusters may omit older matching atoms. Narrow since/until/repo scope and retry.`,
      );
    } else {
      const budget =
        storagePage.onTimeTruncationReason === 'raw_bytes'
          ? `${CLUSTER_MAX_RAW_STORED_BYTES} retained bytes`
          : `${CLUSTER_MAX_RAW_OBSERVATIONS} raw observations`;
      response.warnings.push(
        `[STORAGE_INPUT_BUDGET] indexed on-time cluster input reached its bounded ${budget}; clusters may omit older matching atoms. Narrow since/until/repo scope and retry.`,
      );
    }
  }
  if (storagePage.delayedTruncationReason !== undefined) {
    response.truncation.truncated = true;
    if (storagePage.delayedTruncationReason === 'storage_windows') {
      response.warnings.push(
        `[DELAYED_OBSERVATION_SCAN_BUDGET] delayed-observation recovery exhausted ${CLUSTER_MAX_DELAYED_STORAGE_SCAN_WINDOWS} bounded storage windows captured at or after the requested until. Indexed on-time results are preserved, but later-captured observations whose occurrence belongs to this window may be omitted. Use repo_path where available or inspect later capture ranges for complete delayed coverage.`,
      );
    } else {
      const budget =
        storagePage.delayedTruncationReason === 'raw_bytes'
          ? `${CLUSTER_MAX_RAW_STORED_BYTES} retained bytes`
          : `${CLUSTER_MAX_RAW_OBSERVATIONS} raw observations`;
      response.warnings.push(
        `[DELAYED_OBSERVATION_INPUT_BUDGET] delayed-observation recovery reached the shared bounded ${budget}. Indexed on-time results are preserved, but later-captured observations whose occurrence belongs to this window may be omitted. Use repo_path where available or inspect later capture ranges for complete delayed coverage.`,
      );
    }
  }

  return response;
}

/** Returns clusters of related events joined by shared artifacts within a recent time window. */
export async function getRecentWorkContext(
  storage: Storage,
  params: RecentWorkContextParams,
  now: Date = new Date(),
  mode: ClusterMode = 'ranked',
): Promise<RecentWorkContextResponse> {
  assertIsoWithOffset('find_clusters', 'since', params.since);
  assertIsoWithOffset('find_clusters', 'until', params.until);
  const windowMs = DEFAULT_WINDOW_HOURS * 60 * 60 * 1000;
  const until = params.until ?? now.toISOString();
  const since = params.since ?? new Date(Date.parse(until) - windowMs).toISOString();
  const format: ResponseFormat = params.format ?? 'minimal';

  let repoPath: ResolvedRepoPath | null = null;
  if (params.repo_path !== undefined) {
    assertAbsoluteRepoPath('get_recent_work_context', params.repo_path);
    repoPath = await resolveRepoPath(params.repo_path);
  }

  const response = await runRecentWorkContextPass(
    storage,
    since,
    until,
    params.limit,
    params.window_hours ?? DEFAULT_WINDOW_HOURS,
    format,
    params.artifact_hint,
    repoPath,
    mode,
  );

  if (format === 'minimal') {
    const minimalAtoms: Record<string, NormalizedContextEvent> = {};
    for (const [id, atom] of Object.entries(response.atoms)) {
      minimalAtoms[id] = applyMinimal(atom);
    }
    return { ...response, atoms: minimalAtoms };
  }

  return response;
}
