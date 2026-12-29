// `wait_for_new_turns`: stateless long-poll. No subscriber registry and no module-level
// mutable state; each call polls storage independently. A source_app name in `sources` is
// a prefix match across all sessions of that app.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  StorageBudgetExceededError,
  StorageScanBudgetExceededError,
} from '../../storage/budgets.js';
import type { CaptureEvent, QueryFilter, Storage } from '../../storage/interface.js';
import { canonicalizeTimestamp, compareTimestampInstants } from '../../util/timestamp.js';
import { withFsExclusion } from '../util/fs-exclusion.js';
import { assertIsoWithOffset, isoStringWithOffset } from '../util/iso8601.js';
import { strictInputSchema } from '../util/strict-input.js';
import {
  assertAbsoluteRepoPath,
  resolveRepoPath,
  type ResolvedRepoPath,
} from '../util/repo-path.js';
import { buildSourceAppMap, SOURCE_APP_VALUES, type SourceApp } from '../util/source-app.js';

const SCHEMA_VERSION = 1;

export const WAIT_MAX_SOURCES = 8;
export const WAIT_DEFAULT_TIMEOUT_SECONDS = 30;
export const WAIT_MAX_TIMEOUT_SECONDS = 60;
export const WAIT_DEFAULT_POLL_INTERVAL_MS = 1_000;
// Page size. A same-timestamp group at the page boundary may extend a page past it.
export const WAIT_MAX_RETURNED_TURNS = 20;
// Per-source fetch window, oldest first. Larger than the return cap so overflow is
// detectable and rows at exactly `since` cannot starve the window. A tie group larger
// than this window can still be split.
export const WAIT_PER_POLL_LIMIT_PER_SOURCE = 2 * WAIT_MAX_RETURNED_TURNS + 1;
export const WAIT_MAX_STORAGE_SCAN_WINDOWS = 4;

// Names in this set resolve by prefix; any other source is an exact match.
const SOURCE_APP_SET = new Set<string>(SOURCE_APP_VALUES);

export const WAIT_FOR_NEW_TURNS_DESCRIPTION =
  'Long-poll for new context atoms. Provide non-empty `sources`, non-empty `source_prefix`, or both. In `sources`, app names (`cursor`, `claude_code`, `codex`, `git`, `granola`) match every captured source for that app; other strings are exact sources. `source_prefix` is additive, so combining it with `sources` returns their union. Duplicate selectors are de-duplicated.\n\n' +
  '`since` is exclusive and must carry an explicit UTC offset (`Z` or `±HH:MM`) — offset-less timestamps are rejected, because a local-time misparse feeds a future watermark into the `next_since` loop and silently hides every new turn. The response contains oldest-first `turn_ids`; fetch bodies with `get_atoms`. Always pass the returned `next_since` into the next call, including after an empty timeout. At most 20 IDs normally return per wake, with coded warnings for backlog, timestamp-tie, or storage-scan limits. `timeout` defaults to 30 seconds and is capped at 60. Client cancellation stops polling promptly.';

export interface WaitForNewTurnsParams {
  /** At least one of `sources` or `source_prefix` must be non-empty. */
  sources?: string[];
  /** Matches any atom whose `source` starts with this prefix; unioned with `sources`. */
  source_prefix?: string;
  since: string;
  timeout?: number;
  /** Absolute project root; AND-joined onto every per-source poll. */
  repo_path?: string;
}

export interface WaitForNewTurnsResult {
  schema_version: 1;
  tool: 'wait_for_new_turns';
  /** Ids only; bodies come from `get_atoms`. */
  turn_ids: string[];
  next_since: string;
  timed_out: boolean;
  warnings: string[];
}

interface ResolvedSources {
  exact: string[];
  prefixes: string[];
}

export function resolveSources(sources: readonly string[]): ResolvedSources {
  const sourceAppMap = buildSourceAppMap();
  const exact = new Set<string>();
  const prefixes = new Set<string>();
  for (const s of sources) {
    if (SOURCE_APP_SET.has(s)) {
      prefixes.add(sourceAppMap[s as SourceApp]);
    } else {
      exact.add(s);
    }
  }
  return { exact: [...exact], prefixes: [...prefixes] };
}

interface PollPage {
  /** Oldest-first (timestamp ASC, id ASC) page of matched rows. */
  rows: WaitRow[];
  /** More rows matched than the page carries. */
  overflow: boolean;
  /** The lossy case: one same-timestamp group in one source exceeds the fetch window, so
   *  the page may carry part of it and the chained call may skip the rest. */
  tieGroupMayBeIncomplete?: boolean;
  /** A sparse storage scan used every bounded window. Advisory, not an error. */
  scanTruncated?: boolean;
}

interface SourcePollPage {
  rows: WaitRow[];
  scanTruncated: boolean;
}

type WaitRow = Pick<CaptureEvent, 'id' | 'timestamp'>;

interface WaitCandidatePage {
  rows: CaptureEvent[];
  rowLimit: number;
}

/** Rows explicitly marked inherited do not wake a waiter; missing, `unknown` and
 * malformed markers stay eligible. */
function isWakeEligibleObservation(event: CaptureEvent): boolean {
  return event.metadata?.['observation_kind'] !== 'inherited';
}

function compactWakeRow(event: CaptureEvent): WaitRow {
  return { id: event.id, timestamp: event.timestamp };
}

async function hydrateEligibleIdBatch(
  storage: Storage,
  ids: readonly string[],
): Promise<WaitRow[]> {
  if (ids.length === 0) return [];
  try {
    return (await storage.getByIds(ids))
      .filter(isWakeEligibleObservation)
      .map(compactWakeRow);
  } catch (error) {
    if (
      !(error instanceof StorageBudgetExceededError) ||
      error.code !== 'request_too_large' ||
      error.operation !== 'getByIds' ||
      ids.length <= 1
    ) {
      throw error;
    }
    const middle = Math.floor(ids.length / 2);
    return [
      ...(await hydrateEligibleIdBatch(storage, ids.slice(0, middle))),
      ...(await hydrateEligibleIdBatch(storage, ids.slice(middle))),
    ];
  }
}

async function hydrateScanMatches(
  storage: Storage,
  ids: readonly string[],
): Promise<WaitRow[]> {
  const rows: WaitRow[] = [];
  for (let offset = 0; offset < ids.length; offset += 100) {
    rows.push(...(await hydrateEligibleIdBatch(storage, ids.slice(offset, offset + 100))));
  }
  return rows;
}

async function queryWaitCandidatePage(
  storage: Storage,
  filter: QueryFilter,
  after: QueryFilter['after'],
  rowLimit: number,
): Promise<WaitCandidatePage> {
  try {
    return {
      rows: await storage.query({ ...filter, after, limit: rowLimit }),
      rowLimit,
    };
  } catch (error) {
    if (
      error instanceof StorageBudgetExceededError &&
      error.code === 'request_too_large' &&
      error.operation === 'query' &&
      rowLimit > 1
    ) {
      return queryWaitCandidatePage(
        storage,
        filter,
        after,
        Math.max(1, Math.floor(rowLimit / 2)),
      );
    }
    throw error;
  }
}

/** Queries one source through a finite number of resumable scan windows. */
async function queryPollSource(storage: Storage, filter: QueryFilter): Promise<SourcePollPage> {
  const requested = filter.limit ?? WAIT_PER_POLL_LIMIT_PER_SOURCE;
  const rows: WaitRow[] = [];
  let after = filter.after;
  let byteSafePageRows = requested;

  for (let window = 0; window < WAIT_MAX_STORAGE_SCAN_WINDOWS; window += 1) {
    const remaining = requested - rows.length;
    if (remaining <= 0) return { rows: rows.slice(0, requested), scanTruncated: false };
    let page: WaitCandidatePage;
    try {
      page = await queryWaitCandidatePage(
        storage,
        filter,
        after,
        Math.min(byteSafePageRows, remaining),
      );
    } catch (error) {
      if (!(error instanceof StorageScanBudgetExceededError)) throw error;
      rows.push(...(await hydrateScanMatches(storage, error.matched_ids)));
      if (rows.length >= requested) {
        return { rows: rows.slice(0, requested), scanTruncated: false };
      }
      after = error.resume_cursor;
      continue;
    }
    byteSafePageRows = Math.min(byteSafePageRows, page.rowLimit);
    const candidates = page.rows;

    for (const candidate of candidates) {
      if (isWakeEligibleObservation(candidate)) rows.push(compactWakeRow(candidate));
    }
    if (rows.length >= requested) {
      return { rows: rows.slice(0, requested), scanTruncated: false };
    }

    // A short raw page means the source is exhausted. A full page of inherited copies does
    // not: continue after its last row so a real turn behind them can still wake the caller.
    if (candidates.length < page.rowLimit) {
      rows.sort((left, right) => {
        if (left.timestamp < right.timestamp) return -1;
        if (left.timestamp > right.timestamp) return 1;
        if (left.id < right.id) return -1;
        if (left.id > right.id) return 1;
        return 0;
      });
      return { rows: rows.slice(0, requested), scanTruncated: false };
    }
    const lastCandidate = candidates[candidates.length - 1];
    if (lastCandidate === undefined) {
      return { rows: rows.slice(0, requested), scanTruncated: false };
    }
    after = { timestamp: lastCandidate.timestamp, id: lastCandidate.id };
  }

  rows.sort((left, right) => {
    if (left.timestamp < right.timestamp) return -1;
    if (left.timestamp > right.timestamp) return 1;
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });
  return { rows: rows.slice(0, requested), scanTruncated: rows.length < requested };
}

/** One poll pass: one oldest-first query per source, filtered to strictly after `since`
 *  (storage uses `>=`), merged by id and sorted (timestamp ASC, id ASC). Over the cap, the
 *  oldest page is returned, extended through any same-timestamp group at its boundary:
 *  the remaining members of a split group would be skipped by the next strict-after call. */
async function pollOnce(
  storage: Storage,
  resolved: ResolvedSources,
  since: string,
  repoPath: ResolvedRepoPath | null,
): Promise<PollPage> {
  const filterCommon: QueryFilter = withFsExclusion({
    since,
    limit: WAIT_PER_POLL_LIMIT_PER_SOURCE,
    ...(repoPath !== null
      ? {
          project_key: repoPath.project_key,
          legacy_project_roots: repoPath.legacy_project_roots,
        }
      : {}),
  });
  const filterCommonAsc: QueryFilter = { ...filterCommon, order: 'asc' };
  const queries: Promise<SourcePollPage>[] = [];
  for (const exact of resolved.exact) {
    queries.push(queryPollSource(storage, { ...filterCommonAsc, source: exact }));
  }
  for (const prefix of resolved.prefixes) {
    queries.push(queryPollSource(storage, { ...filterCommonAsc, source_prefix: prefix }));
  }
  const results = await Promise.all(queries);
  const scanTruncated = results.some((result) => result.scanTruncated);

  const merged = new Map<string, WaitRow>();
  for (const result of results) {
    for (const r of result.rows) {
      if (r.timestamp <= since) continue;
      merged.set(r.id, r);
    }
  }
  const all = [...merged.values()];
  all.sort((a, b) => {
    if (a.timestamp < b.timestamp) return -1;
    if (a.timestamp > b.timestamp) return 1;
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  // A source that filled its window may hold more rows at its last timestamp, so a tie
  // group ending there cannot be proven complete.
  const fullWindowHorizons = new Set<string>();
  for (const { rows } of results) {
    if (rows.length === WAIT_PER_POLL_LIMIT_PER_SOURCE) {
      fullWindowHorizons.add(rows[rows.length - 1]!.timestamp);
    }
  }

  let end = all.length;
  let overflow = false;
  if (all.length > WAIT_MAX_RETURNED_TURNS) {
    const boundaryTs = all[WAIT_MAX_RETURNED_TURNS - 1]!.timestamp;
    end = WAIT_MAX_RETURNED_TURNS;
    while (end < all.length && all[end]!.timestamp === boundaryTs) end += 1;
    overflow = true;
  }

  // A group at a full-window horizon is held back whole so the chained call refetches it.
  // A single group larger than the window ships flagged: the documented lossy case.
  if (end > 0) {
    const pageEndTs = all[end - 1]!.timestamp;
    if (fullWindowHorizons.has(pageEndTs)) {
      let held = end;
      while (held > 0 && all[held - 1]!.timestamp === pageEndTs) held -= 1;
      if (held > 0) {
        return { rows: all.slice(0, held), overflow: true, scanTruncated };
      }
      return {
        rows: all.slice(0, end),
        overflow: true,
        tieGroupMayBeIncomplete: true,
        scanTruncated,
      };
    }
  }
  return { rows: all.slice(0, end), overflow, scanTruncated };
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error('wait_for_new_turns: request aborted');
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw abortReason(signal);
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export interface WaitForNewTurnsOptions {
  pollIntervalMs?: number;
  /** Clock for poll deadlines and the next_since upper bound; never the source of next_since. */
  now?: () => Date;
  signal?: AbortSignal;
}

export async function waitForNewTurns(
  storage: Storage,
  params: WaitForNewTurnsParams,
  options: WaitForNewTurnsOptions = {},
): Promise<WaitForNewTurnsResult> {
  const hasSources = params.sources !== undefined && params.sources.length > 0;
  const hasSourcePrefix = params.source_prefix !== undefined && params.source_prefix.length > 0;
  if (!hasSources && !hasSourcePrefix) {
    throw new Error(
      'wait_for_new_turns: at least one of sources[] (non-empty) or source_prefix (non-empty) must be present',
    );
  }
  if (hasSources && params.sources!.length > WAIT_MAX_SOURCES) {
    throw new Error(`wait_for_new_turns: sources exceeds max ${WAIT_MAX_SOURCES} per call`);
  }
  if (params.since === undefined) {
    throw new Error('wait_for_new_turns: since must be a valid ISO 8601 timestamp');
  }
  assertIsoWithOffset('wait_for_new_turns', 'since', params.since);
  const since = canonicalizeTimestamp(params.since);
  const warnings: string[] = [];

  let repoPath: ResolvedRepoPath | null = null;
  if (params.repo_path !== undefined) {
    assertAbsoluteRepoPath('wait_for_new_turns', params.repo_path);
    repoPath = await resolveRepoPath(params.repo_path);
  }

  let timeoutSec = params.timeout ?? WAIT_DEFAULT_TIMEOUT_SECONDS;
  if (timeoutSec > WAIT_MAX_TIMEOUT_SECONDS) timeoutSec = WAIT_MAX_TIMEOUT_SECONDS;
  if (timeoutSec < 0) timeoutSec = 0;

  const pollIntervalMs = options.pollIntervalMs ?? WAIT_DEFAULT_POLL_INTERVAL_MS;
  const now = options.now ?? (() => new Date());
  const signal = options.signal;

  // A next_since ahead of server time would hide every new turn from the strict-after
  // loop, so it is clamped to now. The cost is at most a re-delivered turn.
  const clampNextSince = (candidate: string): string => {
    const nowIso = now().toISOString();
    if (compareTimestampInstants(candidate, nowIso) <= 0) return candidate;
    warnings.push(
      `[NEXT_SINCE_CLAMP] computed next_since ${candidate} is ahead of server time; clamped to ${nowIso} — a future watermark (usually a stripped or missing UTC offset in since) would hide every new turn from the chained call`,
    );
    return nowIso;
  };

  const resolved = hasSources
    ? resolveSources(params.sources!)
    : { exact: [] as string[], prefixes: [] as string[] };
  if (hasSourcePrefix) {
    if (!resolved.prefixes.includes(params.source_prefix!)) {
      resolved.prefixes.push(params.source_prefix!);
    }
  }
  if (resolved.exact.length === 0 && resolved.prefixes.length === 0) {
    warnings.push('wait_for_new_turns: no sources resolved to a query');
    return {
      schema_version: SCHEMA_VERSION,
      tool: 'wait_for_new_turns',
      turn_ids: [],
      next_since: clampNextSince(since),
      timed_out: true,
      warnings,
    };
  }

  const startMs = now().getTime();
  const deadlineMs = startMs + timeoutSec * 1000;

  throwIfAborted(signal);
  let page = await pollOnce(storage, resolved, since, repoPath);
  while (
    page.rows.length === 0 &&
    page.scanTruncated !== true &&
    now().getTime() < deadlineMs
  ) {
    const remaining = deadlineMs - now().getTime();
    if (remaining <= 0) break;
    await sleep(Math.min(pollIntervalMs, remaining), signal);
    throwIfAborted(signal);
    page = await pollOnce(storage, resolved, since, repoPath);
  }

  // next_since is never a fresh wall-clock read: event timestamps can be stored after
  // ingest lag, and a watermark ahead of delivered data would skip them. It is the last
  // returned turn's timestamp, or the caller's `since` when nothing was returned.
  const { rows, overflow, tieGroupMayBeIncomplete, scanTruncated } = page;
  const next_since = clampNextSince(
    rows.length > 0 ? rows[rows.length - 1]!.timestamp : since,
  );
  const timed_out = rows.length === 0;
  if (overflow) {
    warnings.push(
      `wait_for_new_turns: more than ${WAIT_MAX_RETURNED_TURNS} new turns matched; returning the oldest ${rows.length} — chain immediately with next_since to page through the backlog`,
    );
  }
  if (tieGroupMayBeIncomplete === true) {
    warnings.push(
      `wait_for_new_turns: a single same-timestamp group exceeded the per-source fetch window (${WAIT_PER_POLL_LIMIT_PER_SOURCE}); its unfetched members share next_since's timestamp and the chained strict-after call may skip them — recover the full set via search_memories with since just before next_since`,
    );
  }
  if (scanTruncated === true) {
    warnings.push(
      `wait_for_new_turns: bounded storage scan exhausted after ${WAIT_MAX_STORAGE_SCAN_WINDOWS} windows; older matches may remain — narrow since/source scope and retry`,
    );
  }

  return {
    schema_version: SCHEMA_VERSION,
    tool: 'wait_for_new_turns',
    turn_ids: rows.map((r) => r.id),
    next_since,
    timed_out,
    warnings,
  };
}

const waitOutputSchema = {
  schema_version: z.literal(1),
  tool: z.literal('wait_for_new_turns'),
  turn_ids: z.array(z.string()),
  next_since: z.string(),
  timed_out: z.boolean(),
  warnings: z.array(z.string()),
};

export function registerWaitForNewTurns(server: McpServer, storage: Storage): void {
  server.registerTool(
    'wait_for_new_turns',
    {
      description: WAIT_FOR_NEW_TURNS_DESCRIPTION,
      inputSchema: strictInputSchema(
        'wait_for_new_turns',
        {
          sources: z.array(z.string().min(1).max(4096)).max(WAIT_MAX_SOURCES).optional(),
          source_prefix: z
            .string()
            .min(1)
            .max(4096)
            .optional()
            .describe(
              'Prefix filter. When combined with sources, results are the union. At least one non-empty selector is required.',
            ),
          since: isoStringWithOffset.describe(
            'Exclusive watermark. Must carry an explicit offset (Z or ±HH:MM); offset-less timestamps are rejected.',
          ),
          timeout: z.number().int().min(0).max(WAIT_MAX_TIMEOUT_SECONDS).optional(),
          repo_path: z
            .string()
            .max(4096)
            .optional()
            .describe(
              'Absolute project root. AND-filters each source query by canonical project identity.',
            ),
        },
        {
          jsonSchemaExtras: {
            anyOf: [
              { required: ['sources'], properties: { sources: { minItems: 1 } } },
              { required: ['source_prefix'] },
            ],
          },
        },
      ),
      outputSchema: waitOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input, extra) => {
      const params = input as WaitForNewTurnsParams;
      let result: WaitForNewTurnsResult;
      try {
        result = await waitForNewTurns(storage, params, { signal: extra.signal });
      } catch (err) {
        if (extra.signal.aborted) throw err;
        return {
          isError: true,
          content: [{ type: 'text', text: (err as Error).message }],
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}
