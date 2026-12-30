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
import { readPages } from '../../storage/pages.js';
import { withFsExclusion } from '../util/fs-exclusion.js';
import { assertIsoWithOffset, isoStringWithOffset } from '../util/iso8601.js';
import {
  assertAbsoluteRepoPath,
  resolveRepoPath,
  type ResolvedRepoPath,
} from '../util/repo-path.js';
import { SOURCE_APP_NAMES, SOURCE_APPS_PROSE } from '../../context-adapters/registry.js';
import { strictInputSchema } from '../util/strict-input.js';
import { jsonByteLength } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { clipJsonString } from '../wire-shape/clip.js';
import { identifyingMetadata } from '../wire-shape/match.js';
import { CursorDecodeError, decodeCursor, encodeCursor } from './_cursor.js';
export { CursorDecodeError, decodeCursor, encodeCursor, type DecodedCursor } from './_cursor.js';

export const SEARCH_MEMORIES_DESCRIPTION =
  "Search the user's captured ECHO memories with case-insensitive literal substring matching; this is NOT a semantic search. Use exact phrases, paths, SHAs, IDs, or error text. Results are newest first.\n\n" +
  'Choose at most one source selector: `source` (one exact captured source), `source_prefix` (all sources beginning with a prefix), or `source_app` (' +
  SOURCE_APPS_PROSE +
  '). `repo_path` and `metadata_match` add AND filters.\n\n' +
  'Each call scans back through the requested range until it has `limit` matches, the result is full, or the range ends. Pass `next_cursor` back unchanged as `cursor` for more; `next_cursor: null` means the range ended, but a manifest-cap warning can still make older Granola coverage incomplete. `limit` defaults to 10. Matches carry content and metadata as stored; a match larger than one result comes back as an ID with `truncations: ["content", "metadata"]` for `get_atoms`.';

export const DEFAULT_LIMIT = 10;
export const SEARCH_QUERY_ECHO_BYTE_CEILING = 4_096;
/** A cursor is a base64 timestamp and row ID; both are far shorter than this. */
const SEARCH_CURSOR_ROOM_BYTES = 512;
export const SEARCH_SCAN_PAGE_ROWS = 128;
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

export interface SearchMatch {
  id: string;
  source: string;
  timestamp: string;
  /** As stored; empty on an identity-only stub, or when `fields` leaves it out. */
  content: string;
  /** By default the row's short scalar fields; whole when `fields` names `metadata`. */
  metadata?: Record<string, unknown>;
  /** The metadata keys left to `get_atoms`: lists, nested records and long text. */
  metadata_omitted?: string[];
  /** Set only on a match larger than one result, returned as an ID alone. */
  bytes_elided?: number;
  metadata_bytes_elided?: number;
  /** `content` and `metadata` name a field a too-large match lost; `fields_omitted`
   *  means `fields` left one out. Empty otherwise. */
  truncations: string[];
}

export interface SearchResult {
  matches: SearchMatch[];
  total_returned: number;
  limit_applied: number;
  next_cursor: string | null;
  query_echo: {
    query: string | null;
    source_app: string | null;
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
  source_app?: string;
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
  /** What each match carries beside its identity. Omitted: content and the metadata
   *  that identifies the row. Named: exactly `content` and/or whole `metadata`. */
  fields?: string[];
}

function clampLimit(input: number | undefined): number {
  if (input === undefined) return DEFAULT_LIMIT;
  return Math.max(1, Math.floor(input));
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

/** A match as search returns it: what the row says, and enough of its metadata to tell
 *  which row it is. Nothing is cut: what is not here is read with `get_atoms`. */
function projectSearchMatch(event: CaptureEvent, fields: Set<string> | undefined): SearchMatch {
  const { id, source, timestamp } = event;
  const match: SearchMatch = {
    id,
    source,
    timestamp,
    content: fields === undefined || fields.has('content') ? event.content : '',
    truncations: [],
  };
  if (event.metadata !== undefined) {
    if (fields === undefined) {
      const identifying = identifyingMetadata(event.metadata);
      match.metadata = identifying.metadata;
      if (identifying.omitted.length > 0) match.metadata_omitted = identifying.omitted;
    } else if (fields.has('metadata')) {
      match.metadata = event.metadata;
    }
  }
  if (fields !== undefined && (!fields.has('content') || (!fields.has('metadata') && event.metadata !== undefined))) {
    match.truncations.push('fields_omitted');
  }
  return match;
}

/** A match that is larger than one result by itself, as its ID alone. */
function identityStub(event: CaptureEvent): SearchMatch {
  return {
    id: event.id,
    source: event.source,
    timestamp: event.timestamp,
    content: '',
    bytes_elided: Buffer.byteLength(event.content, 'utf8'),
    ...(event.metadata !== undefined
      ? { metadata_bytes_elided: jsonByteLength(event.metadata) }
      : {}),
    truncations: ['content', 'metadata'],
  };
}

interface ScanResult {
  matches: SearchMatch[];
  next_cursor: string | null;
}

interface ManifestWindow {
  events: CaptureEvent[];
  truncated: boolean;
}

async function loadBoundedManifestWindow(
  storage: Storage,
  signal: AbortSignal | undefined,
): Promise<ManifestWindow> {
  const events: CaptureEvent[] = [];
  const pages = readPages(
    storage,
    { source: GRANOLA_SIGNAL_INDEX_SOURCE, limit: SEARCH_MANIFEST_PAGE_ROWS },
    signal,
  );
  // Bounded in pages, not rows: a page is bounded in bytes, a row count is not.
  let pagesRead = 0;
  for await (const page of pages) {
    events.push(...page.events);
    pagesRead += 1;
    if (pagesRead === SEARCH_MANIFEST_MAX_PAGES) {
      return { events, truncated: page.next !== null };
    }
  }
  return { events, truncated: false };
}

/** Reads newest first until the result holds `limit` matches, has no room for the next
 * one, or the range ends. A match is kept as it will be returned, never as its row, so
 * what a scan holds is one result however large the rows are. One further match proves
 * there is more; the cursor then resumes after the last match kept. */
async function scanPages(
  storage: Storage,
  filter: QueryFilter,
  limit: number,
  room: number,
  predicate: (event: CaptureEvent) => boolean,
  project: (event: CaptureEvent) => SearchMatch,
  signal: AbortSignal | undefined,
): Promise<ScanResult> {
  const matches: SearchMatch[] = [];
  let last: CaptureEvent | undefined;
  const more = (): ScanResult => ({
    matches,
    next_cursor: encodeCursor({ timestamp: last!.timestamp, id: last!.id }),
  });
  for await (const page of readPages(storage, filter, signal)) {
    for (const row of page.events) {
      if (!predicate(row)) continue;
      if (matches.length === limit) return more();
      let match = project(row);
      // One byte more for the comma between two matches.
      let bytes = jsonByteLength(match) + 1;
      if (bytes > room) {
        if (matches.length > 0) return more();
        match = identityStub(row);
        bytes = jsonByteLength(match) + 1;
      }
      matches.push(match);
      room -= bytes;
      last = row;
    }
  }
  return { matches, next_cursor: null };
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
  signal?: AbortSignal,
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
    fields,
  } = params;
  const limitApplied = clampLimit(limit);
  if (fields !== undefined) {
    for (const field of fields) {
      if (field !== 'content' && field !== 'metadata') {
        throw new Error('search_memories: fields entries must be "content" or "metadata"');
      }
    }
  }
  const fieldsSet = fields !== undefined && fields.length > 0 ? new Set(fields) : undefined;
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
  const effectivePrefix = source_prefix;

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

  const position = cursor !== undefined ? decodeCursor(cursor) : undefined;

  const filter: QueryFilter = withFsExclusion({});
  if (source !== undefined) filter.source = source;
  if (effectivePrefix !== undefined) filter.source_prefix = effectivePrefix;
  if (source_app !== undefined) filter.source_app = source_app;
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
  if (position !== undefined) filter.cursor = position;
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

  let currentGranolaSignalIds: Set<string> | null = null;
  let manifestWindowTruncated = false;
  if (restrictToCurrentGranolaSignals) {
    const window = await loadBoundedManifestWindow(storage, signal);
    manifestWindowTruncated = window.truncated;
    currentGranolaSignalIds = new Set<string>();
    for (const manifest of resolveCurrentGranolaSignalRuns(window.events).values()) {
      for (const id of manifest.signal_atom_ids) currentGranolaSignalIds.add(id);
    }
  }
  // A recency-only request needs no predicate, so its page is sized to the limit plus one.
  const filtersAfterStorage =
    query !== undefined || metadata_match !== undefined || restrictToCurrentGranolaSignals;
  filter.limit = filtersAfterStorage
    ? SEARCH_SCAN_PAGE_ROWS
    : Math.min(limitApplied + 1, SEARCH_SCAN_PAGE_ROWS);
  const warnings: string[] = [];
  if (manifestWindowTruncated) {
    warnings.push(
      `[SEARCH_MANIFEST_CAP] Granola manifest lookup reached its bounded ${SEARCH_MANIFEST_PAGE_ROWS * SEARCH_MANIFEST_MAX_PAGES}-row window; older-note coverage may be incomplete`,
    );
  }
  const boundedEcho = boundQueryEcho({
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
  });
  if (boundedEcho.capped) {
    warnings.push(
      `[SEARCH_QUERY_ECHO_CAP] query_echo was clipped to ${SEARCH_QUERY_ECHO_BYTE_CEILING} UTF-8 JSON bytes; filtering still used the full input`,
    );
  }
  const buildResult = (matches: SearchMatch[], nextCursor: string | null): SearchResult => ({
    matches,
    total_returned: matches.length,
    limit_applied: limitApplied,
    next_cursor: nextCursor,
    query_echo: boundedEcho.echo,
    warnings,
  });

  const scanned = await scanPages(
    storage,
    filter,
    limitApplied,
    // What the matches may use: the result less its envelope and the longest cursor.
    RESULT_BYTE_CEILING - jsonByteLength(buildResult([], null)) - SEARCH_CURSOR_ROOM_BYTES,
    (event) => {
      if (query !== undefined && !queryMatches(event, query)) return false;
      if (metadata_match !== undefined && !matchesMetadata(event, metadata_match)) return false;
      if (
        currentGranolaSignalIds !== null &&
        event.source === GRANOLA_SIGNAL_SOURCE &&
        !currentGranolaSignalIds.has(event.id)
      ) {
        return false;
      }
      return true;
    },
    (event) => projectSearchMatch(event, fieldsSet),
    signal,
  );
  return buildResult(scanned.matches, scanned.next_cursor);
}

export const searchMatchSchema = z.object({
  id: z.string(),
  source: z.string(),
  timestamp: z.string(),
  content: z.string(),
  bytes_elided: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  metadata_omitted: z.array(z.string()).optional(),
  metadata_bytes_elided: z.number().int().nonnegative().optional(),
  truncations: z.array(z.string()),
});

const searchMemoriesOutputSchema = {
  matches: z.array(searchMatchSchema),
  total_returned: z.number(),
  limit_applied: z.number(),
  next_cursor: z.string().nullable(),
  query_echo: z.object({
    query: z.string().nullable(),
    source_app: z.enum(SOURCE_APP_NAMES).nullable(),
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
        source_app: z.enum(SOURCE_APP_NAMES).optional(),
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
        limit: z.number().int().min(1).optional(),
        fields: z
          .array(z.enum(['content', 'metadata']))
          .max(2)
          .optional()
          .describe(
            'Omit for content plus identifying metadata. Name `metadata` for whole metadata, as `get_atoms` returns it.',
          ),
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
    async (input, extra) => {
      let result: SearchResult;
      try {
        result = await searchMemories(storage, input as SearchMemoriesParams, extra.signal);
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
