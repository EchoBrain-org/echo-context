import type { SourceFamily } from './source-match.js';

export type EventId = string;

export interface CaptureEvent {
  id: EventId;
  source: string;
  timestamp: string;
  content: string;
  metadata?: Record<string, unknown>;
  embedding?: number[];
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

/** Opaque-to-callers keyset boundary returned by checkpoint listing. */
export interface CaptureCheckpointListCursor {
  extractor: string;
  resource: string;
  partition: string;
}

export interface CaptureCheckpointListOptions {
  extractor: string;
  /** Required and runtime-capped; see MAX_CAPTURE_CHECKPOINT_PAGE_SIZE. */
  limit: number;
  /** Return keys strictly after this `(extractor, resource, partition)` tuple. */
  after?: CaptureCheckpointListCursor;
}

export interface CaptureCheckpointPage {
  checkpoints: CaptureCheckpoint[];
  next_cursor: CaptureCheckpointListCursor | null;
}

export interface QueryFilter {
  source?: string;
  source_prefix?: string;
  /** Candidate bound for app-scoped prefix retrieval. ANDed with source_prefix,
   * which remains the authoritative filter. */
  source_family?: SourceFamily;
  since?: string;
  until?: string;
  /** Maximum returned rows. Omitted uses the storage default; adapters enforce
   * a hard ceiling. */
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
  // Keyset cursor: rows strictly older than (timestamp, id). Valid only with
  // descending order; with `order: 'asc'` the storage layer throws.
  before?: { timestamp: string; id: string };
  /** Ascending counterpart to `before`, used to resume an explicitly bounded
   * descriptor scan. Passing it with descending order is invalid. */
  after?: { timestamp: string; id: string };
}

// Metadata keys callers may reach via `QueryFilter.metadata_match`. Enforced
// in both storage adapters so callers cannot probe arbitrary JSON paths.
export const METADATA_MATCH_KEY_WHITELIST: ReadonlySet<string> = new Set([
  'workspace_id',
  'composer_id',
  'session_id',
  'repo_root',
]);

export interface Storage {
  append(event: Omit<CaptureEvent, 'id'>, options?: AppendOptions): Promise<EventId>;
  query(filter?: QueryFilter): Promise<CaptureEvent[]>;
  count(): Promise<number>;
  // Fetch by id list, hard-capped. Returns events in the order of `ids`;
  // missing ids are omitted.
  getByIds(ids: readonly EventId[]): Promise<CaptureEvent[]>;

  getCaptureCheckpoint(key: CaptureCheckpointKey): Promise<CaptureCheckpoint | null>;

  /** Insert or replace one checkpoint atomically at its composite primary key. */
  upsertCaptureCheckpoint(checkpoint: CaptureCheckpointInput): Promise<CaptureCheckpoint>;

  /** Keyset-paginated checkpoint scan. `limit` is mandatory and hard-capped. */
  listCaptureCheckpoints(options: CaptureCheckpointListOptions): Promise<CaptureCheckpointPage>;

  /** Iterate coord atoms (`source` starting with `coord:`) in append order.
   * Half-open: yields `sequence_id >= sinceSeq`; omitted means from the start. */
  iterateCoordAtomsByAppendOrder(opts?: {
    sinceSeq?: number;
    limit?: number;
  }): Promise<CoordAtomIterationRecord[]>;

  /** Highest `sequence_id` among coord atoms, or 0 if there are none. */
  getCurrentCoordSequence(): Promise<number>;

  /** Iterate atoms in append order, each with its `sequence_id`.
   * `sourcePrefixes` restricts to sources starting with any given prefix;
   * omitted or empty means all. Half-open: yields `sequence_id >= sinceSeq`;
   * omitted means from the start. `limit` is hard-capped. */
  iterateAtomsByAppendOrder(opts?: {
    sinceSeq?: number;
    sourcePrefixes?: readonly string[];
    limit?: number;
  }): Promise<AtomIterationRecord[]>;

  /** Highest `sequence_id` among atoms matching `sourcePrefixes`, or 0 if none.
   * A consumer that snapshots watermark W starts its next scan at W + 1. */
  getCurrentSequence(opts?: { sourcePrefixes?: readonly string[] }): Promise<number>;
}

/** `sequence_id` is the append-order position (SQLite rowid; insertion
 * counter in MemoryStorage). It is monotonic and survives restart because
 * the events table is append-only, single-writer and never vacuumed. Treat
 * it as opaque beyond ordering and watermark equality. */
export interface AtomIterationRecord extends CaptureEvent {
  readonly sequence_id: number;
}

/** Same shape as `AtomIterationRecord`. */
export type CoordAtomIterationRecord = AtomIterationRecord;
