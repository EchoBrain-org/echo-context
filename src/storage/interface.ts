export type EventId = string;

export interface CaptureEvent {
  id: EventId;
  source: string;
  timestamp: string;
  content: string;
  metadata?: Record<string, unknown>;
}

/** A position in a query's order: the (timestamp, id) of one row. */
export interface StorageCursor {
  timestamp: string;
  id: string;
}

/** The events of one query that fit its budgets, in order. `next` is where
 * the page stopped; pass it as `cursor` to read on. Null means the range is
 * exhausted. A page can be empty and still have a `next`: the query inspected
 * its bounded number of rows without a match. */
export interface EventPage {
  events: CaptureEvent[];
  next: StorageCursor | null;
}

/** The events of a fetch by id that fit its byte budget. `remaining` is the
 * rest of the request, in order, not yet read. */
export interface EventsById {
  events: CaptureEvent[];
  remaining: EventId[];
}

export interface AppendOptions {
  /** Replay identity owned by the extractor. First write wins: a retry of the
   * same key returns the original event id and never rewrites the payload. */
  dedupeKey?: string;
}

/** Durable capture progress for one extractor-owned resource partition.
 * `resource` is the source path or identifier the extractor consumes. */
export interface CaptureCheckpoint {
  extractor: string;
  resource: string;
  partition: string;
  position?: number;
  cursor?: string;
  ordinal?: number;
  mtime_ms?: number;
  state: Record<string, unknown>;
  updated_at: string;
}

export interface CaptureCheckpointKey {
  extractor: string;
  resource: string;
  /** Defaults to the empty partition. */
  partition?: string;
}

export interface CaptureCheckpointInput extends CaptureCheckpointKey {
  position?: number;
  cursor?: string;
  ordinal?: number;
  mtime_ms?: number;
  /** Defaults to an empty JSON object. */
  state?: Record<string, unknown>;
  updated_at: string;
}

export interface QueryFilter {
  source?: string;
  source_prefix?: string;
  /** Rows of one app: what capture recorded on the row, else what its source
   * path says. Any name is valid; an unknown one matches nothing. */
  source_app?: string;
  /** Rows whose content contains this, whatever the case; on a `derived:` row,
   * the only kind that has one, its `canonical_subject` counts too. Decided
   * before any filter on metadata, so a row without the text costs its
   * content alone. */
  text?: string;
  since?: string;
  until?: string;
  /** Most rows in one page. Omitted uses the storage default; storage
   * enforces a hard ceiling. */
  limit?: number;
  // Default 'desc' (newest first), so a limit keeps the most recent rows.
  order?: 'asc' | 'desc';
  // Exclude rows whose metadata.surface is in this list.
  exclude_metadata_surface?: string[];
  /** Exclude rows carrying `capture_fragment` (base64 chunks of oversized
   * session clusters). */
  exclude_capture_fragments?: boolean;
  // String-equality match on metadata keys, ANDed. Empty `{}` is a no-op.
  // Keys are limited to METADATA_MATCH_KEY_WHITELIST.
  metadata_match?: Record<string, string>;
  /** Canonical project identity. Matches metadata.project_key, then
   * canonical_root, then legacy repo_root. With an exact `git:<root>` source
   * filter a row lacking all three is also eligible; a present but malformed
   * or mismatched identity field fails closed. */
  project_key?: string;
  /** Roots matched against repo_root on rows that have neither project_key nor
   * canonical_root (at most three). Ignored whenever a row has either field,
   * even if that field does not match. */
  legacy_project_roots?: readonly string[];
  /** Exclude rows that are a fork's copy of a turn its parent already stored. */
  exclude_inherited_copies?: boolean;
  /** Return each row's id, source and timestamp only; content is empty and
   * metadata absent. The row itself is not read. */
  headers_only?: boolean;
  /** Only rows strictly past this position in the query's order: older for
   * a descending query, newer for an ascending one. */
  cursor?: StorageCursor;
}

// Metadata keys callers may reach via `QueryFilter.metadata_match`. Enforced
// in storage so callers cannot probe arbitrary JSON paths.
export const METADATA_MATCH_KEY_WHITELIST: ReadonlySet<string> = new Set([
  'workspace_id',
  'composer_id',
  'session_id',
  'repo_root',
]);

export interface Storage {
  append(event: Omit<CaptureEvent, 'id'>, options?: AppendOptions): Promise<EventId>;
  /** One page. It ends at the row limit, at the page's stored-byte budget, or
   * after inspecting a bounded number of rows; it never fails for a budget
   * it can meet by returning less. `readPages` follows `next` to the end. */
  query(filter?: QueryFilter): Promise<EventPage>;
  count(): Promise<number>;
  /** Events in the order of `ids`, repeats included; an id that is not
   * stored is left out. Stops at the byte budget and says what remains.
   * With `headers_only` each event is its id, source and timestamp, with
   * empty content and no metadata: no row is read, and nothing remains. */
  getByIds(ids: readonly EventId[], options?: { headers_only?: boolean }): Promise<EventsById>;

  getCaptureCheckpoint(key: CaptureCheckpointKey): Promise<CaptureCheckpoint | null>;

  /** Insert or replace one checkpoint atomically at its composite primary key. */
  upsertCaptureCheckpoint(checkpoint: CaptureCheckpointInput): Promise<CaptureCheckpoint>;
}
