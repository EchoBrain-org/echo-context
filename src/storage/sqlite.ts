import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  METADATA_MATCH_KEY_WHITELIST,
  type AppendOptions,
  type CaptureCheckpoint,
  type CaptureCheckpointInput,
  type CaptureCheckpointKey,
  type CaptureEvent,
  type EventId,
  type EventPage,
  type EventsById,
  type QueryFilter,
  type Storage,
  type StorageCursor,
} from "./interface.js";
import {
  CAPTURE_CHECKPOINT_CURSOR_BYTES,
  CAPTURE_CHECKPOINT_FIELD_BUDGETS,
  CAPTURE_CHECKPOINT_STATE_BYTES,
  CAPTURE_CHECKPOINT_UPDATED_AT_BYTES,
  CaptureCheckpointFieldExceededError,
  normalizeCaptureCheckpointInput,
  normalizeCaptureCheckpointKey,
} from "./checkpoint.js";
import { eventIdForDedupeKey } from "./dedupe.js";
import {
  assertStorageDescriptorField,
  cappedStorageRowLimit,
  eventStoredBytes,
  STORAGE_DESCRIPTOR_FIELD_BUDGETS,
  STORAGE_DESCRIPTOR_ID_BYTES,
  STORAGE_DESCRIPTOR_SOURCE_BYTES,
  STORAGE_DESCRIPTOR_TIMESTAMP_BYTES,
  STORAGE_GET_BY_IDS_MAX_IDS,
  STORAGE_MAX_SCANNED_ROWS,
  STORAGE_PAYLOAD_PAGE_BYTES,
  STORAGE_QUERY_STORED_BYTES,
  StorageBudgetExceededError,
  StorageDescriptorFieldExceededError,
  type SqliteStorageOptions,
  type StoragePayloadOperation,
  type StorageSelectPageObservation,
} from "./budgets.js";
import { loadMigrations, migrate } from "./migrate.js";
import {
  isLegacyGitSourceForProject,
  normalizeLegacyProjectRoots,
  preserveUndefinedProjectIdentityForJson,
} from "./project-filter.js";
import {
  pathEqualsOrDescendsFrom,
  WORKSPACE_PROJECT_KEY_PREFIX,
} from "../project-identity.js";
import { normalizePathLikeSource, sourceHasPrefix } from "./source-match.js";
import { canonicalizeTimestamp } from "../util/timestamp.js";

const MIGRATIONS_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "migrations",
);

/** The schema version this build migrates a database to. */
export function latestSchemaVersion(): number {
  return loadMigrations(MIGRATIONS_DIR).at(-1)?.version ?? 0;
}


function restrictAuthorityFile(path: string): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, 0o600);
  } catch (error) {
    // WAL/SHM files can disappear between a transaction closing and chmod.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

interface EventRow {
  id: string;
  source: string;
  timestamp: string;
  content: string;
  metadata: string | null;
}

/** What a read learns of a row before deciding to load it. */
interface RawEventDescriptor {
  event_rowid: number;
  id: string | null;
  id_bytes: number;
  source: string | null;
  source_bytes: number;
  timestamp: string | null;
  timestamp_bytes: number;
  stored_bytes: number;
  post_filter_matches?: number;
}

interface EventDescriptor extends RawEventDescriptor {
  id: string;
  source: string;
  timestamp: string;
}

interface RawCaptureCheckpointRow {
  position: number | null;
  cursor: string | null;
  cursor_bytes: number | null;
  ordinal: number | null;
  mtime_ms: number | null;
  state: string | null;
  state_bytes: number;
  updated_at: string | null;
  updated_at_bytes: number;
}

interface CaptureCheckpointRow extends RawCaptureCheckpointRow {
  state: string;
  updated_at: string;
}

function assertDescriptorFieldsFit<T extends RawEventDescriptor>(
  descriptor: T,
  operation: StoragePayloadOperation,
): asserts descriptor is T & EventDescriptor {
  const fields = [
    ["id", descriptor.id, descriptor.id_bytes],
    ["source", descriptor.source, descriptor.source_bytes],
    ["timestamp", descriptor.timestamp, descriptor.timestamp_bytes],
  ] as const;
  for (const [field, value, fieldBytes] of fields) {
    const budgetBytes = STORAGE_DESCRIPTOR_FIELD_BUDGETS[field];
    if (value === null || fieldBytes > budgetBytes) {
      throw new StorageDescriptorFieldExceededError({
        operation,
        field,
        field_bytes: fieldBytes,
        budget_bytes: budgetBytes,
      });
    }
  }
}

function rowToEvent(row: EventRow): CaptureEvent {
  const event: CaptureEvent = {
    id: row.id,
    source: row.source,
    timestamp: row.timestamp,
    content: row.content,
  };
  if (row.metadata !== null) {
    event.metadata = JSON.parse(row.metadata) as Record<string, unknown>;
  }
  return event;
}

function assertCaptureCheckpointRowFits(
  row: RawCaptureCheckpointRow,
): asserts row is CaptureCheckpointRow {
  const requiredFields = [
    ["state", row.state, row.state_bytes],
    ["updated_at", row.updated_at, row.updated_at_bytes],
  ] as const;
  for (const [field, value, fieldBytes] of requiredFields) {
    const budgetBytes = CAPTURE_CHECKPOINT_FIELD_BUDGETS[field];
    if (value === null || fieldBytes > budgetBytes) {
      throw new CaptureCheckpointFieldExceededError({
        field,
        field_bytes: fieldBytes,
        budget_bytes: budgetBytes,
      });
    }
  }
  if (
    row.cursor_bytes !== null &&
    (row.cursor === null || row.cursor_bytes > CAPTURE_CHECKPOINT_CURSOR_BYTES)
  ) {
    throw new CaptureCheckpointFieldExceededError({
      field: "cursor",
      field_bytes: row.cursor_bytes,
      budget_bytes: CAPTURE_CHECKPOINT_CURSOR_BYTES,
    });
  }
}

function rowToCaptureCheckpoint(
  key: Required<CaptureCheckpointKey>,
  row: RawCaptureCheckpointRow,
): CaptureCheckpoint {
  assertCaptureCheckpointRowFits(row);
  const checkpoint: CaptureCheckpoint = {
    ...key,
    state: JSON.parse(row.state) as Record<string, unknown>,
    updated_at: row.updated_at,
  };
  if (row.position !== null) checkpoint.position = row.position;
  if (row.cursor !== null) checkpoint.cursor = row.cursor;
  if (row.ordinal !== null) checkpoint.ordinal = row.ordinal;
  if (row.mtime_ms !== null) checkpoint.mtime_ms = row.mtime_ms;
  return checkpoint;
}

/** Oversized or non-text values stay inside SQLite; only a NULL sentinel and
 * the byte count enter JS. */
const CAPTURE_CHECKPOINT_COLUMNS = `
  position,
  CASE
    WHEN cursor IS NULL THEN NULL
    WHEN typeof(cursor) = 'text'
      AND length(CAST(cursor AS BLOB)) <= ${CAPTURE_CHECKPOINT_CURSOR_BYTES}
    THEN cursor ELSE NULL
  END AS cursor,
  CASE WHEN cursor IS NULL THEN NULL ELSE length(CAST(cursor AS BLOB)) END AS cursor_bytes,
  ordinal,
  mtime_ms,
  CASE
    WHEN typeof(state) = 'text'
      AND length(CAST(state AS BLOB)) <= ${CAPTURE_CHECKPOINT_STATE_BYTES}
    THEN state ELSE NULL
  END AS state,
  length(CAST(state AS BLOB)) AS state_bytes,
  CASE
    WHEN typeof(updated_at) = 'text'
      AND length(CAST(updated_at AS BLOB)) <= ${CAPTURE_CHECKPOINT_UPDATED_AT_BYTES}
    THEN updated_at ELSE NULL
  END AS updated_at,
  length(CAST(updated_at AS BLOB)) AS updated_at_bytes`;

const EVENT_PAYLOAD_COLUMNS = "id, source, timestamp, content, metadata";

/** `octet_length` reads a value's size from the row header, so sizing a row
 * does not read it. An embedding stored by an older version is never read
 * and so is not counted. */
const EVENT_DESCRIPTOR_COLUMNS_SQL = `
  rowid AS event_rowid,
  CASE WHEN octet_length(id) <= ${STORAGE_DESCRIPTOR_ID_BYTES} THEN id ELSE NULL END AS id,
  octet_length(id) AS id_bytes,
  CASE WHEN octet_length(source) <= ${STORAGE_DESCRIPTOR_SOURCE_BYTES} THEN source ELSE NULL END AS source,
  octet_length(source) AS source_bytes,
  CASE WHEN octet_length(timestamp) <= ${STORAGE_DESCRIPTOR_TIMESTAMP_BYTES} THEN timestamp ELSE NULL END AS timestamp,
  octet_length(timestamp) AS timestamp_bytes,
  (
    octet_length(id) +
    octet_length(source) +
    octet_length(timestamp) +
    octet_length(content) +
    COALESCE(octet_length(metadata), 0)
  ) AS stored_bytes`;

/** One query as SQL. The clauses an index can serve are in WHERE; the rest
 * are a column, so a row that fails them still counts as inspected and the
 * statement can be stepped a row at a time in index order. */
export interface EventScan {
  sql: string;
  params: Record<string, unknown>;
  rowLimit: number;
  headersOnly: boolean;
  /** Whether each row's content is read to decide if it matches. */
  readsContent: boolean;
  /** Decided in JS on the row's source, after SQL. */
  sourcePrefix: string | undefined;
}

export function buildEventScan(filter: QueryFilter = {}): EventScan {
  if (filter.source !== undefined && filter.source_prefix !== undefined) {
    throw new Error(
      "QueryFilter.source and source_prefix are mutually exclusive",
    );
  }
  if (filter.source !== undefined) {
    assertStorageDescriptorField("query", "source", filter.source);
  }
  if (filter.source_prefix !== undefined) {
    assertStorageDescriptorField("query", "source", filter.source_prefix);
  }
  if (filter.source_app !== undefined) {
    assertStorageDescriptorField("query", "source", filter.source_app);
  }
  if (filter.since !== undefined) {
    assertStorageDescriptorField("query", "timestamp", filter.since);
  }
  if (filter.until !== undefined) {
    assertStorageDescriptorField("query", "timestamp", filter.until);
  }
  if (
    filter.project_key === undefined &&
    filter.legacy_project_roots !== undefined
  ) {
    throw new RangeError("QueryFilter.legacy_project_roots requires project_key");
  }
  let legacyProjectRoots: string[] = [];
  let allowIdentityLessLegacyGitSource = false;
  if (filter.project_key !== undefined) {
    assertStorageDescriptorField("query", "source", filter.project_key);
    legacyProjectRoots = normalizeLegacyProjectRoots(
      filter.project_key,
      filter.legacy_project_roots,
    );
    for (const root of legacyProjectRoots) {
      assertStorageDescriptorField("query", "source", root);
    }
    allowIdentityLessLegacyGitSource =
      filter.source !== undefined &&
      isLegacyGitSourceForProject(filter.source, legacyProjectRoots);
  }
  if (filter.cursor !== undefined) {
    assertStorageDescriptorField("query", "timestamp", filter.cursor.timestamp);
    assertStorageDescriptorField("query", "id", filter.cursor.id);
  }
  const rowLimit = cappedStorageRowLimit(filter.limit);
  const descending = filter.order !== "asc";
  const clauses: string[] = [];
  const postFilters: string[] = [];
  const params: Record<string, unknown> = {};
  // Naming the index holds the statement to stepping rows in order. Left to
  // choose, SQLite reads and sorts the whole table for a query with no LIMIT.
  let index = "idx_events_timestamp_id";
  if (filter.source_app !== undefined) {
    index = "idx_events_source_app_timestamp_id";
    clauses.push("source_app = @source_app");
    params["source_app"] = filter.source_app;
  }
  if (filter.source !== undefined) {
    const normalizedSource = normalizePathLikeSource(filter.source);
    if (normalizedSource === null) {
      index = "idx_events_source_timestamp_id";
      clauses.push("source = @source");
      params["source"] = filter.source;
    } else {
      index = "idx_events_source_key_timestamp_id";
      clauses.push("source_key = @source_key");
      params["source_key"] = normalizedSource;
    }
  }
  const since =
    filter.since === undefined ? undefined : canonicalizeTimestamp(filter.since);
  const until =
    filter.until === undefined ? undefined : canonicalizeTimestamp(filter.until);
  // SQLite seeks on one bound a side of the index. A query starts from `until`
  // going down and from `since` going up; given that bound and a cursor
  // further in, it would seek to the bound and step over every row between
  // the two, uncounted. So only the tighter of the two is sent.
  const cursor = filter.cursor;
  const cursorIsTighter =
    cursor !== undefined &&
    (descending
      ? until === undefined || cursor.timestamp < until
      : since === undefined || cursor.timestamp >= since);
  if (since !== undefined && (descending || !cursorIsTighter)) {
    clauses.push("timestamp >= @since");
    params["since"] = since;
  }
  if (until !== undefined && (!descending || !cursorIsTighter)) {
    clauses.push("timestamp < @until");
    params["until"] = until;
  }
  if (cursor !== undefined && cursorIsTighter) {
    clauses.push(
      `(timestamp, id) ${descending ? "<" : ">"} (@cursor_timestamp, @cursor_id)`,
    );
    params["cursor_timestamp"] = cursor.timestamp;
    params["cursor_id"] = cursor.id;
  }
  if (filter.metadata_match !== undefined) {
    // Keys are checked against the whitelist before being written into the SQL
    // text; values are always bound.
    for (const key of Object.keys(filter.metadata_match)) {
      if (!METADATA_MATCH_KEY_WHITELIST.has(key)) {
        throw new Error(
          `QueryFilter.metadata_match key "${key}" is not on the whitelist (${[
            ...METADATA_MATCH_KEY_WHITELIST,
          ].join(", ")})`,
        );
      }
    }
    // Sorted so the same key set always yields the same SQL text and statement
    // cache entry.
    const matchKeys = Object.keys(filter.metadata_match).sort();
    matchKeys.forEach((key, i) => {
      const placeholder = `__metadata_match_${i}`;
      postFilters.push(
        `json_extract(e.metadata, '$.${key}') = @${placeholder}`,
      );
      params[placeholder] = filter.metadata_match![key];
    });
  }
  if (filter.project_key !== undefined) {
    const legacyRepoRootPredicates = legacyProjectRoots.map((root, index) => {
      const rootParam = `__legacy_project_root_${index}`;
      params[rootParam] = root;
      return `echo_path_equals_or_descends_from(
                json_extract(e.metadata, '$.repo_root'),
                @${rootParam}
              ) = 1`;
    });
    const legacyRepoRootMatch =
      legacyRepoRootPredicates.length === 0
        ? "0"
        : `(${legacyRepoRootPredicates.join(" OR ")})`;
    // `rowIsInScope` in project-identity.ts, in SQL.
    postFilters.push(
      `(CASE
         WHEN json_type(e.metadata, '$.project_key') IS NOT NULL
           THEN CASE
             WHEN typeof(json_extract(e.metadata, '$.project_key')) = 'text'
               AND json_extract(e.metadata, '$.project_key') = @__project_key
             THEN 1 ELSE 0 END
         WHEN json_type(e.metadata, '$.canonical_root') IS NOT NULL
           THEN CASE
             WHEN typeof(json_extract(e.metadata, '$.canonical_root')) = 'text'
               AND ('${WORKSPACE_PROJECT_KEY_PREFIX}' || json_extract(e.metadata, '$.canonical_root')) = @__project_key
             THEN 1 ELSE 0 END
         WHEN json_type(e.metadata, '$.repo_root') IS NOT NULL
           THEN CASE
             WHEN typeof(json_extract(e.metadata, '$.repo_root')) = 'text'
               AND length(CAST(json_extract(e.metadata, '$.repo_root') AS BLOB)) <= ${STORAGE_DESCRIPTOR_SOURCE_BYTES}
               AND ${legacyRepoRootMatch}
             THEN 1 ELSE 0 END
         ELSE ${allowIdentityLessLegacyGitSource ? "1" : "0"}
       END) = 1`,
    );
    params["__project_key"] = filter.project_key;
  }
  if (
    filter.exclude_metadata_surface !== undefined &&
    filter.exclude_metadata_surface.length > 0
  ) {
    const placeholders: string[] = [];
    filter.exclude_metadata_surface.forEach((surface, i) => {
      const key = `__exclude_surface_${i}`;
      placeholders.push(`@${key}`);
      params[key] = surface;
    });
    postFilters.push(
      `COALESCE(json_extract(e.metadata, '$.surface'), '') NOT IN (${placeholders.join(", ")})`,
    );
  }
  if (filter.exclude_capture_fragments === true) {
    postFilters.push(
      "json_extract(e.metadata, '$.capture_fragment') IS NULL",
    );
  }
  if (filter.exclude_inherited_copies === true) {
    postFilters.push(
      "COALESCE(json_extract(e.metadata, '$.observation_kind'), '') != 'inherited'",
    );
  }
  // A filter on metadata reads all of it. Metadata over the event budget is
  // not read: the row passes as a match and is then refused by its size.
  const postFilterSql =
    postFilters.length === 0
      ? "1"
      : `CASE WHEN COALESCE(octet_length(e.metadata), 0) > ${STORAGE_PAYLOAD_PAGE_BYTES}
              THEN 1 ELSE (${postFilters.join(" AND ")}) END`;
  // Content over the event budget is not read either.
  let matchSql = postFilterSql;
  if (filter.text !== undefined) {
    params["__text"] = filter.text.toLowerCase();
    matchSql = `CASE
      WHEN octet_length(e.content) <= ${STORAGE_PAYLOAD_PAGE_BYTES}
        AND NOT echo_contains(e.content, @__text)
        AND NOT (
          e.source LIKE 'derived:%'
          AND COALESCE(octet_length(e.metadata), 0) <= ${STORAGE_PAYLOAD_PAGE_BYTES}
          AND echo_contains(json_extract(e.metadata, '$.canonical_subject'), @__text)
        )
      THEN 0 ELSE ${postFilterSql} END`;
  }
  const direction = descending ? "DESC" : "ASC";
  return {
    sql: `SELECT ${EVENT_DESCRIPTOR_COLUMNS_SQL},
                 ${matchSql} AS post_filter_matches
          FROM events e INDEXED BY ${index}
          ${clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : ""}
          ORDER BY e.timestamp ${direction}, e.id ${direction}`,
    params,
    rowLimit,
    headersOnly: filter.headers_only === true,
    readsContent: filter.text !== undefined,
    sourcePrefix:
      filter.source_prefix !== undefined && filter.source_prefix.length > 0
        ? filter.source_prefix
        : undefined,
  };
}

/** A stored row over the event budget is refused by its size, which was read
 * without the row. */
function refuseOverBudget(
  descriptor: RawEventDescriptor,
  operation: StoragePayloadOperation,
): void {
  if (descriptor.stored_bytes > STORAGE_PAYLOAD_PAGE_BYTES) {
    throw new StorageBudgetExceededError({
      code: "event_too_large",
      operation,
      stored_bytes: descriptor.stored_bytes,
      budget_bytes: STORAGE_PAYLOAD_PAGE_BYTES,
    });
  }
}

/** Whether a query stops reading: its page has its rows, or it has inspected
 * as many rows as one call may. */
function scanEnds(held: number, rowLimit: number, inspected: number): boolean {
  return held === rowLimit || inspected === STORAGE_MAX_SCANNED_ROWS;
}

/** Whether a read that holds `held` events of `heldBytes` stored bytes takes
 * one more of `rowBytes`. The first is always taken, so a read that stops
 * here has moved past where it started. */
function pageTakes(held: number, heldBytes: number, rowBytes: number): boolean {
  return held === 0 || heldBytes + rowBytes <= STORAGE_QUERY_STORED_BYTES;
}

export class SqliteStorage implements Storage {
  private readonly db: Database.Database;
  private readonly insertStmt: Database.Statement;
  private readonly dedupeInsertStmt: Database.Statement;
  private readonly eventIdExistsStmt: Database.Statement;
  private readonly countStmt: Database.Statement;
  private readonly getCaptureCheckpointStmt: Database.Statement;
  private readonly upsertCaptureCheckpointStmt: Database.Statement;
  private readonly descriptorByIdStmt: Database.Statement;
  private readonly payloadStmt: Database.Statement;
  private readonly scanStmtCache = new Map<string, Database.Statement>();
  private readonly onSelectPage:
    ((observation: StorageSelectPageObservation) => void) | undefined;

  constructor(dbPath: string, options: SqliteStorageOptions = {}) {
    const createsAuthority = dbPath !== ":memory:" && !existsSync(dbPath);
    if (dbPath !== ":memory:") {
      // `mode` applies only to directories created by this call; never rewrite
      // permissions on an existing caller-owned parent directory.
      mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    }
    this.db = new Database(dbPath);
    // Tighten permissions only on a database this constructor created; an
    // existing database may be caller-owned.
    if (createsAuthority) restrictAuthorityFile(dbPath);
    try {
      // Run the schema-version guard before changing persistent journal mode;
      // unknown future schemas fail closed without being rewritten.
      migrate(this.db, MIGRATIONS_DIR);
    } catch (error) {
      this.db.close();
      throw error;
    }
    this.db.pragma("journal_mode = WAL");
    // NORMAL is safe under WAL and avoids an fsync per append.
    this.db.pragma("synchronous = NORMAL");
    this.db.pragma("foreign_keys = ON");
    // The project rule's own path test, so the SQL filter and `rowIsInScope`
    // cannot disagree about what is inside a root.
    this.db.function(
      "echo_path_equals_or_descends_from",
      { deterministic: true },
      (candidate: unknown, root: unknown): number =>
        typeof candidate === "string" &&
        typeof root === "string" &&
        pathEqualsOrDescendsFrom(candidate, root)
          ? 1
          : 0,
    );
    // SQLite's own `lower` knows ASCII only.
    this.db.function(
      "echo_contains",
      { deterministic: true },
      (value: unknown, lowerCaseText: unknown): number =>
        typeof value === "string" &&
        value.toLowerCase().includes(lowerCaseText as string)
          ? 1
          : 0,
    );
    if (createsAuthority) {
      restrictAuthorityFile(`${dbPath}-wal`);
      restrictAuthorityFile(`${dbPath}-shm`);
    }
    this.onSelectPage = options.onSelectPage;

    this.insertStmt = this.db.prepare(
      `INSERT INTO events (id, source, source_key, timestamp, content, metadata)
       VALUES (@id, @source, @source_key, @timestamp, @content, @metadata)`,
    );
    this.dedupeInsertStmt = this.db.prepare(
      `INSERT INTO events (id, source, source_key, timestamp, content, metadata)
       VALUES (@id, @source, @source_key, @timestamp, @content, @metadata)
       ON CONFLICT(id) DO NOTHING`,
    );
    this.eventIdExistsStmt = this.db.prepare(
      "SELECT 1 FROM events WHERE id = ?",
    );
    this.countStmt = this.db.prepare(`SELECT COUNT(*) AS n FROM events`);
    this.descriptorByIdStmt = this.db.prepare(
      `SELECT ${EVENT_DESCRIPTOR_COLUMNS_SQL} FROM events WHERE id = ?`,
    );
    this.payloadStmt = this.db.prepare(
      `SELECT ${EVENT_PAYLOAD_COLUMNS} FROM events WHERE rowid = ?`,
    );
    this.getCaptureCheckpointStmt = this.db.prepare(
      `SELECT ${CAPTURE_CHECKPOINT_COLUMNS}
       FROM capture_checkpoints
       WHERE extractor = @extractor AND resource = @resource AND partition = @partition`,
    );
    this.upsertCaptureCheckpointStmt = this.db.prepare(
      `INSERT INTO capture_checkpoints (
         extractor, resource, partition, position, cursor, ordinal, mtime_ms, state, updated_at
       ) VALUES (
         @extractor, @resource, @partition, @position, @cursor, @ordinal, @mtime_ms, @state, @updated_at
       )
       ON CONFLICT (extractor, resource, partition) DO UPDATE SET
         position = excluded.position,
         cursor = excluded.cursor,
         ordinal = excluded.ordinal,
         mtime_ms = excluded.mtime_ms,
         state = excluded.state,
         updated_at = excluded.updated_at`,
    );
  }

  async append(
    event: Omit<CaptureEvent, "id">,
    options?: AppendOptions,
  ): Promise<EventId> {
    const dedupe = options?.dedupeKey !== undefined;
    const id: EventId = dedupe
      ? eventIdForDedupeKey(options.dedupeKey!)
      : randomUUID();
    assertStorageDescriptorField("append", "source", event.source);
    assertStorageDescriptorField("append", "timestamp", event.timestamp);
    if (dedupe && this.eventIdExistsStmt.get(id) !== undefined) return id;
    const serializedMetadata =
      event.metadata !== undefined
        ? JSON.stringify(
            preserveUndefinedProjectIdentityForJson(event.metadata),
          )
        : null;
    if (serializedMetadata === undefined) {
      throw new TypeError("append metadata must serialize to a JSON value");
    }
    const metadata = serializedMetadata;
    const timestamp = canonicalizeTimestamp(event.timestamp);
    const storedBytes = eventStoredBytes({
      id,
      source: event.source,
      timestamp,
      content: event.content,
      metadataJson: metadata,
    });
    if (storedBytes > STORAGE_PAYLOAD_PAGE_BYTES) {
      throw new StorageBudgetExceededError({
        code: "event_too_large",
        operation: "append",
        stored_bytes: storedBytes,
        budget_bytes: STORAGE_PAYLOAD_PAGE_BYTES,
      });
    }
    const row: EventRow & { source_key: string | null } = {
      id,
      source: event.source,
      source_key: normalizePathLikeSource(event.source),
      timestamp,
      content: event.content,
      metadata,
    };
    (dedupe ? this.dedupeInsertStmt : this.insertStmt).run(row);
    // First write wins: never rewrite the durable atom on replay.
    return id;
  }

  private observeRead(
    operation: StoragePayloadOperation,
    inspected: { rows: number; stored_bytes: number },
    loaded: { rows: number; stored_bytes: number },
  ): void {
    if (this.onSelectPage === undefined) return;
    this.onSelectPage({ operation, phase: "descriptor", ...inspected });
    if (loaded.rows > 0) {
      this.onSelectPage({ operation, phase: "payload", ...loaded });
    }
  }

  /** Loads one row, or refuses it. */
  private loadEvent(
    descriptor: RawEventDescriptor,
    operation: StoragePayloadOperation,
  ): CaptureEvent {
    refuseOverBudget(descriptor, operation);
    return rowToEvent(this.payloadStmt.get(descriptor.event_rowid) as EventRow);
  }

  async query(filter?: QueryFilter): Promise<EventPage> {
    const scan = buildEventScan(filter);
    if (scan.rowLimit === 0) return { events: [], next: null };
    let statement = this.scanStmtCache.get(scan.sql);
    if (statement === undefined) {
      statement = this.db.prepare(scan.sql);
      this.scanStmtCache.set(scan.sql, statement);
    }

    const events: CaptureEvent[] = [];
    const inspected = { rows: 0, stored_bytes: 0 };
    const loaded = { rows: 0, stored_bytes: 0 };
    let next: StorageCursor | null = null;
    try {
      // Stepped a row at a time: leaving the loop ends the statement, so a
      // page that stops reads at most the one row past its last.
      for (const row of statement.iterate(
        scan.params,
      ) as IterableIterator<RawEventDescriptor>) {
        if (
          scanEnds(events.length, scan.rowLimit, inspected.rows) ||
          (scan.readsContent && inspected.stored_bytes >= STORAGE_QUERY_STORED_BYTES)
        ) {
          return { events, next };
        }
        assertDescriptorFieldsFit(row, "query");
        if (
          row.post_filter_matches === 1 &&
          (scan.sourcePrefix === undefined ||
            sourceHasPrefix(row.source, scan.sourcePrefix))
        ) {
          if (!pageTakes(loaded.rows, loaded.stored_bytes, row.stored_bytes)) {
            return { events, next };
          }
          if (scan.headersOnly) {
            refuseOverBudget(row, "query");
            events.push({ id: row.id, source: row.source, timestamp: row.timestamp, content: "" });
          } else {
            events.push(this.loadEvent(row, "query"));
            loaded.rows += 1;
            loaded.stored_bytes += row.stored_bytes;
          }
        }
        inspected.rows += 1;
        inspected.stored_bytes += row.stored_bytes;
        next = { timestamp: row.timestamp, id: row.id };
      }
      return { events, next: null };
    } finally {
      this.observeRead("query", inspected, loaded);
    }
  }

  async count(): Promise<number> {
    const row = this.countStmt.get() as { n: number };
    return row.n;
  }

  async getByIds(
    ids: readonly EventId[],
    options: { headers_only?: boolean } = {},
  ): Promise<EventsById> {
    if (ids.length > STORAGE_GET_BY_IDS_MAX_IDS) {
      throw new RangeError(
        `getByIds accepts at most ${STORAGE_GET_BY_IDS_MAX_IDS} ids`,
      );
    }
    for (const id of ids) assertStorageDescriptorField("getByIds", "id", id);

    const events: CaptureEvent[] = [];
    // A repeated id is read once; null marks an id that is not stored.
    const read = new Map<EventId, CaptureEvent | null>();
    const inspected = { rows: 0, stored_bytes: 0 };
    const loaded = { rows: 0, stored_bytes: 0 };
    try {
      for (const [index, id] of ids.entries()) {
        let event = read.get(id);
        if (event === undefined) {
          const row = this.descriptorByIdStmt.get(id) as
            RawEventDescriptor | undefined;
          if (row === undefined) {
            event = null;
          } else {
            inspected.rows += 1;
            inspected.stored_bytes += row.stored_bytes;
            assertDescriptorFieldsFit(row, "getByIds");
            if (options.headers_only === true) {
              event = { id: row.id, source: row.source, timestamp: row.timestamp, content: "" };
            } else {
              if (!pageTakes(loaded.rows, loaded.stored_bytes, row.stored_bytes)) {
                return { events, remaining: ids.slice(index) };
              }
              event = this.loadEvent(row, "getByIds");
              loaded.rows += 1;
              loaded.stored_bytes += row.stored_bytes;
            }
          }
          read.set(id, event);
        }
        if (event !== null) events.push(event);
      }
      return { events, remaining: [] };
    } finally {
      this.observeRead("getByIds", inspected, loaded);
    }
  }

  async getCaptureCheckpoint(
    key: CaptureCheckpointKey,
  ): Promise<CaptureCheckpoint | null> {
    const normalized = normalizeCaptureCheckpointKey(key);
    const row = this.getCaptureCheckpointStmt.get(normalized) as
      RawCaptureCheckpointRow | undefined;
    return row === undefined ? null : rowToCaptureCheckpoint(normalized, row);
  }

  async upsertCaptureCheckpoint(
    input: CaptureCheckpointInput,
  ): Promise<CaptureCheckpoint> {
    const checkpoint = normalizeCaptureCheckpointInput(input);
    this.upsertCaptureCheckpointStmt.run({
      extractor: checkpoint.extractor,
      resource: checkpoint.resource,
      partition: checkpoint.partition,
      position: checkpoint.position ?? null,
      cursor: checkpoint.cursor ?? null,
      ordinal: checkpoint.ordinal ?? null,
      mtime_ms: checkpoint.mtime_ms ?? null,
      state: JSON.stringify(checkpoint.state),
      updated_at: checkpoint.updated_at,
    });
    return checkpoint;
  }

  close(): void {
    if (!this.db.open) return;
    this.db.close();
  }
}
