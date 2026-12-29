import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  GRANOLA_SIGNAL_INDEX_SOURCE,
  GRANOLA_SIGNAL_SOURCE,
  resolveCurrentGranolaSignalRuns,
} from '../util/granola-signal-runs.js';
import {
  METADATA_MATCH_KEY_WHITELIST,
  type CaptureEvent,
  type QueryFilter,
  type Storage,
} from '../../storage/interface.js';
import {
  STORAGE_GET_BY_IDS_MAX_IDS,
  StorageBudgetExceededError,
  StorageScanBudgetExceededError,
} from '../../storage/budgets.js';
import { withFsExclusion } from '../util/fs-exclusion.js';
import { assertIsoWithOffset, isoStringWithOffset } from '../util/iso8601.js';
import {
  assertAbsoluteRepoPath,
  resolveRepoPath,
  type ResolvedRepoPath,
} from '../util/repo-path.js';
import { buildSourceAppMap, SOURCE_APP_VALUES, type SourceApp } from '../util/source-app.js';
import { strictInputSchema } from '../util/strict-input.js';
import { jsonByteLength } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { clipJsonString } from '../wire-shape/clip.js';
import { projectMatch, type ProjectedMatch } from '../wire-shape/match.js';
import { CursorDecodeError, decodeCursor, emitCursor, encodeCursor } from './_cursor.js';
export { CursorDecodeError, decodeCursor, encodeCursor, type DecodedCursor } from './_cursor.js';

export const SEARCH_MEMORIES_DESCRIPTION =
  "Search the user's captured ECHO memories with case-insensitive literal substring matching; this is NOT a semantic search. Use exact phrases, paths, SHAs, IDs, or error text. Results are newest first.\n\n" +
  'Choose at most one source selector: `source` (one exact captured source), `source_prefix` (all sources beginning with a prefix), or `source_app` (`cursor`, `claude_code`, `codex`, `git`, `granola`). `cursor` covers historical Cursor records; this runtime does not capture new ones. `repo_path` and `metadata_match` add AND filters.\n\n' +
  'Pass `next_cursor` back unchanged as `cursor`. A non-null cursor can mean more matches, a bounded scan continuation, or response-budget trimming; inspect coded `warnings`. `next_cursor: null` means the scanned window ended, but a manifest-cap warning can still make older Granola coverage incomplete. Per-match `truncations` and metadata omission fields are trust signals.';

export const DEFAULT_LIMIT = 10;
export const MAX_LIMIT = 50;
export const SEARCH_QUERY_ECHO_BYTE_CEILING = 4_096;
// Scan budget for requests that filter after storage: at most PAGE_ROWS * MAX_PAGES rows,
// stopping early at MAX_BYTES. Older history continues through next_cursor.
export const SEARCH_SCAN_PAGE_ROWS = 128;
export const SEARCH_SCAN_MAX_PAGES = 16;
export const SEARCH_SCAN_MAX_ROWS = SEARCH_SCAN_PAGE_ROWS * SEARCH_SCAN_MAX_PAGES;
export const SEARCH_SCAN_MAX_BYTES = 16 * 1024 * 1024;
export const SEARCH_MANIFEST_PAGE_ROWS = 128;
export const SEARCH_MANIFEST_MAX_PAGES = 8;
export type MetadataMatchValue = string | string[];

const TOOL_METADATA_MATCH_KEYS: ReadonlySet<string> = new Set([
  ...METADATA_MATCH_KEY_WHITELIST,
  'source',
  'signal_type',
  'canonical_subject',
  'granola_atom_type',
  'note_id',
  'dedupe_key',
  'parent_dedupe_key',
  'extraction_run_id',
]);

const SOURCE_APP_MAP = buildSourceAppMap();

export interface SearchMatch {
  id: string;
  source: string;
  timestamp: string;
  /** Whole unless the turn could not fit a page by itself. */
  content: string;
  bytes_elided?: number;
  /** A value over `WIRE_SHAPE_CAPS.metadata_value` is replaced by
   *  `{__elided: true, original_size: N}`. */
  metadata?: Record<string, unknown>;
  /** Bytes dropped by elision placeholders and by projections. */
  metadata_bytes_elided?: number;
  /** Keys whose value was replaced by the elision placeholder. */
  metadata_keys_elided?: string[];
  /** Count of keys omitted by the per-match whole-metadata budget. */
  metadata_keys_omitted?: number;
  /** Keys whose value was reshaped to a smaller representation, e.g. `tool_calls` to its
   *  name trajectory. The projected value is real data, not a placeholder. */
  metadata_keys_projected?: string[];
  /** Always present. See `ProjectedMatch.truncations` for the vocabulary. */
  truncations: string[];
}

export interface SearchResult {
  matches: SearchMatch[];
  total_returned: number;
  limit_applied: number;
  next_cursor: string | null;
  query_echo: {
    query: string | null;
    source_app: SourceApp | null;
    source_prefix: string | null;
    source: string | null;
    since: string | null;
    until: string | null;
    cursor: string | null;
    limit: number;
    /** Normalized echo of the input; null when not passed. */
    repo_path: string | null;
    /** The caller's `metadata_match`, verbatim. */
    metadata_match: Record<string, MetadataMatchValue> | null;
  };
  /** Always present, possibly empty. */
  warnings: string[];
}

type SearchQueryEcho = SearchResult['query_echo'];

export interface SearchMemoriesParams {
  query?: string;
  source_app?: SourceApp;
  source_prefix?: string;
  /** Exact-source filter; at most one source selector per call. */
  source?: string;
  since?: string;
  until?: string;
  cursor?: string;
  limit?: number;
  /** Absolute project root; AND-joined with the other filters. */
  repo_path?: string;
  /** Metadata-equality predicates, AND-joined. A key outside the storage whitelist, or a
   *  `repo_root` that conflicts with `repo_path`, is an error. */
  metadata_match?: Record<string, MetadataMatchValue>;
}

function clampLimit(input: number | undefined): number {
  if (input === undefined) return DEFAULT_LIMIT;
  const floored = Math.floor(input);
  return Math.min(Math.max(1, floored), MAX_LIMIT);
}

function boundQueryEcho(full: SearchQueryEcho): { echo: SearchQueryEcho; capped: boolean } {
  if (jsonByteLength(full) <= SEARCH_QUERY_ECHO_BYTE_CEILING) {
    return { echo: full, capped: false };
  }
  const clipNullable = (value: string | null): string | null =>
    value === null ? null : clipJsonString(value, 384).value;
  const echo: SearchQueryEcho = {
    query: clipNullable(full.query),
    source_app: full.source_app,
    source_prefix: clipNullable(full.source_prefix),
    source: clipNullable(full.source),
    since: clipNullable(full.since),
    until: clipNullable(full.until),
    cursor: clipNullable(full.cursor),
    limit: full.limit,
    repo_path: clipNullable(full.repo_path),
    metadata_match: full.metadata_match === null ? null : {},
  };
  if (full.metadata_match !== null) {
    const bounded: Record<string, MetadataMatchValue> = {};
    const entries = Object.entries(full.metadata_match).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    for (const [key, value] of entries) {
      const projected = Array.isArray(value)
        ? value.slice(0, 8).map((entry) => clipJsonString(entry, 128).value)
        : clipJsonString(value, 384).value;
      const candidate = { ...bounded, [key]: projected };
      const candidateEcho = { ...echo, metadata_match: candidate };
      if (jsonByteLength(candidateEcho) > SEARCH_QUERY_ECHO_BYTE_CEILING) break;
      bounded[key] = projected;
    }
    echo.metadata_match = bounded;
  }
  return { echo, capped: true };
}

function responseCursorAfter(event: CaptureEvent): string {
  return encodeCursor({ timestamp: event.timestamp, id: event.id });
}

function identityStub(event: CaptureEvent): ProjectedMatch {
  const source = clipJsonString(event.source, 1_024).value;
  const truncations = ['content', 'metadata'];
  if (source !== event.source) truncations.unshift('source');
  return {
    id: event.id,
    source,
    timestamp: event.timestamp,
    content: '',
    ...(event.content.length > 0
      ? { bytes_elided: Buffer.byteLength(event.content, 'utf8') }
      : {}),
    ...(event.metadata !== undefined
      ? { metadata_keys_omitted: Object.keys(event.metadata).length }
      : {}),
    truncations,
  };
}

function sortDesc(events: CaptureEvent[]): CaptureEvent[] {
  // Same order as storage: timestamp DESC, id DESC.
  return [...events].sort((a, b) => {
    if (a.timestamp < b.timestamp) return 1;
    if (a.timestamp > b.timestamp) return -1;
    if (a.id < b.id) return 1;
    if (a.id > b.id) return -1;
    return 0;
  });
}

function eventBytes(event: CaptureEvent): number {
  let bytes =
    Buffer.byteLength(event.id, 'utf8') +
    Buffer.byteLength(event.source, 'utf8') +
    Buffer.byteLength(event.timestamp, 'utf8') +
    Buffer.byteLength(event.content, 'utf8');
  if (event.metadata !== undefined) {
    bytes += Buffer.byteLength(JSON.stringify(event.metadata), 'utf8');
  }
  if (event.embedding !== undefined) {
    bytes += event.embedding.length * Float32Array.BYTES_PER_ELEMENT;
  }
  return bytes;
}

interface BoundedScanResult {
  matches: CaptureEvent[];
  next_cursor: string | null;
  budgetExhausted: boolean;
  rowsScanned: number;
  bytesScanned: number;
  pagesScanned: number;
}

interface ManifestWindow {
  events: CaptureEvent[];
  truncated: boolean;
}

interface StorageQueryPage {
  rows: CaptureEvent[];
  rowLimit: number;
  resume: QueryFilter['before'];
  scanBudgetExhausted: boolean;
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

async function hydrateSearchIdBatch(
  storage: Storage,
  ids: readonly string[],
): Promise<CaptureEvent[]> {
  if (ids.length === 0) return [];
  try {
    return await storage.getByIds(ids);
  } catch (error) {
    if (!isRequestTooLarge(error, 'getByIds') || ids.length <= 1) throw error;
    const middle = Math.floor(ids.length / 2);
    return [
      ...(await hydrateSearchIdBatch(storage, ids.slice(0, middle))),
      ...(await hydrateSearchIdBatch(storage, ids.slice(middle))),
    ];
  }
}

async function hydrateSearchMatches(
  storage: Storage,
  ids: readonly string[],
): Promise<CaptureEvent[]> {
  const rows: CaptureEvent[] = [];
  for (let offset = 0; offset < ids.length; offset += STORAGE_GET_BY_IDS_MAX_IDS) {
    rows.push(
      ...(await hydrateSearchIdBatch(
        storage,
        ids.slice(offset, offset + STORAGE_GET_BY_IDS_MAX_IDS),
      )),
    );
  }
  return rows;
}

/** Retries the same keyset page with a smaller row limit when the byte budget rejects it.
 * The caller advances only after a successful page, so no row is skipped. */
async function queryStoragePage(
  storage: Storage,
  filter: QueryFilter,
  rowLimit = filter.limit ?? SEARCH_SCAN_PAGE_ROWS,
): Promise<StorageQueryPage> {
  try {
    return {
      rows: sortDesc(await storage.query({ ...filter, limit: rowLimit })),
      rowLimit,
      resume: undefined,
      scanBudgetExhausted: false,
    };
  } catch (err) {
    if (isRequestTooLarge(err, 'query') && rowLimit > 1) {
      return queryStoragePage(storage, filter, Math.max(1, Math.floor(rowLimit / 2)));
    }
    if (!(err instanceof StorageScanBudgetExceededError) || err.order !== 'desc') throw err;
    if (err.matched_ids.length > SEARCH_SCAN_PAGE_ROWS) {
      throw new RangeError(
        `storage scan returned ${err.matched_ids.length} matches for a ${SEARCH_SCAN_PAGE_ROWS}-row page`,
      );
    }
    return {
      rows: sortDesc(await hydrateSearchMatches(storage, err.matched_ids)),
      rowLimit,
      resume: err.resume_cursor,
      scanBudgetExhausted: true,
    };
  }
}

async function loadBoundedManifestWindow(storage: Storage): Promise<ManifestWindow> {
  const events: CaptureEvent[] = [];
  let before: QueryFilter['before'];
  let byteSafePageRows = SEARCH_MANIFEST_PAGE_ROWS;
  for (let page = 0; page < SEARCH_MANIFEST_MAX_PAGES; page += 1) {
    const storagePage = await queryStoragePage(
      storage,
      {
        source: GRANOLA_SIGNAL_INDEX_SOURCE,
        ...(before !== undefined ? { before } : {}),
      },
      byteSafePageRows,
    );
    byteSafePageRows = Math.min(byteSafePageRows, storagePage.rowLimit);
    const ordered = storagePage.rows;
    events.push(...ordered);
    if (storagePage.scanBudgetExhausted) {
      return { events, truncated: true };
    }
    if (ordered.length < storagePage.rowLimit) {
      return { events, truncated: false };
    }
    const last = ordered[ordered.length - 1]!;
    before = { timestamp: last.timestamp, id: last.id };
  }
  return { events, truncated: true };
}

async function scanFilteredPages(
  storage: Storage,
  baseFilter: QueryFilter,
  limitApplied: number,
  predicate: (event: CaptureEvent) => boolean,
): Promise<BoundedScanResult> {
  const matches: CaptureEvent[] = [];
  let before = baseFilter.before;
  let lastScanned: CaptureEvent | undefined;
  let rowsScanned = 0;
  let bytesScanned = 0;
  let pagesScanned = 0;
  let reachedEnd = false;
  let byteSafePageRows = SEARCH_SCAN_PAGE_ROWS;

  while (
    pagesScanned < SEARCH_SCAN_MAX_PAGES &&
    rowsScanned < SEARCH_SCAN_MAX_ROWS &&
    bytesScanned < SEARCH_SCAN_MAX_BYTES
  ) {
    const storagePage = await queryStoragePage(
      storage,
      {
        ...baseFilter,
        ...(before !== undefined ? { before } : {}),
      },
      byteSafePageRows,
    );
    byteSafePageRows = Math.min(byteSafePageRows, storagePage.rowLimit);
    const rows = storagePage.rows;
    pagesScanned += 1;
    if (rows.length === 0) {
      if (storagePage.scanBudgetExhausted) {
        return {
          matches,
          next_cursor:
            storagePage.resume === undefined ? null : encodeCursor(storagePage.resume),
          budgetExhausted: true,
          rowsScanned,
          bytesScanned,
          pagesScanned,
        };
      }
      reachedEnd = true;
      break;
    }

    let rowsConsumedFromPage = 0;
    for (const row of rows) {
      const size = eventBytes(row);
      // Always admit one row so a single large atom cannot pin the cursor.
      if (rowsScanned > 0 && bytesScanned + size > SEARCH_SCAN_MAX_BYTES) {
        break;
      }
      rowsScanned += 1;
      bytesScanned += size;
      lastScanned = row;
      rowsConsumedFromPage += 1;
      if (predicate(row)) matches.push(row);
      if (matches.length > limitApplied) {
        const { kept, next_cursor } = emitCursor(matches, limitApplied);
        return {
          matches: kept,
          next_cursor,
          budgetExhausted: false,
          rowsScanned,
          bytesScanned,
          pagesScanned,
        };
      }
      if (rowsScanned >= SEARCH_SCAN_MAX_ROWS || bytesScanned >= SEARCH_SCAN_MAX_BYTES) break;
    }

    // A budget stop mid-page leaves a suffix that must stay reachable from `lastScanned`.
    // This takes precedence over a deeper storage-scan resume cursor.
    const pagePartiallyConsumed = rowsConsumedFromPage < rows.length;

    if (storagePage.scanBudgetExhausted) {
      const overflow = emitCursor(matches, limitApplied);
      let continuationCursor = overflow.next_cursor;
      if (matches.length <= limitApplied) {
        if (pagePartiallyConsumed && lastScanned !== undefined) {
          continuationCursor = encodeCursor({
            timestamp: lastScanned.timestamp,
            id: lastScanned.id,
          });
        } else if (storagePage.resume !== undefined) {
          continuationCursor = encodeCursor(storagePage.resume);
        }
      }
      return {
        matches: overflow.kept,
        next_cursor: continuationCursor,
        budgetExhausted: true,
        rowsScanned,
        bytesScanned,
        pagesScanned,
      };
    }

    if (pagePartiallyConsumed) break;
    if (rows.length < storagePage.rowLimit) {
      reachedEnd = true;
      break;
    }
    if (lastScanned === undefined) break;
    before = { timestamp: lastScanned.timestamp, id: lastScanned.id };
  }

  const budgetExhausted = !reachedEnd && lastScanned !== undefined;
  const nextCursor =
    budgetExhausted && lastScanned !== undefined
      ? encodeCursor({ timestamp: lastScanned.timestamp, id: lastScanned.id })
      : null;
  return {
    matches,
    next_cursor: nextCursor,
    budgetExhausted,
    rowsScanned,
    bytesScanned,
    pagesScanned,
  };
}

function metadataMatchValuesContain(expected: MetadataMatchValue, actual: string): boolean {
  return Array.isArray(expected) ? expected.includes(actual) : expected === actual;
}

function metadataValue(event: CaptureEvent, key: string): string | null {
  if (key === 'source') return event.source;
  const value = event.metadata?.[key];
  if (typeof value === 'string') return value;
  // Legacy team-decision atoms carry only `normalized_subject`. The fallback is limited to
  // them: other atoms with `normalized_subject` must not match a `canonical_subject` filter.
  if (key === 'canonical_subject' && event.metadata?.['decision_atom_type'] === 'team_decision') {
    const fallback = event.metadata['normalized_subject'];
    return typeof fallback === 'string' ? fallback : null;
  }
  return null;
}

function matchesMetadata(
  event: CaptureEvent,
  metadataMatch: Record<string, MetadataMatchValue>,
): boolean {
  for (const [key, expected] of Object.entries(metadataMatch)) {
    const actual = metadataValue(event, key);
    if (actual === null || !metadataMatchValuesContain(expected, actual)) return false;
  }
  return true;
}

function queryMatches(event: CaptureEvent, query: string): boolean {
  const q = query.toLowerCase();
  if (event.content.toLowerCase().includes(q)) return true;
  const canonicalSubject = event.metadata?.['canonical_subject'];
  return typeof canonicalSubject === 'string' && canonicalSubject.toLowerCase().includes(q);
}

function requestedGranolaSignals(
  effectiveSource: string | undefined,
  effectivePrefix: string | undefined,
  metadataMatch: Record<string, MetadataMatchValue> | undefined,
): boolean {
  if (effectiveSource === GRANOLA_SIGNAL_SOURCE) return true;
  if (
    effectivePrefix !== undefined &&
    (GRANOLA_SIGNAL_SOURCE.startsWith(effectivePrefix) ||
      effectivePrefix.startsWith(GRANOLA_SIGNAL_SOURCE))
  ) {
    return true;
  }
  if (metadataMatch === undefined) return false;
  const source = metadataMatch['source'];
  if (source !== undefined && metadataMatchValuesContain(source, GRANOLA_SIGNAL_SOURCE))
    return true;
  return (
    metadataMatch['signal_type'] !== undefined || metadataMatch['canonical_subject'] !== undefined
  );
}

function storageMetadataMatchFrom(
  metadataMatch: Record<string, MetadataMatchValue> | undefined,
): Record<string, string> | undefined {
  if (metadataMatch === undefined) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadataMatch)) {
    if (METADATA_MATCH_KEY_WHITELIST.has(key) && typeof value === 'string') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function searchMemories(
  storage: Storage,
  params: SearchMemoriesParams,
): Promise<SearchResult> {
  const {
    query,
    source_app,
    source_prefix,
    source,
    since,
    until,
    cursor,
    limit,
    repo_path,
    metadata_match,
  } = params;
  const limitApplied = clampLimit(limit);
  assertIsoWithOffset('search_memories', 'since', since);
  assertIsoWithOffset('search_memories', 'until', until);

  let normalisedRepoPath: string | null = null;
  let resolvedRepoPath: ResolvedRepoPath | null = null;
  if (repo_path !== undefined) {
    assertAbsoluteRepoPath('search_memories', repo_path);
    resolvedRepoPath = await resolveRepoPath(repo_path);
    normalisedRepoPath = resolvedRepoPath.normalized_path;
  }

  if ([source, source_prefix, source_app].filter((selector) => selector !== undefined).length > 1) {
    throw new Error('search_memories: pass only one of source, source_prefix, or source_app');
  }
  const effectivePrefix =
    source_prefix ?? (source_app !== undefined ? SOURCE_APP_MAP[source_app] : undefined);

  let storageMetadataMatch = storageMetadataMatchFrom(metadata_match);
  if (metadata_match !== undefined) {
    for (const [key, value] of Object.entries(metadata_match)) {
      if (!TOOL_METADATA_MATCH_KEYS.has(key)) {
        throw new Error(
          `search_memories: metadata_match contains non-whitelisted key '${key}'; allowed: ${Array.from(
            TOOL_METADATA_MATCH_KEYS,
          ).join(', ')}`,
        );
      }
      if (Array.isArray(value) && value.length === 0) {
        throw new Error(`search_memories: metadata_match.${key} array must be non-empty`);
      }
    }
  }
  if (normalisedRepoPath !== null) {
    // An explicit repo_root must agree with repo_path.
    const requestedRepoRoot = metadata_match?.['repo_root'];
    if (
      requestedRepoRoot !== undefined &&
      !metadataMatchValuesContain(requestedRepoRoot, normalisedRepoPath)
    ) {
      throw new Error(
        'search_memories: metadata_match.repo_root conflicts with repo_path; pass one or the other',
      );
    }
  }

  let before: { timestamp: string; id: string } | undefined;
  if (cursor !== undefined) {
    before = decodeCursor(cursor);
  }

  const filter: QueryFilter = withFsExclusion({});
  if (source !== undefined) filter.source = source;
  if (effectivePrefix !== undefined) filter.source_prefix = effectivePrefix;
  if (source_app !== undefined) filter.source_family = source_app;
  // Coord atoms are excluded unless the caller asks for a `coord:` source or source_prefix.
  const coordExplicitlyRequested =
    (source !== undefined && source.startsWith('coord:')) ||
    (effectivePrefix !== undefined && effectivePrefix.startsWith('coord:'));
  if (!coordExplicitlyRequested) {
    const exclude = filter.exclude_metadata_surface ?? [];
    filter.exclude_metadata_surface = [...exclude, 'coord'];
  }
  // Raw fragments are opaque base64; storage skips them before loading payloads.
  filter.exclude_capture_fragments = true;
  if (since !== undefined) filter.since = since;
  if (until !== undefined) filter.until = until;
  if (before !== undefined) filter.before = before;
  if (storageMetadataMatch !== undefined) filter.metadata_match = storageMetadataMatch;
  if (resolvedRepoPath !== null) {
    filter.project_key = resolvedRepoPath.project_key;
    filter.legacy_project_roots = resolvedRepoPath.legacy_project_roots;
  }

  const restrictToCurrentGranolaSignals = requestedGranolaSignals(
    source,
    effectivePrefix,
    metadata_match,
  );

  // Recency-only requests overfetch one row. Requests needing a JS predicate scan bounded
  // keyset pages; a budget stop returns a cursor at the last inspected row.
  const requiresFullWindowFilter =
    query !== undefined || metadata_match !== undefined || restrictToCurrentGranolaSignals;
  let kept: CaptureEvent[];
  let next_cursor: string | null;
  let scanBudgetExhausted = false;
  let manifestWindowTruncated = false;

  if (!requiresFullWindowFilter) {
    const requestedRowLimit = limitApplied + 1;
    filter.limit = requestedRowLimit;
    const storagePage = await queryStoragePage(storage, filter);
    ({ kept, next_cursor } = emitCursor(storagePage.rows, limitApplied));
    if (
      next_cursor === null &&
      storagePage.scanBudgetExhausted &&
      storagePage.resume !== undefined
    ) {
      next_cursor = encodeCursor(storagePage.resume);
    } else if (
      next_cursor === null &&
      !storagePage.scanBudgetExhausted &&
      storagePage.rowLimit < requestedRowLimit &&
      storagePage.rows.length === storagePage.rowLimit
    ) {
      const last = storagePage.rows[storagePage.rows.length - 1];
      if (last !== undefined) next_cursor = responseCursorAfter(last);
    }
    scanBudgetExhausted = storagePage.scanBudgetExhausted;
  } else {
    let currentGranolaSignalIds: Set<string> | null = null;
    if (restrictToCurrentGranolaSignals) {
      const window = await loadBoundedManifestWindow(storage);
      manifestWindowTruncated = window.truncated;
      currentGranolaSignalIds = new Set<string>();
      for (const manifest of resolveCurrentGranolaSignalRuns(window.events).values()) {
        for (const id of manifest.signal_atom_ids) currentGranolaSignalIds.add(id);
      }
    }
    const scan = await scanFilteredPages(storage, filter, limitApplied, (event) => {
      if (query !== undefined && !queryMatches(event, query)) return false;
      if (metadata_match !== undefined && !matchesMetadata(event, metadata_match)) return false;
      if (
        restrictToCurrentGranolaSignals &&
        event.source === GRANOLA_SIGNAL_SOURCE &&
        !currentGranolaSignalIds!.has(event.id)
      ) {
        return false;
      }
      return true;
    });
    kept = scan.matches;
    next_cursor = scan.next_cursor;
    scanBudgetExhausted = scan.budgetExhausted;
  }

  const warnings: string[] = [];
  if (scanBudgetExhausted) {
    warnings.push(
      `[SEARCH_SCAN_BUDGET] scan budget reached: ${SEARCH_SCAN_MAX_ROWS} rows / ${SEARCH_SCAN_MAX_BYTES} bytes / ${SEARCH_SCAN_MAX_PAGES} pages maximum; pass next_cursor to continue`,
    );
  }
  if (manifestWindowTruncated) {
    warnings.push(
      `[SEARCH_MANIFEST_CAP] Granola manifest lookup reached its bounded ${SEARCH_MANIFEST_PAGE_ROWS * SEARCH_MANIFEST_MAX_PAGES}-row window; older-note coverage may be incomplete`,
    );
  }

  const projected = kept.map((event) => projectMatch(event));
  const fullEcho: SearchQueryEcho = {
    query: query ?? null,
    source_app: source_app ?? null,
    source_prefix: source_prefix ?? null,
    source: source ?? null,
    since: since ?? null,
    until: until ?? null,
    cursor: cursor ?? null,
    limit: limitApplied,
    repo_path: normalisedRepoPath,
    metadata_match: metadata_match ?? null,
  };
  const boundedEcho = boundQueryEcho(fullEcho);
  if (boundedEcho.capped) {
    warnings.push(
      `[SEARCH_QUERY_ECHO_CAP] query_echo was clipped to ${SEARCH_QUERY_ECHO_BYTE_CEILING} UTF-8 JSON bytes; filtering still used the full input`,
    );
  }

  const buildResult = (
    matches: ProjectedMatch[],
    cursorOut: string | null,
    extraWarnings: string[] = [],
  ): SearchResult => ({
    matches,
    total_returned: matches.length,
    limit_applied: limitApplied,
    next_cursor: cursorOut,
    query_echo: boundedEcho.echo,
    warnings: [
      ...warnings,
      ...(matches.some((match) => (match.metadata_keys_omitted ?? 0) > 0)
        ? [
            '[SEARCH_METADATA_CAP] one or more matches omitted metadata keys; inspect metadata_keys_omitted; read the captured source when exact metadata is required',
          ]
        : []),
      ...extraWarnings,
    ],
  });

  let returned = [...projected];
  let result = buildResult(returned, next_cursor);
  if (jsonByteLength(result) > RESULT_BYTE_CEILING && kept.length > 0) {
    while (returned.length > 0) {
      const lastRaw = kept[returned.length - 1]!;
      const responseWarning =
        `[SEARCH_RESPONSE_CAP] returned newest ${returned.length} of ${projected.length} candidate matches; ` +
        'next_cursor resumes after the last returned match';
      result = buildResult(returned, responseCursorAfter(lastRaw), [responseWarning]);
      if (jsonByteLength(result) <= RESULT_BYTE_CEILING) break;
      returned = returned.slice(0, -1);
    }
    if (returned.length === 0) {
      const stub = identityStub(kept[0]!);
      result = buildResult([stub], responseCursorAfter(kept[0]!), [
        '[SEARCH_RESPONSE_CAP] newest match required an identity-only stub; call get_atoms with that ID for its content',
      ]);
    }
  }
  return result;
}

export const searchMatchSchema = z.object({
  id: z.string(),
  source: z.string(),
  timestamp: z.string(),
  content: z.string(),
  bytes_elided: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  metadata_bytes_elided: z.number().int().nonnegative().optional(),
  metadata_keys_elided: z.array(z.string()).optional(),
  metadata_keys_omitted: z.number().int().nonnegative().optional(),
  metadata_keys_projected: z.array(z.string()).optional(),
  truncations: z.array(z.string()),
});

const searchMemoriesOutputSchema = {
  matches: z.array(searchMatchSchema),
  total_returned: z.number(),
  limit_applied: z.number(),
  next_cursor: z.string().nullable(),
  query_echo: z.object({
    query: z.string().nullable(),
    source_app: z.enum(SOURCE_APP_VALUES).nullable(),
    source_prefix: z.string().nullable(),
    source: z.string().nullable(),
    since: z.string().nullable(),
    until: z.string().nullable(),
    cursor: z.string().nullable(),
    limit: z.number(),
    repo_path: z.string().nullable(),
    metadata_match: z
      .record(z.string(), z.union([z.string(), z.array(z.string()).nonempty()]))
      .nullable(),
  }),
  warnings: z.array(z.string()),
};

export function registerSearchMemories(server: McpServer, storage: Storage): void {
  server.registerTool(
    'search_memories',
    {
      description: SEARCH_MEMORIES_DESCRIPTION,
      inputSchema: strictInputSchema('search_memories', {
        query: z.string().max(4096).optional(),
        source_app: z.enum(SOURCE_APP_VALUES).optional(),
        source_prefix: z.string().max(4096).optional(),
        source: z
          .string()
          .max(4096)
          .optional()
          .describe(
            'Exact captured-source filter. Pass only one of source, source_prefix, or source_app.',
          ),
        since: isoStringWithOffset.optional(),
        until: isoStringWithOffset.optional(),
        cursor: z.string().max(4096).optional(),
        limit: z.number().int().min(1).max(MAX_LIMIT).optional(),
        repo_path: z
          .string()
          .max(4096)
          .optional()
          .describe(
            'Absolute project root. AND-filters atoms by canonical project identity; conflicting explicit metadata_match.repo_root is rejected.',
          ),
        metadata_match: z
          .record(
            z.string(),
            z.union([
              z.string().max(4096),
              z.array(z.string().max(4096)).nonempty().max(50),
            ]),
          )
          .optional()
          .describe(
            'AND-joined allow-listed metadata filters. A string means equality; an array means membership.',
          ),
      }),
      outputSchema: searchMemoriesOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      let result: SearchResult;
      try {
        result = await searchMemories(storage, input as SearchMemoriesParams);
      } catch (err) {
        if (err instanceof CursorDecodeError) {
          // No structuredContent: the success outputSchema cannot represent the error variant.
          return {
            isError: true,
            content: [{ type: 'text', text: err.message }],
          };
        }
        if (err instanceof Error && err.message.startsWith('search_memories: ')) {
          return {
            isError: true,
            content: [{ type: 'text', text: err.message }],
          };
        }
        throw err;
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}
