import {
  existsSync,
  watch as watchFs,
  type FSWatcher as NativeFSWatcher,
} from "node:fs";
import { createHash } from "node:crypto";
import { open, opendir, stat } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import type { FSWatcher } from "chokidar";
import type {
  ExtractorHandle,
  ExtractorHealthState,
  FreshnessProbe,
} from "../contracts.js";
import { createLogger, type Logger } from "../../logging/index.js";
import { StorageBudgetExceededError } from "../../storage/budgets.js";
import { SOURCE_APP_FIELD } from "../../source-app.js";
import type { Storage } from "../../storage/interface.js";
import { readPages } from "../../storage/pages.js";
import { BoundedLruMap } from "../../util/bounded-lru-map.js";
import { captureDedupeKey, processExtractorCandidate } from "../pipeline.js";
import {
  canonicalizeTimestamp,
  type CaptureSourcePolicy,
} from "../pipeline-core.js";
import { _isAllowedPathIn } from "../sources.js";
import { fitEventBudget } from "./_turn_meta.js";

export type {
  ExtractorHandle,
  ExtractorHealth,
  ExtractorHealthState,
  FreshnessProbe,
} from "../contracts.js";

export function consumeRecord(
  pending: { lastLineEndOffset: number; timestamp: string },
  lineEndOffset: number,
  timestamp: string | undefined,
): void {
  pending.lastLineEndOffset = lineEndOffset;
  if (timestamp !== undefined) pending.timestamp = timestamp;
}

/** The most prompt-plus-reply text one stored event carries; a segment is
 * cut before the record that would take its text past this. */
export const MAX_SEGMENT_TEXT_CHARS = 256 * 1024;

const SEGMENT_ONCE_KEYS = [
  "tool_calls",
  "files_referenced",
  "thinking",
  "open",
] as const;

/** One record whose text is over the budget is stored as several events
 * sharing the segment's end offset; `parts_after` tells them apart. */
export function segmentParts<
  T extends {
    turn_index: number;
    user_message: string;
    assistant_message: string;
    had_tool_use: boolean;
    parts_after?: number;
  },
>(segment: T): T[] {
  const side =
    segment.user_message.length > MAX_SEGMENT_TEXT_CHARS
      ? "user_message"
      : "assistant_message";
  const text = segment[side];
  const starts = [0];
  while (text.length - starts[starts.length - 1]! > MAX_SEGMENT_TEXT_CHARS) {
    const end = starts[starts.length - 1]! + MAX_SEGMENT_TEXT_CHARS;
    const last = text.charCodeAt(end - 1);
    // Never cut a surrogate pair in half.
    starts.push(last >= 0xd800 && last <= 0xdbff ? end - 1 : end);
  }
  if (starts.length === 1) return [segment];
  const textOnly: T = { ...segment, had_tool_use: false };
  for (const key of SEGMENT_ONCE_KEYS)
    delete (textOnly as Record<string, unknown>)[key];
  return starts.map((start, index) => {
    const partsAfter = starts.length - 1 - index;
    return {
      ...(partsAfter > 0 ? textOnly : segment),
      turn_index: segment.turn_index + index,
      [side]: text.slice(start, starts[index + 1]),
      ...(partsAfter > 0 ? { parts_after: partsAfter } : {}),
    };
  });
}

/** Stored timestamps of one file's events strictly increase in storage order:
 * a waiter resumes strictly after the last timestamp it saw, so two events
 * sharing a timestamp could be missed. `previous` rides in the checkpoint,
 * so a replayed page stamps its events as the interrupted pass did. */
export function nextEventTimestamp(
  timestamp: string,
  previous: string | undefined,
): string {
  const floor = Date.parse(previous ?? "") + 1;
  return Date.parse(timestamp) < floor
    ? new Date(floor).toISOString()
    : timestamp;
}

/** The time a file's next event must follow, for a checkpoint written at
 *  `offset`. Moving a file back to an earlier offset forgets it: the turns
 *  from there on are read again, each at its own time. */
export function lastTimestampAt(
  offset: number,
  before: { offset: number; last_timestamp?: string } | undefined,
): string | undefined {
  return before === undefined || offset < before.offset
    ? undefined
    : before.last_timestamp;
}

/** Metadata that is not compared when a re-read asks whether a turn is
 *  already stored. Every other stored field is, so a field added later is
 *  compared unless it is named here. */
const NOT_COMPARED = new Set([
  // Where the turn sat and when it was read. The file's path gives the
  // project and session id, and the lookup is for that path alone.
  "turn_index",
  "byte_offset",
  "mtime",
  "source_generation",
  "project",
  "session_id",
  // Sampled from the disk at the time of the read.
  "git_state",
  "branch",
  "canonical_root",
  "project_key",
  // Which turn it is and when: the turn id and the event's time decide these.
  "logical_turn_id",
  "occurred_at",
  "observed_at",
  // Carried into the turn from the records before it. Codex rewrites a file
  // without its copied history, and every turn left is still the same turn.
  "history_mode",
  "codex",
  "observation_kind",
  // Which extractor read the file, which its path decides.
  SOURCE_APP_FIELD,
  // Counts of the stored tool calls, written by earlier versions only.
  "tool_call_total",
  "tool_calls_truncated",
]);

function inKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(inKeyOrder);
  if (value === null || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    Object.keys(record)
      .sort()
      .map((key) => [key, inKeyOrder(record[key])]),
  );
}

/** What an event says of a turn: its text and all of its metadata that
 *  comes from the turn itself. An event shortened to fit the storage budget
 *  carries the key of the whole turn, so a re-read of that turn matches it
 *  however much the re-read is shortened by. */
function saidKey(event: {
  content: string;
  metadata?: Record<string, unknown>;
}): string {
  const whole = event.metadata?.["unshortened_digest"];
  if (typeof whole === "string") return whole;
  const said = Object.entries(event.metadata ?? {}).filter(
    ([key]) => !NOT_COMPARED.has(key),
  );
  return createHash("sha256")
    .update(
      JSON.stringify([event.content, inKeyOrder(Object.fromEntries(said))]),
    )
    .digest()
    .subarray(0, 12)
    .toString("base64");
}

function turnId(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const id = metadata?.["logical_turn_id"];
  return typeof id === "string" ? id : undefined;
}

function storableTime(timestamp: string): string | undefined {
  try {
    return canonicalizeTimestamp(timestamp);
  } catch {
    return undefined;
  }
}

interface StoredEvent {
  id: string | undefined;
  at: number;
  /** The turn of the file it stood for last: which re-read (generation), and
   *  where the turn sat in it, so the same turn tried again finds it. */
  stoodFor?: { generation: number; position: string };
}

/** The events stored for one session file, by what each says. When they
 *  were read, during re-read `generation`, the file's turns up to the time
 *  `through` had already been met, so events up to then were spoken for. */
interface StoredTurns {
  said: Map<string, StoredEvent[]>;
  events: number;
  read: { generation: number; through: number };
}

function rememberTurn(
  turns: StoredTurns,
  event: { timestamp: string; content: string; metadata?: Record<string, unknown> },
  stoodFor?: StoredEvent["stoodFor"],
): void {
  const said = saidKey(event);
  const row: StoredEvent = {
    id: turnId(event.metadata),
    at: Date.parse(event.timestamp),
    ...(stoodFor !== undefined ? { stoodFor } : {}),
  };
  const rows = turns.said.get(said);
  if (rows === undefined) turns.said.set(said, [row]);
  else rows.push(row);
  turns.events += 1;
}

/** A stored event without a turn id is the same turn if it is stored
 *  within this long of the turn's time. A stored time
 *  is a millisecond past the event stored before it, so it can run ahead. */
const SAME_TURN_MS = 1_000;

/** A read blocks the process for as long as its page takes, and requests
 *  wait behind it: a few events a page keeps that to milliseconds. */
const STORED_TURN_PAGE_ROWS = 8;
/** Stored events remembered, over all files. Those of one file beyond it are
 *  not remembered, so their turns are stored again, never dropped. */
const MAX_REMEMBERED_EVENTS = 100_000;

const storedTurns = new WeakMap<Storage, Map<string, StoredTurns>>();
const rereadLog = createLogger("capture.reread");
const saidOverCap = new WeakMap<Storage, Set<string>>();

/** What is stored for one session file, read once in bounded pages and kept
 *  until the files read since need the room. */
async function storedTurnsOf(
  storage: Storage,
  source: string,
  read: StoredTurns["read"],
): Promise<StoredTurns> {
  let files = storedTurns.get(storage);
  if (files === undefined) {
    files = new Map();
    storedTurns.set(storage, files);
  }
  const known = files.get(source);
  if (known !== undefined) {
    files.delete(source);
    files.set(source, known);
    return known;
  }
  let turns: StoredTurns = { said: new Map(), events: 0, read };
  let notRemembered = 0;
  try {
    const pages = readPages(storage, {
      source,
      order: "asc",
      limit: STORED_TURN_PAGE_ROWS,
    });
    for await (const page of pages) {
      for (const event of page.events) {
        if (event.metadata?.["capture_fragment"] !== undefined) continue;
        if (turns.events < MAX_REMEMBERED_EVENTS) rememberTurn(turns, event);
        else notRemembered += 1;
      }
    }
  } catch (err) {
    // An event too large to read back cannot be compared. The file's turns
    // are then stored again rather than the file never being read.
    if (!(err instanceof StorageBudgetExceededError)) throw err;
    turns = { said: new Map(), events: 0, read };
  }
  const said = saidOverCap.get(storage) ?? new Set<string>();
  saidOverCap.set(storage, said);
  if (notRemembered > 0 && !said.has(source)) {
    // Their turns are stored once more when the file is read again.
    said.add(source);
    rereadLog.warn("stored_turns_not_all_remembered", {
      path: source.slice("fs:".length),
      remembered: turns.events,
      not_remembered: notRemembered,
    });
  }
  files.set(source, turns);
  let kept = 0;
  for (const file of files.values()) kept += file.events;
  for (const [oldest, file] of files) {
    if (kept <= MAX_REMEMBERED_EVENTS || oldest === source) break;
    files.delete(oldest);
    kept -= file.events;
  }
  return turns;
}

/** Store one turn of a session file. A first read keys an event by where it
 *  ends, so a replayed page stores nothing twice. Once a file has been found
 *  changed and read again (generation above zero), positions mean nothing: a
 *  turn already stored for the file is not stored again wherever it now
 *  sits, and any other turn is keyed by the turn itself.
 *
 *  A stored event is the same turn when it says the same and, if it carries
 *  a turn id, the turn's id is equal. If it carries none, its time stands
 *  in: the event must be stored within a second of the turn, and it stands
 *  for one turn only, so not for a turn met earlier, in this run or one
 *  before it. A turn given another id, one that lost its id, or one without
 *  an id moved by more than a second, is therefore stored once more.
 *
 *  Never lose a changed turn, then never hand an unchanged one to a waiter;
 *  a repeat is the lesser fault, so a turn that may be new is stored.
 *
 *  Returns the timestamp the file's next event must follow. */
export async function storeJsonlTurn(opts: {
  extractor: Parameters<typeof captureDedupeKey>[0];
  /** Path, session, end offset and, for one record in parts, which part. */
  position: readonly (string | number)[];
  generation: number;
  candidate: {
    source: string;
    timestamp: string;
    content: string;
    metadata: Record<string, unknown>;
  };
  previousTimestamp: string | undefined;
  storage: Storage;
  policy: CaptureSourcePolicy<"unknown_path">;
}): Promise<{
  result: { accepted: true } | { accepted: false; reason: string };
  timestamp: string | undefined;
}> {
  const { candidate, storage } = opts;
  const said = saidKey(candidate);
  candidate.metadata["unshortened_digest"] = said;
  if (!fitEventBudget(candidate)) delete candidate.metadata["unshortened_digest"];
  const timestamp = nextEventTimestamp(
    candidate.timestamp,
    opts.previousTimestamp,
  );
  const store = (dedupeKey: string) =>
    processExtractorCandidate(
      { ...candidate, timestamp, dedupe_key: dedupeKey },
      storage,
      opts.policy,
    );
  // The pipeline rejects a time it cannot store; leave that to it.
  const storedTime = storableTime(timestamp);
  if (opts.generation === 0 || storedTime === undefined) {
    return {
      result: await store(captureDedupeKey(opts.extractor, opts.position)),
      timestamp,
    };
  }
  const id = turnId(candidate.metadata);
  const { generation } = opts;
  const at = Date.parse(storedTime);
  const own = Date.parse(storableTime(candidate.timestamp) ?? storedTime);
  const previous = Date.parse(opts.previousTimestamp ?? "");
  const known = await storedTurnsOf(storage, candidate.source, {
    generation,
    // 0.1.0-beta.11 carries the time of a file's last event into a re-read
    // of it. A time that far past this turn's own says nothing of what the
    // re-read has met.
    through: previous <= own + SAME_TURN_MS ? previous : NaN,
  });
  const rows = known.said.get(said) ?? [];
  if (id !== undefined && rows.some((row) => row.id === id)) {
    return { result: { accepted: true }, timestamp };
  }
  const near = [at, own];
  const turn = { generation, position: JSON.stringify(opts.position) };
  const spokenFor = (row: StoredEvent): boolean =>
    (row.stoodFor?.generation === generation &&
      row.stoodFor.position !== turn.position) ||
    (known.read.generation === generation && row.at <= known.read.through);
  const standIn = rows
    .filter(
      (row) =>
        row.id === undefined &&
        !spokenFor(row) &&
        near.some((time) => Math.abs(row.at - time) <= SAME_TURN_MS),
    )
    .sort((a, b) => a.at - b.at)[0];
  if (standIn !== undefined) {
    standIn.stoodFor = turn;
    return {
      result: { accepted: true },
      // Keeps the event spoken for when the file is next looked at.
      timestamp: standIn.at > at ? new Date(standIn.at).toISOString() : timestamp,
    };
  }
  const result = await store(
    captureDedupeKey(opts.extractor, [
      candidate.source,
      "turn",
      id ?? storedTime,
      said,
    ]),
  );
  if (result.accepted) {
    rememberTurn(known, { ...candidate, timestamp: storedTime }, turn);
  }
  return { result, timestamp };
}

export function dedupStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

export const JSONL_WATCH_OPTS = {
  ignoreInitial: true,
  persistent: true,
  awaitWriteFinish: false,
  usePolling: true,
  interval: 1000,
} as const;

const JSONL_RECONCILIATION_INTERVAL_MS = 60_000;
/** A file untouched for one reconciliation interval is quiet: its open turn
 * is stored as a segment instead of waiting for a close that may never come. */
export const JSONL_QUIET_MS = JSONL_RECONCILIATION_INTERVAL_MS;

/** How long after it is created a watcher is taken to be delivering events,
 * and how often a missing folder is looked for. */
const JSONL_WATCH_SETTLE_MS = 1_000;

/** Watches a provider's folder, from whenever the folder exists. `armed`
 * says when the watcher was created. */
function nativeJsonlWatcher(prefix: string): FSWatcher {
  const emitter = new EventEmitter();
  let native: NativeFSWatcher | undefined;
  let lookingForFolder: NodeJS.Timeout | undefined;

  function arm(): boolean {
    if (!existsSync(prefix)) return false;
    const armedAt = Date.now();
    try {
      native = watchFs(
        prefix,
        { persistent: true, recursive: true },
        (_eventType, filename) => {
          if (filename === null) {
            emitter.emit("raw", "unknown", undefined, undefined);
            return;
          }
          emitter.emit("change", join(prefix, filename.toString()));
        },
      );
      native.on("error", (err) => emitter.emit("error", err));
      setImmediate(() => emitter.emit("armed", armedAt));
    } catch (err) {
      setImmediate(() => emitter.emit("error", err));
    }
    return true;
  }

  if (!arm()) {
    lookingForFolder = setInterval(() => {
      if (!arm()) return;
      clearInterval(lookingForFolder);
      // Everything in the folder is new to this watcher.
      emitter.emit("raw", "unknown", undefined, undefined);
    }, JSONL_WATCH_SETTLE_MS);
    lookingForFolder.unref();
  }
  setImmediate(() => emitter.emit("ready"));
  const watcher = emitter as unknown as FSWatcher;
  watcher.close = async () => {
    clearInterval(lookingForFolder);
    native?.close();
  };
  return watcher;
}

/** Maximum unread JSONL bytes materialized by one handler invocation. */
export const MAX_JSONL_READ_BYTES = 4 * 1024 * 1024;
export const MAX_JSONL_RAW_FRAGMENT_BYTES = 512 * 1024;
export const JSONL_RAW_FRAGMENT_CONTENT_PREFIX =
  "ECHO_CONTEXT_OVERSIZED_JSONL_FRAGMENT_BASE64\n";
export const MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES = 1024;
const JSONL_CHECKPOINT_BOUNDARY_BYTES = 4 * 1024;

/** Content-free description of the source file an offset was measured
 * against. Persisted in the checkpoint so an equal-sized replacement or an
 * in-place rewrite is not mistaken for an append. */
export interface JsonlCheckpointSource {
  identity: string;
  change_token?: string;
  size: number;
  boundary_offset: number;
  boundary_bytes: number;
  boundary_sha256: string;
  page_start_offset?: number;
  page_through_offset?: number;
  page_sha256?: string;
  generation: number;
}

export interface JsonlSourceInspection {
  identity: string;
  change_token?: string;
  size: number;
  boundary_offset: number;
  boundary_bytes: number;
  /** Undefined only when boundary_offset is beyond the current EOF. */
  boundary_sha256?: string;
  page_start_offset?: number;
  page_through_offset?: number;
  /** Undefined when the expected page now extends beyond EOF. */
  page_sha256?: string;
}

/** Bounded proof for the exact unread byte page parsed by an extractor. */
export interface JsonlReadSnapshot {
  identity: string;
  change_token: string;
  size: number;
  first_offset: number;
  through_offset: number;
  page_sha256: string;
  sourceAt: (
    offset: number,
    pageThroughOffset?: number,
  ) => JsonlSourceInspection;
  rangeAt: (firstOffset: number, throughOffset: number) => JsonlReadSnapshot;
}

export interface JsonlRawFallback {
  cluster_start_offset: number;
  next_fragment: number;
  group_generation: number;
}

export interface JsonlRawFragment {
  start_offset: number;
  through_offset: number;
  bytes: number;
  sha256: string;
  base64: string;
}

export type JsonlDiscontinuity =
  | "truncated"
  | "replaced"
  | "rewritten"
  | "page_rewritten"
  | "checkpoint_state_mismatch";

export class JsonlSourceChangedError extends Error {
  constructor(jsonlPath: string) {
    super(`JSONL source changed while capturing ${jsonlPath}`);
    this.name = "JsonlSourceChangedError";
  }
}

function jsonlFileIdentity(st: {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
}): string {
  return `${st.dev}:${st.ino}:${st.birthtimeNs}`;
}

/** Whether a checkpointed identity still names the file inspected now. The
 * inode decides. The device number is ignored, because macOS changes it
 * across reboots. A birth time moves back when a file is given an earlier
 * modification time and never forward, so only a later birth is another file
 * on a reused inode. */
function sameJsonlFile(persisted: string, current: string): boolean {
  if (persisted === current) return true;
  const was = /^\d+:(\d+):(\d+)$/.exec(persisted);
  const now = /^\d+:(\d+):(\d+)$/.exec(current);
  return (
    was !== null &&
    now !== null &&
    was[1] === now[1] &&
    BigInt(now[2]!) <= BigInt(was[2]!)
  );
}

function jsonlFileChangeToken(st: {
  ctimeNs: bigint;
  mtimeNs: bigint;
}): string {
  return `${st.ctimeNs}:${st.mtimeNs}`;
}

/** The handle is re-statted so metadata and bytes cannot come from different
 * versions of a same-inode file. */
export async function inspectJsonlSource(
  jsonlPath: string,
  boundaryOffset: number,
  expectedPage?: JsonlCheckpointSource,
): Promise<JsonlSourceInspection> {
  if (!Number.isSafeInteger(boundaryOffset) || boundaryOffset < 0) {
    throw new RangeError(
      "JSONL checkpoint offset must be a non-negative safe integer",
    );
  }
  const fh = await open(jsonlPath, "r");
  try {
    const before = await fh.stat({ bigint: true });
    if (before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(
        `JSONL source size is outside the safe integer range at ${jsonlPath}`,
      );
    }
    const size = Number(before.size);
    const identity = jsonlFileIdentity(before);
    const inspection: JsonlSourceInspection = {
      identity,
      change_token: jsonlFileChangeToken(before),
      size,
      boundary_offset: boundaryOffset,
      boundary_bytes: 0,
    };
    if (boundaryOffset <= size) {
      const boundaryBytes = Math.min(
        boundaryOffset,
        JSONL_CHECKPOINT_BOUNDARY_BYTES,
      );
      const buffer = Buffer.alloc(boundaryBytes);
      let bytesRead = 0;
      while (bytesRead < boundaryBytes) {
        const result = await fh.read(
          buffer,
          bytesRead,
          boundaryBytes - bytesRead,
          boundaryOffset - boundaryBytes + bytesRead,
        );
        if (result.bytesRead === 0) break;
        bytesRead += result.bytesRead;
      }
      if (bytesRead !== boundaryBytes) {
        throw new JsonlSourceChangedError(jsonlPath);
      }
      inspection.boundary_bytes = bytesRead;
      inspection.boundary_sha256 = createHash("sha256")
        .update(buffer.subarray(0, bytesRead))
        .digest("hex");
    }

    const pageStart = expectedPage?.page_start_offset;
    const pageThrough = expectedPage?.page_through_offset;
    const pageSha = expectedPage?.page_sha256;
    const hasAnyPageField =
      pageStart !== undefined ||
      pageThrough !== undefined ||
      pageSha !== undefined;
    if (hasAnyPageField) {
      if (
        !Number.isSafeInteger(pageStart) ||
        !Number.isSafeInteger(pageThrough) ||
        (pageStart as number) < 0 ||
        (pageThrough as number) < (pageStart as number) ||
        (pageThrough as number) - (pageStart as number) >
          MAX_JSONL_READ_BYTES ||
        typeof pageSha !== "string" ||
        !/^[a-f0-9]{64}$/.test(pageSha)
      ) {
        throw new RangeError("persisted JSONL page proof is invalid");
      }
      inspection.page_start_offset = pageStart as number;
      inspection.page_through_offset = pageThrough as number;
      if ((pageThrough as number) <= size) {
        if (
          expectedPage !== undefined &&
          expectedPage.change_token === inspection.change_token &&
          sameJsonlFile(expectedPage.identity, inspection.identity)
        ) {
          inspection.page_sha256 = pageSha;
        } else {
          const pageLength = (pageThrough as number) - (pageStart as number);
          const pageBuffer = Buffer.alloc(pageLength);
          let pageBytesRead = 0;
          while (pageBytesRead < pageLength) {
            const result = await fh.read(
              pageBuffer,
              pageBytesRead,
              pageLength - pageBytesRead,
              (pageStart as number) + pageBytesRead,
            );
            if (result.bytesRead === 0) break;
            pageBytesRead += result.bytesRead;
          }
          if (pageBytesRead !== pageLength) {
            throw new JsonlSourceChangedError(jsonlPath);
          }
          inspection.page_sha256 = createHash("sha256")
            .update(pageBuffer)
            .digest("hex");
        }
      }
    }

    const after = await fh.stat({ bigint: true });
    if (
      jsonlFileIdentity(after) !== identity ||
      jsonlFileChangeToken(after) !== inspection.change_token ||
      after.size !== before.size
    ) {
      throw new JsonlSourceChangedError(jsonlPath);
    }
    return inspection;
  } finally {
    await fh.close();
  }
}

/** Recheck source identity and the durable byte boundary before candidates
 * reach storage, so a replacement or truncate/regrow is retried under a new
 * generation. */
export async function assertJsonlSourceSnapshotCurrent(
  jsonlPath: string,
  expected: JsonlSourceInspection,
): Promise<void> {
  const current = await inspectJsonlSource(jsonlPath, expected.boundary_offset);
  if (
    current.identity !== expected.identity ||
    current.boundary_bytes !== expected.boundary_bytes ||
    current.boundary_sha256 !== expected.boundary_sha256
  ) {
    throw new JsonlSourceChangedError(jsonlPath);
  }
}

/** Verify the whole byte page used for parsing, not only the durable
 * boundary before it. */
export async function assertJsonlReadSnapshotCurrent(
  jsonlPath: string,
  expected: JsonlReadSnapshot,
): Promise<void> {
  const length = expected.through_offset - expected.first_offset;
  if (
    !Number.isSafeInteger(expected.first_offset) ||
    !Number.isSafeInteger(expected.through_offset) ||
    expected.first_offset < 0 ||
    length < 0 ||
    length > MAX_JSONL_READ_BYTES
  ) {
    throw new RangeError("JSONL read snapshot is outside its byte budget");
  }
  const fh = await open(jsonlPath, "r");
  try {
    const before = await fh.stat({ bigint: true });
    if (
      jsonlFileIdentity(before) !== expected.identity ||
      before.size < BigInt(expected.through_offset)
    ) {
      throw new JsonlSourceChangedError(jsonlPath);
    }
    // An unchanged ctime means the inode has not been written since the page
    // was read; otherwise hash the page to tell an append from a rewrite.
    if (jsonlFileChangeToken(before) === expected.change_token) {
      const unchanged = await fh.stat({ bigint: true });
      if (
        jsonlFileIdentity(unchanged) === expected.identity &&
        unchanged.size >= BigInt(expected.through_offset) &&
        jsonlFileChangeToken(unchanged) === expected.change_token
      ) {
        return;
      }
    }
    const buffer = Buffer.alloc(length);
    let bytesRead = 0;
    while (bytesRead < length) {
      const result = await fh.read(
        buffer,
        bytesRead,
        length - bytesRead,
        expected.first_offset + bytesRead,
      );
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    const after = await fh.stat({ bigint: true });
    const digest = createHash("sha256")
      .update(buffer.subarray(0, bytesRead))
      .digest("hex");
    if (
      bytesRead !== length ||
      jsonlFileIdentity(after) !== expected.identity ||
      jsonlFileChangeToken(after) !== jsonlFileChangeToken(before) ||
      after.size < BigInt(expected.through_offset) ||
      digest !== expected.page_sha256
    ) {
      throw new JsonlSourceChangedError(jsonlPath);
    }
  } finally {
    await fh.close();
  }
}

/** Legacy checkpoints have no source state and return undefined. */
export function readJsonlCheckpointSource(
  state: Record<string, unknown> | undefined,
  stateKey = "jsonl_source",
): JsonlCheckpointSource | undefined {
  const raw = state?.[stateKey];
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("capture checkpoint jsonl_source state is invalid");
  }
  const source = raw as Record<string, unknown>;
  const identity = source["identity"];
  const size = source["size"];
  const boundaryOffset = source["boundary_offset"];
  const boundaryBytes = source["boundary_bytes"];
  const boundarySha256 = source["boundary_sha256"];
  const pageStartOffset = source["page_start_offset"];
  const pageThroughOffset = source["page_through_offset"];
  const pageSha256 = source["page_sha256"];
  const generation = source["generation"];
  const changeToken = source["change_token"];
  const pageFieldCount = [
    pageStartOffset,
    pageThroughOffset,
    pageSha256,
  ].filter((value) => value !== undefined).length;
  if (
    typeof identity !== "string" ||
    identity.length === 0 ||
    !Number.isSafeInteger(size) ||
    (size as number) < 0 ||
    !Number.isSafeInteger(boundaryOffset) ||
    (boundaryOffset as number) < 0 ||
    !Number.isSafeInteger(boundaryBytes) ||
    (boundaryBytes as number) < 0 ||
    (boundaryBytes as number) > JSONL_CHECKPOINT_BOUNDARY_BYTES ||
    (changeToken !== undefined &&
      (typeof changeToken !== "string" ||
        !/^\d+:\d+$/.test(changeToken) ||
        changeToken.length > 96)) ||
    (pageFieldCount !== 0 && pageFieldCount !== 3) ||
    (pageFieldCount === 3 &&
      (!Number.isSafeInteger(pageStartOffset) ||
        (pageStartOffset as number) < 0 ||
        !Number.isSafeInteger(pageThroughOffset) ||
        (pageThroughOffset as number) < (pageStartOffset as number) ||
        (pageThroughOffset as number) - (pageStartOffset as number) >
          MAX_JSONL_READ_BYTES ||
        (pageStartOffset as number) > (boundaryOffset as number) ||
        (pageThroughOffset as number) < (boundaryOffset as number) ||
        typeof pageSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(pageSha256))) ||
    typeof boundarySha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(boundarySha256) ||
    !Number.isSafeInteger(generation) ||
    (generation as number) < 0
  ) {
    throw new TypeError("capture checkpoint jsonl_source state is invalid");
  }
  const parsed: JsonlCheckpointSource = {
    identity,
    size: size as number,
    boundary_offset: boundaryOffset as number,
    boundary_bytes: boundaryBytes as number,
    boundary_sha256: boundarySha256,
    generation: generation as number,
  };
  if (changeToken !== undefined) parsed.change_token = changeToken as string;
  if (pageFieldCount === 3) {
    parsed.page_start_offset = pageStartOffset as number;
    parsed.page_through_offset = pageThroughOffset as number;
    parsed.page_sha256 = pageSha256 as string;
  }
  return parsed;
}

export function readJsonlRawFallback(
  state: Record<string, unknown> | undefined,
  stateKey = "jsonl_raw_fallback",
): JsonlRawFallback | undefined {
  const raw = state?.[stateKey];
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError(
      "capture checkpoint jsonl_raw_fallback state is invalid",
    );
  }
  const value = raw as Record<string, unknown>;
  const clusterStartOffset = value["cluster_start_offset"];
  const nextFragment = value["next_fragment"];
  const groupGeneration = value["group_generation"];
  if (
    !Number.isSafeInteger(clusterStartOffset) ||
    (clusterStartOffset as number) < 0 ||
    !Number.isSafeInteger(nextFragment) ||
    (nextFragment as number) < 0 ||
    !Number.isSafeInteger(groupGeneration) ||
    (groupGeneration as number) < 0
  ) {
    throw new TypeError(
      "capture checkpoint jsonl_raw_fallback state is invalid",
    );
  }
  return {
    cluster_start_offset: clusterStartOffset as number,
    next_fragment: nextFragment as number,
    group_generation: groupGeneration as number,
  };
}

/** The identity of a turn left open at the checkpoint offset: written by
 * this daemon, small, and never text. */
export function readJsonlOpenTurn<T extends { at: string }>(
  state: Record<string, unknown> | undefined,
  stateKey = "jsonl_open_turn",
): T | undefined {
  const raw = state?.[stateKey];
  if (raw === undefined) return undefined;
  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as { at?: unknown }).at !== "string"
  ) {
    throw new TypeError("capture checkpoint jsonl_open_turn state is invalid");
  }
  return raw as T;
}

export function classifyJsonlPageProof(
  persisted: JsonlCheckpointSource,
  current: JsonlSourceInspection,
): "replaced" | "page_rewritten" | null {
  if (!sameJsonlFile(persisted.identity, current.identity)) return "replaced";
  if (persisted.page_start_offset === undefined) return null;
  if (
    current.page_start_offset !== persisted.page_start_offset ||
    current.page_through_offset !== persisted.page_through_offset ||
    current.page_sha256 !== persisted.page_sha256
  ) {
    return "page_rewritten";
  }
  return null;
}

export function classifyJsonlDiscontinuity(
  checkpointOffset: number,
  persisted: JsonlCheckpointSource | undefined,
  current: JsonlSourceInspection,
): JsonlDiscontinuity | null {
  if (current.size < checkpointOffset) return "truncated";
  if (persisted === undefined) return null;
  if (persisted.boundary_offset !== checkpointOffset) {
    return "checkpoint_state_mismatch";
  }
  if (!sameJsonlFile(persisted.identity, current.identity)) return "replaced";
  const pageDiscontinuity = classifyJsonlPageProof(persisted, current);
  if (pageDiscontinuity !== null) return pageDiscontinuity;
  if (
    persisted.page_start_offset === undefined &&
    persisted.change_token !== undefined &&
    current.change_token !== undefined &&
    current.size === persisted.size &&
    current.change_token !== persisted.change_token
  ) {
    return "rewritten";
  }
  if (
    current.boundary_sha256 === undefined ||
    persisted.boundary_bytes !== current.boundary_bytes ||
    persisted.boundary_sha256 !== current.boundary_sha256
  ) {
    return "rewritten";
  }
  return null;
}

export type JsonlCheckpointProofResult =
  | {
      status: "current";
      inspection: JsonlSourceInspection;
    }
  | {
      status: "changed";
      inspection: JsonlSourceInspection;
      discontinuity: JsonlDiscontinuity;
      /** The inflight page changed but the durable prefix did not, so recovery can
       * resume at the durable offset without replaying accepted turns. */
      retry_at_durable_boundary: boolean;
    }
  | { status: "unstable" };

/** A racing writer is reported as `unstable` and must not change generation
 * or checkpoint state. */
export async function inspectJsonlCheckpointProof(
  jsonlPath: string,
  checkpointOffset: number,
  source: JsonlCheckpointSource | undefined,
  inflightSource: JsonlCheckpointSource | undefined,
): Promise<JsonlCheckpointProofResult> {
  let current: JsonlSourceInspection;
  try {
    current = await inspectJsonlSource(
      jsonlPath,
      checkpointOffset,
      inflightSource ?? source,
    );
  } catch (err) {
    if (err instanceof JsonlSourceChangedError) return { status: "unstable" };
    throw err;
  }

  if (inflightSource === undefined) {
    const discontinuity = classifyJsonlDiscontinuity(
      checkpointOffset,
      source,
      current,
    );
    return discontinuity === null
      ? { status: "current", inspection: current }
      : {
          status: "changed",
          inspection: current,
          discontinuity,
          retry_at_durable_boundary: false,
        };
  }

  const inflightDiscontinuity = classifyJsonlPageProof(inflightSource, current);
  if (inflightDiscontinuity === null) {
    if (source === undefined) return { status: "current", inspection: current };
    const durableCurrent: JsonlSourceInspection = {
      ...current,
      ...(source.page_start_offset !== undefined
        ? {
            page_start_offset: source.page_start_offset,
            page_through_offset: source.page_through_offset,
            page_sha256: source.page_sha256,
          }
        : {}),
    };
    const durableDiscontinuity = classifyJsonlDiscontinuity(
      checkpointOffset,
      source,
      durableCurrent,
    );
    return durableDiscontinuity === null
      ? { status: "current", inspection: durableCurrent }
      : {
          status: "changed",
          inspection: durableCurrent,
          discontinuity: durableDiscontinuity,
          retry_at_durable_boundary: false,
        };
  }

  if (
    inflightDiscontinuity === "page_rewritten" &&
    source?.page_start_offset !== undefined
  ) {
    let durableCurrent: JsonlSourceInspection;
    try {
      durableCurrent = await inspectJsonlSource(
        jsonlPath,
        checkpointOffset,
        source,
      );
    } catch (err) {
      if (err instanceof JsonlSourceChangedError) {
        return { status: "unstable" };
      }
      throw err;
    }
    const durableDiscontinuity = classifyJsonlDiscontinuity(
      checkpointOffset,
      source,
      durableCurrent,
    );
    if (durableDiscontinuity === null) {
      return {
        status: "changed",
        inspection: durableCurrent,
        discontinuity: inflightDiscontinuity,
        retry_at_durable_boundary: true,
      };
    }
    return {
      status: "changed",
      inspection: durableCurrent,
      discontinuity: durableDiscontinuity,
      retry_at_durable_boundary: false,
    };
  }

  return {
    status: "changed",
    inspection: current,
    discontinuity: inflightDiscontinuity,
    retry_at_durable_boundary: false,
  };
}

export function makeJsonlCheckpointSource(
  inspection: JsonlSourceInspection,
  generation: number,
): JsonlCheckpointSource {
  if (inspection.boundary_sha256 === undefined) {
    throw new Error("cannot checkpoint a JSONL offset beyond the current EOF");
  }
  const source: JsonlCheckpointSource = {
    identity: inspection.identity,
    size: inspection.size,
    boundary_offset: inspection.boundary_offset,
    boundary_bytes: inspection.boundary_bytes,
    boundary_sha256: inspection.boundary_sha256,
    generation,
  };
  if (inspection.change_token !== undefined) {
    source.change_token = inspection.change_token;
  }
  if (
    inspection.page_start_offset !== undefined &&
    inspection.page_through_offset !== undefined &&
    inspection.page_sha256 !== undefined
  ) {
    source.page_start_offset = inspection.page_start_offset;
    source.page_through_offset = inspection.page_through_offset;
    source.page_sha256 = inspection.page_sha256;
  }
  return source;
}

export function createBoundedResourceCache<V>(): Map<string, V> {
  return new BoundedLruMap<string, V>(MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES);
}

/** Persistent non-zero gap = the watcher is dropping events. */
export async function probeFreshness(
  offsetMap: Map<string, { offset: number }>,
): Promise<FreshnessProbe> {
  const results = await Promise.all(
    Array.from(offsetMap, async ([path, entry]) => {
      try {
        const st = await stat(path);
        return { path, gap: st.size - entry.offset, ok: true as const };
      } catch {
        return { path, gap: 0, ok: false as const };
      }
    }),
  );
  let maxGapBytes = 0;
  let maxGapPath: string | null = null;
  let filesChecked = 0;
  for (const r of results) {
    if (!r.ok) continue;
    filesChecked += 1;
    if (r.gap > maxGapBytes) {
      maxGapBytes = r.gap;
      maxGapPath = r.path;
    }
  }
  return { maxGapBytes, maxGapPath, filesChecked };
}

/** Streams paths without materialising the directory tree. */
export async function* discoverJsonlPaths(
  prefix: string,
): AsyncGenerator<string> {
  let dir: Awaited<ReturnType<typeof opendir>>;
  try {
    dir = await opendir(prefix);
  } catch (err) {
    // Files and directories can disappear during rotation; other I/O failures
    // remain health failures.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
    throw err;
  }
  for await (const entry of dir) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) {
      yield* discoverJsonlPaths(path);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      yield path;
    }
  }
}

export async function bootScanJsonl(
  prefix: string,
  visit: (path: string) => Promise<boolean | void>,
  log: Logger,
): Promise<boolean> {
  try {
    for await (const path of discoverJsonlPaths(prefix)) {
      if ((await visit(path)) === false) break;
    }
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      log.info("boot_scan_source_absent", { prefix });
      return true;
    }
    log.warn("boot_scan_failed", { prefix, message: (err as Error).message });
    return false;
  }
}

/** Read lines appended since `lastByteOffset`; `null` on stat/open failure.
 * Blank lines are retained: they occupy bytes and must advance the
 * checkpoint. */
export async function readJsonlTail(
  jsonlPath: string,
  lastByteOffset: number,
  log: Logger,
  /** Replay bound: read no further than an interrupted pass's page. */
  throughLimit = Number.MAX_SAFE_INTEGER,
): Promise<{
  lines: string[];
  lineEndOffsets: number[];
  firstLineOffset: number;
  mtimeMs: number;
  capped: boolean;
  snapshot?: JsonlReadSnapshot;
} | null> {
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(jsonlPath);
  } catch (err) {
    log.warn("stat_failed", {
      path: jsonlPath,
      message: (err as Error).message,
    });
    return null;
  }
  if (st.size <= lastByteOffset) {
    return {
      lines: [],
      lineEndOffsets: [],
      firstLineOffset: lastByteOffset,
      mtimeMs: st.mtimeMs,
      capped: false,
    };
  }

  let fh: Awaited<ReturnType<typeof open>>;
  try {
    fh = await open(jsonlPath, "r");
  } catch (err) {
    log.warn("open_failed", {
      path: jsonlPath,
      message: (err as Error).message,
    });
    return null;
  }
  try {
    const before = await fh.stat({ bigint: true });
    if (before.size < 0n || before.size > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new RangeError(
        `JSONL source size is outside the safe integer range at ${jsonlPath}`,
      );
    }
    const sourceSize = Number(before.size);
    const sourceIdentity = jsonlFileIdentity(before);
    const mtimeMs = Number(before.mtimeMs);
    if (sourceSize <= lastByteOffset) {
      return {
        lines: [],
        lineEndOffsets: [],
        firstLineOffset: lastByteOffset,
        mtimeMs,
        capped: false,
      };
    }

    const unreadLength = sourceSize - lastByteOffset;
    const unreadReadLength = Math.min(
      unreadLength,
      MAX_JSONL_READ_BYTES,
      Math.max(0, throughLimit - lastByteOffset),
    );
    const prefixStart = Math.max(
      0,
      lastByteOffset - JSONL_CHECKPOINT_BOUNDARY_BYTES,
    );
    const prefixLength = lastByteOffset - prefixStart;
    const totalReadLength = prefixLength + unreadReadLength;
    const buffer = Buffer.alloc(totalReadLength);
    let bytesRead = 0;
    while (bytesRead < totalReadLength) {
      const result = await fh.read(
        buffer,
        bytesRead,
        totalReadLength - bytesRead,
        prefixStart + bytesRead,
      );
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
    const after = await fh.stat({ bigint: true });
    if (
      bytesRead !== totalReadLength ||
      jsonlFileIdentity(after) !== sourceIdentity ||
      jsonlFileChangeToken(after) !== jsonlFileChangeToken(before) ||
      after.size < BigInt(prefixStart + totalReadLength) ||
      after.size > BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      throw new JsonlSourceChangedError(jsonlPath);
    }

    let lastNewline = -1;
    for (let index = bytesRead - 1; index >= prefixLength; index -= 1) {
      if (buffer[index] === 0x0a) {
        lastNewline = index - prefixLength;
        break;
      }
    }
    if (
      lastNewline === -1 &&
      (unreadLength <= MAX_JSONL_READ_BYTES ||
        unreadReadLength < MAX_JSONL_READ_BYTES)
    ) {
      return {
        lines: [],
        lineEndOffsets: [],
        firstLineOffset: lastByteOffset,
        mtimeMs,
        capped: false,
      };
    }
    // If no newline fits in one bounded page, expose a proven range instead of
    // materialising an unbounded record. A shorter incomplete tail stays
    // uncheckpointed until its newline arrives.
    const consumableLength =
      lastNewline === -1 ? unreadReadLength : lastNewline + 1;
    const consumable = buffer.subarray(
      prefixLength,
      prefixLength + consumableLength,
    );
    const lines =
      lastNewline === -1
        ? []
        : consumable.toString("utf8").slice(0, -1).split("\n");
    const lineEndOffsets: number[] = [];
    if (lastNewline !== -1) {
      for (let index = 0; index <= lastNewline; index += 1) {
        if (consumable[index] === 0x0a) {
          lineEndOffsets.push(lastByteOffset + index + 1);
        }
      }
    }
    const throughOffset = lastByteOffset + consumableLength;
    const sourceAt = (
      offset: number,
      pageThroughOffset = offset,
    ): JsonlSourceInspection => {
      if (
        !Number.isSafeInteger(offset) ||
        offset < lastByteOffset ||
        offset > throughOffset ||
        !Number.isSafeInteger(pageThroughOffset) ||
        pageThroughOffset < offset ||
        pageThroughOffset > throughOffset
      ) {
        throw new RangeError(
          "checkpoint offset is outside the parsed JSONL page",
        );
      }
      const boundaryBytes = Math.min(offset, JSONL_CHECKPOINT_BOUNDARY_BYTES);
      const boundaryStart = offset - boundaryBytes;
      const relativeStart = boundaryStart - prefixStart;
      const relativeEnd = offset - prefixStart;
      if (relativeStart < 0 || relativeEnd > bytesRead) {
        throw new RangeError(
          "checkpoint boundary is outside the bound JSONL page",
        );
      }
      return {
        identity: sourceIdentity,
        change_token: jsonlFileChangeToken(after),
        size: Number(after.size),
        boundary_offset: offset,
        boundary_bytes: boundaryBytes,
        boundary_sha256: createHash("sha256")
          .update(buffer.subarray(relativeStart, relativeEnd))
          .digest("hex"),
        page_start_offset: lastByteOffset,
        page_through_offset: pageThroughOffset,
        page_sha256: createHash("sha256")
          .update(
            buffer.subarray(
              prefixLength,
              prefixLength + pageThroughOffset - lastByteOffset,
            ),
          )
          .digest("hex"),
      };
    };
    const rangeAt = (
      firstOffset: number,
      rangeThroughOffset: number,
    ): JsonlReadSnapshot => {
      if (
        !Number.isSafeInteger(firstOffset) ||
        !Number.isSafeInteger(rangeThroughOffset) ||
        firstOffset < lastByteOffset ||
        rangeThroughOffset < firstOffset ||
        rangeThroughOffset > throughOffset
      ) {
        throw new RangeError("JSONL range is outside the parsed byte page");
      }
      const relativeStart = prefixLength + firstOffset - lastByteOffset;
      const relativeEnd = prefixLength + rangeThroughOffset - lastByteOffset;
      return {
        identity: sourceIdentity,
        change_token: jsonlFileChangeToken(after),
        size: Number(after.size),
        first_offset: firstOffset,
        through_offset: rangeThroughOffset,
        page_sha256: createHash("sha256")
          .update(buffer.subarray(relativeStart, relativeEnd))
          .digest("hex"),
        sourceAt,
        rangeAt,
      };
    };
    const snapshot = rangeAt(lastByteOffset, throughOffset);
    return {
      lines,
      lineEndOffsets,
      firstLineOffset: lastByteOffset,
      mtimeMs,
      capped: unreadLength > MAX_JSONL_READ_BYTES,
      snapshot,
    };
  } finally {
    await fh.close();
  }
}

/** The complete lines of one bounded read, for a provider's parser. */
export interface JsonlPageLines {
  lines: string[];
  lineEndOffsets: number[];
  firstLineOffset: number;
  /** Where the last line ends. */
  throughOffset: number;
  mtimeMs: number;
  /** The read stopped at the byte budget, not at the end of the file. */
  capped: boolean;
  /** The file ends here and has not been written for a while. An
   * interrupted pass may already have stored its open turn as a segment
   * ending at this page's end, so its replay makes the same cut. */
  quiet: boolean;
  readSnapshot: JsonlReadSnapshot;
}

/** A read with nothing to parse: no new bytes, or a record larger than one
 * read window, which is stored as raw fragments instead. */
export interface JsonlPageWithoutLines {
  lines?: undefined;
  readSnapshot?: JsonlReadSnapshot;
  rawRecord?: { through: number; ended: boolean };
}

/** Read the next bounded page of a session file for its parser. */
export async function readJsonlPage(
  jsonlPath: string,
  offset: number,
  resume: { replayThrough?: number; inRawRecord?: boolean },
  log: Logger,
): Promise<JsonlPageLines | JsonlPageWithoutLines> {
  const tail = await readJsonlTail(
    jsonlPath,
    offset,
    log,
    resume.replayThrough,
  );
  if (tail === null || tail.snapshot === undefined) return {};
  const { lines, lineEndOffsets, capped, mtimeMs, snapshot } = tail;
  if (lines.length === 0 || resume.inRawRecord === true) {
    return {
      readSnapshot: snapshot,
      rawRecord: {
        through: lineEndOffsets[0] ?? snapshot.through_offset,
        ended: lines.length > 0,
      },
    };
  }
  return {
    lines,
    lineEndOffsets,
    firstLineOffset: tail.firstLineOffset,
    throughOffset: lineEndOffsets[lineEndOffsets.length - 1]!,
    mtimeMs,
    capped,
    quiet:
      resume.replayThrough !== undefined ||
      (!capped && Date.now() - mtimeMs >= JSONL_QUIET_MS),
    readSnapshot: snapshot,
  };
}

/** If the operation fails, a concurrent source rewrite takes precedence so
 * the extractor can rewind and retry under a new generation. */
export async function withJsonlReadSnapshot<T>(
  jsonlPath: string,
  snapshot: JsonlReadSnapshot,
  operation: () => Promise<T>,
): Promise<T> {
  await assertJsonlReadSnapshotCurrent(jsonlPath, snapshot);
  try {
    const result = await operation();
    await assertJsonlReadSnapshotCurrent(jsonlPath, snapshot);
    return result;
  } catch (err) {
    await assertJsonlReadSnapshotCurrent(jsonlPath, snapshot);
    throw err;
  }
}

/** Visit bounded source fragments one at a time, each under its source proof. */
export async function visitJsonlRawFragments(
  jsonlPath: string,
  snapshot: JsonlReadSnapshot,
  throughOffset: number,
  startIndex: number,
  visit: (fragment: JsonlRawFragment, index: number) => Promise<void>,
): Promise<number> {
  if (
    !Number.isSafeInteger(throughOffset) ||
    throughOffset < snapshot.first_offset ||
    throughOffset > snapshot.through_offset ||
    !Number.isSafeInteger(startIndex) ||
    startIndex < 0
  ) {
    throw new RangeError("raw JSONL fragment range is outside its page proof");
  }
  const fragmentCount = Math.ceil(
    (throughOffset - snapshot.first_offset) / MAX_JSONL_RAW_FRAGMENT_BYTES,
  );
  if (startIndex > Number.MAX_SAFE_INTEGER - fragmentCount) {
    throw new RangeError("raw JSONL fragment index exceeds safe integer range");
  }
  let offset = snapshot.first_offset;
  let index = startIndex;
  while (offset < throughOffset) {
    const end = Math.min(throughOffset, offset + MAX_JSONL_RAW_FRAGMENT_BYTES);
    const proof = snapshot.rangeAt(offset, end);
    await withJsonlReadSnapshot(jsonlPath, proof, async () => {
      const fh = await open(jsonlPath, "r");
      try {
        const buffer = Buffer.alloc(end - offset);
        let bytesRead = 0;
        while (bytesRead < buffer.length) {
          const result = await fh.read(
            buffer,
            bytesRead,
            buffer.length - bytesRead,
            offset + bytesRead,
          );
          if (result.bytesRead === 0) break;
          bytesRead += result.bytesRead;
        }
        if (bytesRead !== buffer.length) {
          throw new JsonlSourceChangedError(jsonlPath);
        }
        const digest = createHash("sha256").update(buffer).digest("hex");
        if (digest !== proof.page_sha256) {
          throw new JsonlSourceChangedError(jsonlPath);
        }
        await assertJsonlReadSnapshotCurrent(jsonlPath, proof);
        await visit(
          {
            start_offset: offset,
            through_offset: end,
            bytes: buffer.length,
            sha256: digest,
            base64: buffer.toString("base64"),
          },
          index,
        );
      } finally {
        await fh.close();
      }
    });
    offset = end;
    index += 1;
  }
  return index;
}

/** One record larger than a read window is kept as raw fragment events and
 * checkpointed past; parsing resumes at the newline that ends it. Dedupe
 * keys bind path, range and digest, so a replayed or re-read page stores
 * nothing twice. */
export async function storeOversizedRecordPage(opts: {
  path: string;
  snapshot: JsonlReadSnapshot;
  record: { through: number; ended: boolean };
  fallback: JsonlRawFallback | undefined;
  generation: number;
  namespace: string;
  extractor: Parameters<typeof captureDedupeKey>[0];
  storage: Storage;
  policy: CaptureSourcePolicy<"unknown_path">;
  log: Logger;
  save: (
    inspection: JsonlSourceInspection,
    fallback: JsonlRawFallback | undefined,
  ) => Promise<void>;
}): Promise<void> {
  const { path, snapshot, record, generation, extractor } = opts;
  const fallback = opts.fallback ?? {
    cluster_start_offset: snapshot.first_offset,
    next_fragment: 0,
    group_generation: generation,
  };
  const proof = snapshot.rangeAt(snapshot.first_offset, record.through);
  await withJsonlReadSnapshot(path, proof, async () => {
    const nextFragment = await visitJsonlRawFragments(
      path,
      snapshot,
      record.through,
      fallback.next_fragment,
      async (fragment, fragmentIndex) => {
        const result = await processExtractorCandidate(
          {
            source: `fs:${path}`,
            timestamp: new Date().toISOString(),
            content: JSONL_RAW_FRAGMENT_CONTENT_PREFIX + fragment.base64,
            metadata: {
              capture_fragment: "oversized_jsonl_cluster",
              fragment_schema: "jsonl_raw_v1",
              [SOURCE_APP_FIELD]: opts.namespace,
              extractor: opts.namespace,
              encoding: "base64",
              source_generation: generation,
              group_generation: fallback.group_generation,
              fragment_group: captureDedupeKey(extractor, [
                "raw-jsonl-fragment-group-v1",
                path,
                fallback.group_generation,
                fallback.cluster_start_offset,
              ]),
              cluster_start_offset: fallback.cluster_start_offset,
              fragment_index: fragmentIndex,
              byte_start: fragment.start_offset,
              byte_through: fragment.through_offset,
              byte_count: fragment.bytes,
              sha256: fragment.sha256,
            },
            // The digest identifies the bytes, so a re-read stores an
            // unchanged fragment once. The zero is the first read's
            // generation, which keeps the keys already stored.
            dedupe_key: captureDedupeKey(extractor, [
              "raw-jsonl-fragment-v1",
              path,
              0,
              fragment.start_offset,
              fragment.through_offset,
              fragment.sha256,
            ]),
          },
          opts.storage,
          opts.policy,
        );
        if (!result.accepted) {
          throw new Error(`raw JSONL fragment rejected: ${result.reason}`);
        }
      },
    );
    await opts.save(
      snapshot.sourceAt(record.through),
      record.ended ? undefined : { ...fallback, next_fragment: nextFragment },
    );
  });
  opts.log.warn("oversized_record_fragmented", {
    path,
    record_start_offset: fallback.cluster_start_offset,
    through_offset: record.through,
    record_ended: record.ended,
  });
}

export async function wireJsonlExtractor(opts: {
  prefix: string;
  offsetMap: Map<string, { offset: number }>;
  /** One pass over a file. Resolves true when the pass read less than the
   * file holds on purpose, so another is due wherever this one got to. */
  handle: (path: string) => Promise<boolean | void>;
  log: Logger;
  getPersistedOffset?: (path: string) => Promise<number>;
  /** Catches equal-sized replacement files that an offset-only comparison
   * would treat as done. */
  isCheckpointCurrent?: (path: string) => Promise<boolean>;
  maxPendingPaths?: number;
  reconciliationBatchSize?: number;
  watcherFactory?: (
    prefix: string,
    options: typeof JSONL_WATCH_OPTS,
  ) => FSWatcher;
}): Promise<ExtractorHandle> {
  const { prefix, offsetMap, handle, log } = opts;
  const watchRoots = [prefix] as const;
  const maxPendingPaths = positiveInteger(opts.maxPendingPaths, 1024);
  const reconciliationBatchSize = positiveInteger(
    opts.reconciliationBatchSize,
    64,
  );

  let healthState: ExtractorHealthState = "starting";
  let stopped = false;
  let initialScanRunning = true;
  let overflowCount = 0;
  let errorCount = 0;
  let lastError: string | null = null;
  let sourceStatus: "active" | "absent" = existsSync(prefix)
    ? "active"
    : "absent";
  let activePath: string | null = null;
  let activePathDirty = false;
  let worker: Promise<void> | null = null;
  let stopPromise: Promise<void> | null = null;
  let reconciliationRequested = false;
  let reconciliationEpoch = 0;
  let reconciliationScanEpoch = 0;
  let reconciliationIterator: AsyncIterator<string> | null = null;
  const pendingPaths = new Set<string>();
  const pendingDrainWaiters = new Set<() => void>();
  const idleWaiters = new Set<() => void>();

  function isJsonl(p: string): boolean {
    return p.endsWith(".jsonl") && _isAllowedPathIn(p, watchRoots);
  }

  function pendingDrained(): boolean {
    return stopped || (activePath === null && pendingPaths.size === 0);
  }

  function fullyIdle(): boolean {
    return pendingDrained() && (stopped || !reconciliationRequested);
  }

  function notifyWaiters(): void {
    if (pendingDrained()) {
      for (const resolve of pendingDrainWaiters) resolve();
      pendingDrainWaiters.clear();
    }
    if (fullyIdle()) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  }

  function waitForPendingDrain(): Promise<void> {
    if (pendingDrained()) return Promise.resolve();
    return new Promise((resolve) => pendingDrainWaiters.add(resolve));
  }

  function waitForIdle(): Promise<void> {
    if (fullyIdle()) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.add(resolve));
  }

  async function handleSafely(path: string): Promise<void> {
    activePath = path;
    activePathDirty = false;
    sourceStatus = "active";
    const offsetBefore = offsetMap.get(path)?.offset ?? 0;
    let retryAfterTransientChange = false;
    let readShort = false;
    try {
      readShort = (await handle(path)) === true;
    } catch (err) {
      if (err instanceof JsonlSourceChangedError) {
        retryAfterTransientChange = true;
        log.warn("handler_source_changed", { path });
      } else if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        // A delete/rename gap is expected during log rotation.
        log.debug("handler_source_absent", { path });
      } else {
        const message = (err as Error).message;
        errorCount += 1;
        lastError = message;
        healthState = "unhealthy";
        log.error("handler_error", { path, message });
      }
    } finally {
      activePath = null;
      let rerun = activePathDirty || retryAfterTransientChange;
      const offsetAfter = offsetMap.get(path)?.offset ?? 0;
      if (!rerun && (readShort || offsetAfter !== offsetBefore)) {
        rerun = await pathNeedsCatchUp(path);
      } else if (!rerun) {
        try {
          const current = await stat(path);
          if (current.size - offsetAfter > MAX_JSONL_READ_BYTES) {
            const message =
              `JSONL parser made no checkpoint progress within ` +
              `${MAX_JSONL_READ_BYTES} bytes at ${path}`;
            errorCount += 1;
            lastError = message;
            healthState = "unhealthy";
            log.error("checkpoint_stalled", { path, message });
          }
        } catch {
          // A disappearing file is handled by the next watcher add event.
        }
      }
      activePathDirty = false;
      if (rerun) queuePath(path);
      notifyWaiters();
    }
  }

  async function pathNeedsCatchUp(path: string): Promise<boolean> {
    try {
      const current = await stat(path);
      if (
        opts.isCheckpointCurrent !== undefined &&
        !(await opts.isCheckpointCurrent(path))
      ) {
        return true;
      }
      let known = offsetMap.get(path)?.offset;
      if (known === undefined && opts.getPersistedOffset !== undefined) {
        known = await opts.getPersistedOffset(path);
      }
      return known !== current.size;
    } catch (err) {
      // The file may disappear after stat but before the identity probe.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  function requestReconciliation(path: string): void {
    overflowCount += 1;
    reconciliationEpoch += 1;
    reconciliationRequested = true;
    if (overflowCount === 1 || overflowCount % 100 === 0) {
      log.warn("pending_queue_overflow", {
        path,
        max_pending_paths: maxPendingPaths,
        overflow_count: overflowCount,
      });
    }
  }

  function queuePath(path: string): void {
    if (stopped) return;
    if (activePath === path) {
      activePathDirty = true;
      return;
    }
    if (pendingPaths.has(path)) return;
    if (pendingPaths.size >= maxPendingPaths) {
      requestReconciliation(path);
      kickWorker();
      return;
    }
    pendingPaths.add(path);
    kickWorker();
  }

  async function runReconciliationBatch(): Promise<void> {
    if (reconciliationIterator === null) {
      reconciliationIterator =
        discoverJsonlPaths(prefix)[Symbol.asyncIterator]();
      reconciliationScanEpoch = reconciliationEpoch;
    }

    try {
      for (
        let inspected = 0;
        inspected < reconciliationBatchSize;
        inspected += 1
      ) {
        if (stopped || reconciliationIterator === null) return;
        const next = await reconciliationIterator.next();
        if (next.done === true) {
          reconciliationIterator = null;
          if (reconciliationScanEpoch === reconciliationEpoch) {
            reconciliationRequested = false;
          }
          notifyWaiters();
          return;
        }
        if (await pathNeedsCatchUp(next.value)) {
          await handleSafely(next.value);
        }
      }
    } catch (err) {
      reconciliationIterator = null;
      reconciliationRequested = false;
      const message = (err as Error).message;
      errorCount += 1;
      lastError = message;
      healthState = "unhealthy";
      log.warn("reconciliation_failed", {
        prefix,
        message,
      });
      notifyWaiters();
    }
  }

  function kickWorker(): void {
    if (stopped || worker !== null) return;
    // Defer the worker body by one microtask so `worker` is assigned before a
    // no-work run can reach its synchronous `finally` and clear the slot.
    worker = Promise.resolve().then(async () => {
      try {
        while (!stopped) {
          const next = pendingPaths.values().next();
          if (next.done !== true) {
            pendingPaths.delete(next.value);
            await handleSafely(next.value);
            continue;
          }
          if (!initialScanRunning && reconciliationRequested) {
            await runReconciliationBatch();
            continue;
          }
          break;
        }
      } finally {
        worker = null;
        notifyWaiters();
        if (
          !stopped &&
          (pendingPaths.size > 0 ||
            (!initialScanRunning && reconciliationRequested))
        ) {
          kickWorker();
        }
      }
    });
  }

  const watcher: FSWatcher =
    opts.watcherFactory?.(prefix, JSONL_WATCH_OPTS) ??
    nativeJsonlWatcher(prefix);

  let resolveWatcherReady: () => void = () => undefined;
  let watcherReadySettled = false;
  const watcherReady = new Promise<void>((resolve) => {
    resolveWatcherReady = () => {
      if (watcherReadySettled) return;
      watcherReadySettled = true;
      resolve();
    };
  });

  function dispatch(p: string): void {
    if (isJsonl(p)) queuePath(p);
  }

  watcher.on("add", dispatch);
  watcher.on("change", dispatch);
  watcher.once("ready", resolveWatcherReady);
  watcher.on("error", (err: unknown) => {
    const message = (err as Error).message;
    errorCount += 1;
    lastError = message;
    healthState = "unhealthy";
    log.error("watcher_error", { message });
    // A watcher startup error must not leave initialCatchUp pending forever;
    // the boot scan can still reconcile files that are already on disk.
    resolveWatcherReady();
  });
  watcher.on("raw", () => {
    if (stopped) return;
    reconciliationEpoch += 1;
    reconciliationRequested = true;
    kickWorker();
  });

  // The OS starts delivering a watcher's events a moment after the watcher
  // is created and says nothing of when, so a file written in between raises
  // no event. Once the watcher has settled, look at the files written since.
  let settling: NodeJS.Timeout | undefined;
  let settledLook: Promise<void> | null = null;
  async function queueWrittenSince(since: number): Promise<void> {
    try {
      for await (const path of discoverJsonlPaths(prefix)) {
        if (stopped) return;
        const written = await stat(path).then(
          (st) => st.mtimeMs,
          () => undefined,
        );
        if (
          written !== undefined &&
          written >= since &&
          (await pathNeedsCatchUp(path))
        ) {
          queuePath(path);
        }
      }
    } catch (err) {
      const message = (err as Error).message;
      errorCount += 1;
      lastError = message;
      healthState = "unhealthy";
      log.warn("settled_watcher_look_failed", { prefix, message });
    }
  }
  (watcher as unknown as EventEmitter).on("armed", (armedAt: number) => {
    if (stopped) return;
    settling = setTimeout(() => {
      // A second of slack for a clock that ran ahead of the file system's.
      settledLook = queueWrittenSince(armedAt - JSONL_WATCH_SETTLE_MS);
    }, JSONL_WATCH_SETTLE_MS);
    settling.unref();
  });

  let cachedProbe: Promise<void> | null = null;
  let cachedProbeCursor = 0;
  let periodicDiscoveryIterator: AsyncIterator<string> | null = null;
  const reconciliationTimer = setInterval(() => {
    if (stopped || cachedProbe !== null) return;
    cachedProbe = (async () => {
      try {
        const paths = Array.from(offsetMap.keys());
        const checks = Math.min(reconciliationBatchSize, paths.length);
        const rotating = paths.map(
          (_, index) => paths[(cachedProbeCursor + index) % paths.length]!,
        );
        // Live sessions are the most recently used paths. Probe them every
        // interval, and last, so they stay most recent.
        for (const path of new Set([
          ...rotating.slice(0, checks),
          ...paths.slice(-checks),
        ])) {
          if (stopped) break;
          if (await pathNeedsCatchUp(path)) queuePath(path);
        }
        if (paths.length > 0) {
          cachedProbeCursor = (cachedProbeCursor + checks) % paths.length;
        }
        if (periodicDiscoveryIterator === null) {
          periodicDiscoveryIterator =
            discoverJsonlPaths(prefix)[Symbol.asyncIterator]();
        }
        for (
          let inspected = 0;
          inspected < reconciliationBatchSize && !stopped;
          inspected += 1
        ) {
          const next = await periodicDiscoveryIterator.next();
          if (next.done === true) {
            periodicDiscoveryIterator = null;
            break;
          }
          if (await pathNeedsCatchUp(next.value)) queuePath(next.value);
        }
      } catch (err) {
        periodicDiscoveryIterator = null;
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          sourceStatus = "absent";
          return;
        }
        const message = (err as Error).message;
        errorCount += 1;
        lastError = message;
        healthState = "unhealthy";
        log.warn("periodic_discovery_failed", { prefix, message });
      } finally {
        cachedProbe = null;
      }
    })();
  }, JSONL_RECONCILIATION_INTERVAL_MS);
  reconciliationTimer.unref?.();

  const initialCatchUp = (async () => {
    try {
      await watcherReady;
      if (stopped) return;
      if (lastError === null) healthState = "catching_up";
      const bootScanOk = await bootScanJsonl(
        prefix,
        async (path) => {
          if (stopped) return false;
          if (!(await pathNeedsCatchUp(path))) return true;
          queuePath(path);
          await waitForPendingDrain();
          return !stopped;
        },
        log,
      );
      if (!bootScanOk) {
        errorCount += 1;
        lastError = `boot scan failed for ${prefix}`;
        healthState = "unhealthy";
      }
    } catch (err) {
      const message = (err as Error).message;
      errorCount += 1;
      lastError = message;
      healthState = "unhealthy";
      log.error("initial_catch_up_failed", {
        prefix,
        message,
      });
    } finally {
      initialScanRunning = false;
      kickWorker();
      await waitForIdle();
      if (!stopped && lastError === null) healthState = "healthy";
      notifyWaiters();
    }
  })();

  return {
    initialCatchUp,
    getHealth: () => ({
      state: healthState,
      queueDepth: pendingPaths.size,
      overflowCount,
      reconciliationPending: reconciliationRequested,
      errorCount,
      lastError,
      sourceStatus,
    }),
    stop: async () => {
      if (stopPromise !== null) return stopPromise;
      stopPromise = (async () => {
        stopped = true;
        healthState = "stopped";
        initialScanRunning = false;
        pendingPaths.clear();
        activePathDirty = false;
        reconciliationRequested = false;
        clearInterval(reconciliationTimer);
        clearTimeout(settling);
        if (cachedProbe !== null) await cachedProbe;
        if (settledLook !== null) await settledLook;
        resolveWatcherReady();
        notifyWaiters();
        await watcher.close();
        await initialCatchUp;
        if (worker !== null) await worker;
        if (reconciliationIterator?.return !== undefined) {
          await reconciliationIterator.return();
        }
        reconciliationIterator = null;
        if (periodicDiscoveryIterator?.return !== undefined) {
          await periodicDiscoveryIterator.return();
        }
        periodicDiscoveryIterator = null;
      })();
      return stopPromise;
    },
    probeFreshness: () => probeFreshness(offsetMap),
  };
}

function positiveInteger(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0
    ? value
    : fallback;
}
