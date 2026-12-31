import type { Logger } from "../../logging/index.js";
import {
  projectKeyForCanonicalRoot,
  resolveRoot,
} from "../../project-identity.js";
import { SOURCE_APP_FIELD } from "../../source-app.js";
import type { Storage } from "../../storage/interface.js";
import { createExtractorFilesystemPolicy } from "../pipeline.js";
import {
  assertJsonlReadSnapshotCurrent,
  assertJsonlSourceSnapshotCurrent,
  createBoundedResourceCache,
  inspectJsonlCheckpointProof,
  inspectJsonlSource,
  JsonlSourceChangedError,
  lastTimestampAt,
  makeJsonlCheckpointSource,
  readJsonlCheckpointSource,
  readJsonlOpenTurn,
  readJsonlRawFallback,
  storeJsonlTurn,
  storeOversizedRecordPage,
  wireJsonlExtractor,
  withJsonlReadSnapshot,
  type ExtractorHandle,
  type JsonlCheckpointProofResult,
  type JsonlCheckpointSource,
  type JsonlRawFallback,
  type JsonlReadSnapshot,
  type JsonlSourceInspection,
} from "./_shared.js";

/** What the lifecycle reads of a turn, or of one segment of a turn, that a
 * provider's parser found. */
export interface JsonlTurn<Open> {
  session_id: string;
  user_message: string;
  assistant_message: string;
  timestamp: string;
  /** Where it ends in its file. */
  byte_offset: number;
  /** How many more parts of the same record follow this one. */
  parts_after?: number;
  /** The turn goes on after this segment: what the next one needs. */
  open?: Open;
}

/** Where a parser starts reading, and what it is resuming. */
export interface JsonlPageStart<Open, Session> {
  offset: number;
  /** The provider's own state at `offset`. */
  session: Session;
  /** The provider's own state where a rewind of the page would resume. */
  rewindSession?: Session;
  open?: Open;
  /** Re-read exactly the page an interrupted pass was storing. */
  replayThrough?: number;
  /** `offset` is inside a record larger than one read window. */
  inRawRecord?: boolean;
}

/** One bounded page as a provider's parser read it. Nothing is stored yet. */
export interface JsonlPage<Turn, Open, Session> {
  turns: Turn[];
  /** Everything before this is stored once `turns` are, or needs no storing. */
  newOffset: number;
  readSnapshot?: JsonlReadSnapshot;
  /** The turn still open at `newOffset`. */
  open?: Open;
  /** The page holds (part of) one record larger than a read window. */
  rawRecord?: { through: number; ended: boolean };
  /** The provider's own state, when it keeps any: at the page's start and
   * where a rewind would resume (as handed in, or repaired), at the end of
   * each turn in order, and at `newOffset`. */
  sessions?: {
    start: Session;
    rewind?: Session;
    turns: Session[];
    end: Session;
  };
}

/** What a provider must do:
 * - Read a page only through `readJsonlPage`.
 * - Parse the same page to the same turns every time; read no clock.
 * - Hand back the `open` turn it was given when a page has no lines.
 * - Name the turn's working directory `repo_root` in its metadata: the
 *   turn's project is resolved from that field alone.
 * - Add to `NOT_COMPARED` in `src/said.ts` any metadata it samples from the
 *   disk or carries in from a header; otherwise a re-read stores every turn
 *   again. */
export interface JsonlProvider<
  Turn extends JsonlTurn<Open>,
  Open extends { at: string },
  Session extends object,
> {
  /** The provider's one name: its rows' `source_app` and its checkpoints. */
  app: string;
  /** What its stored dedupe keys begin with. Stored, so never renamed. */
  dedupePrefix: string;
  log: Logger;
  /** The provider's own state, as a checkpoint holds it. */
  readSession: (state: Record<string, unknown>) => Session;
  /** Read and parse one bounded page. Stores nothing. */
  parse: (
    path: string,
    start: JsonlPageStart<Open, Session>,
  ) => Promise<JsonlPage<Turn, Open, Session>>;
  /** What the provider says of a turn, in the key order it is stored in. */
  metadata: (turn: Turn, turnIndex: number) => Promise<Record<string, unknown>>;
}

/** What is stored with a turn: its provider's app, what the provider says
 * of the turn, the project of the directory it ran in, and which re-read
 * and which part of a record it is. */
async function turnMetadata(
  app: string,
  described: Record<string, unknown>,
  projects: Map<string, RememberedProject>,
  generation: number,
  partsAfter: number | undefined,
): Promise<Record<string, unknown>> {
  const metadata: Record<string, unknown> = { [SOURCE_APP_FIELD]: app };
  for (const [key, value] of Object.entries(described)) {
    metadata[key] = value;
    // The project follows the directory it was resolved from.
    if (key === "repo_root" && typeof value === "string") {
      Object.assign(metadata, await projectIdentityOf(projects, value));
    }
  }
  if (generation > 0) metadata["source_generation"] = generation;
  if (partsAfter !== undefined) metadata["parts_after"] = partsAfter;
  return metadata;
}

/** Where a turn sits in its file. A first read keys the turn's event by
 * it, so a page read again after a crash stores nothing twice. */
function turnPosition(
  path: string,
  turn: JsonlTurn<unknown>,
): (string | number)[] {
  const position = [path, turn.session_id, turn.byte_offset];
  // Parts of one record share its segment's end offset.
  if (turn.parts_after !== undefined) {
    position.push(`parts-after:${turn.parts_after}`);
  }
  return position;
}

/** A place in one file a read can resume from. */
interface Position<Open, Session> {
  offset: number;
  turn_index: number;
  raw_fallback?: JsonlRawFallback;
  open_turn?: Open;
  session: Session;
}

interface Entry<Open, Session> extends Position<Open, Session> {
  source?: JsonlCheckpointSource;
  inflight_source?: JsonlCheckpointSource;
  page_start?: Position<Open, Session>;
  last_timestamp?: string;
}

type Changed = Extract<JsonlCheckpointProofResult, { status: "changed" }>;

interface RememberedProject {
  identity: { canonical_root: string; project_key: string };
  until: number;
}

const PROJECT_IDENTITY_MS = 60_000;

/** The project of a working directory. Resolving it runs `git`, so it is
 * remembered for every session file that ran there, and only for a minute:
 * a directory can become a repository after its first turn. A root guessed
 * because git gave no answer is not remembered: the next turn asks again. */
async function projectIdentityOf(
  remembered: Map<string, RememberedProject>,
  observedRoot: string,
): Promise<RememberedProject["identity"]> {
  const known = remembered.get(observedRoot);
  if (known !== undefined && known.until > Date.now()) return known.identity;
  const resolved = await resolveRoot(observedRoot);
  const identity = {
    canonical_root: resolved.canonical_root,
    project_key: projectKeyForCanonicalRoot(resolved.canonical_root),
  };
  if (resolved.git_answered) {
    remembered.set(observedRoot, {
      identity,
      until: Date.now() + PROJECT_IDENTITY_MS,
    });
  }
  return identity;
}

/** Reads, stores and checkpoints one provider's session files.
 *
 * One pass over a file: prove the checkpoint still describes the file, and
 * if it does not, go back under a new generation; have the provider parse a
 * page; name that page in the checkpoint before storing any of it; store
 * each turn and move the checkpoint past it; move the checkpoint to the
 * page's end. A pass that dies is replayed as exactly the page it named. */
export async function startJsonlExtractor<
  Turn extends JsonlTurn<Open>,
  Open extends { at: string },
  Session extends object,
>(
  storage: Storage,
  provider: JsonlProvider<Turn, Open, Session>,
  prefix: string,
): Promise<ExtractorHandle> {
  const { app, log } = provider;
  const policy = createExtractorFilesystemPolicy({ roots: [prefix] });
  // A hot cache only. Durable progress is the checkpoint table, one file at
  // a time.
  const entries = createBoundedResourceCache<Entry<Open, Session>>();
  const projects = createBoundedResourceCache<RememberedProject>();

  function positionOf(
    at: Position<Open, Session>,
  ): Position<Open, Session> {
    return {
      offset: at.offset,
      turn_index: at.turn_index,
      session: at.session,
      ...(at.raw_fallback !== undefined
        ? { raw_fallback: at.raw_fallback }
        : {}),
      ...(at.open_turn !== undefined ? { open_turn: at.open_turn } : {}),
    };
  }

  function readPageStart(
    state: Record<string, unknown>,
  ): Position<Open, Session> | undefined {
    const raw = state["jsonl_page_start"];
    if (raw === undefined) return undefined;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new TypeError("capture checkpoint jsonl_page_start state is invalid");
    }
    const value = raw as Record<string, unknown>;
    const offset = value["offset"];
    const turnIndex = value["turn_index"];
    if (
      !Number.isSafeInteger(offset) ||
      (offset as number) < 0 ||
      !Number.isSafeInteger(turnIndex) ||
      (turnIndex as number) < -1
    ) {
      throw new TypeError("capture checkpoint jsonl_page_start state is invalid");
    }
    const pageStart: Position<Open, Session> = {
      offset: offset as number,
      turn_index: turnIndex as number,
      session: provider.readSession(value),
    };
    const rawFallback = readJsonlRawFallback(value, "raw_fallback");
    if (
      rawFallback !== undefined &&
      (rawFallback.cluster_start_offset >= pageStart.offset ||
        rawFallback.next_fragment === 0)
    ) {
      throw new TypeError(
        "capture checkpoint jsonl_page_start raw fallback is invalid",
      );
    }
    if (rawFallback !== undefined) pageStart.raw_fallback = rawFallback;
    const openTurn = readJsonlOpenTurn<Open>(value, "open_turn");
    if (openTurn !== undefined) pageStart.open_turn = openTurn;
    return pageStart;
  }

  async function load(path: string): Promise<Entry<Open, Session>> {
    const cached = entries.get(path);
    if (cached !== undefined) return cached;
    const persisted = await storage.getCaptureCheckpoint({
      extractor: app,
      resource: path,
    });
    const state = persisted?.state ?? {};
    const entry: Entry<Open, Session> = {
      offset: persisted?.position ?? 0,
      turn_index: persisted?.ordinal ?? -1,
      session: provider.readSession(state),
    };
    const lastTimestamp = state["jsonl_last_timestamp"];
    if (typeof lastTimestamp === "string") entry.last_timestamp = lastTimestamp;
    const source = readJsonlCheckpointSource(state);
    if (source !== undefined) {
      if (source.boundary_offset !== entry.offset) {
        throw new TypeError(
          "capture checkpoint jsonl_source does not match its position",
        );
      }
      entry.source = source;
    }
    const inflightSource = readJsonlCheckpointSource(
      state,
      "jsonl_inflight_source",
    );
    if (inflightSource !== undefined) entry.inflight_source = inflightSource;
    const pageStart = readPageStart(state);
    if (pageStart !== undefined) {
      if (
        source?.page_start_offset !== pageStart.offset ||
        pageStart.offset > entry.offset ||
        pageStart.turn_index > entry.turn_index ||
        (pageStart.raw_fallback !== undefined &&
          (source === undefined ||
            pageStart.raw_fallback.group_generation > source.generation))
      ) {
        throw new TypeError(
          "capture checkpoint jsonl_page_start does not match its page proof",
        );
      }
      entry.page_start = pageStart;
    }
    const rawFallback = readJsonlRawFallback(state);
    if (
      rawFallback !== undefined &&
      (rawFallback.cluster_start_offset >= entry.offset ||
        rawFallback.next_fragment === 0 ||
        source === undefined ||
        rawFallback.group_generation > source.generation)
    ) {
      throw new TypeError(
        "capture checkpoint jsonl_raw_fallback state is invalid",
      );
    }
    if (rawFallback !== undefined) entry.raw_fallback = rawFallback;
    const openTurn = readJsonlOpenTurn<Open>(state);
    if (openTurn !== undefined) entry.open_turn = openTurn;
    if (
      inflightSource !== undefined &&
      (source === undefined ||
        pageStart === undefined ||
        inflightSource.page_start_offset !== pageStart.offset ||
        inflightSource.boundary_offset !== pageStart.offset ||
        inflightSource.page_through_offset === undefined ||
        inflightSource.page_sha256 === undefined ||
        inflightSource.identity !== source.identity ||
        inflightSource.generation !== source.generation ||
        (source.page_through_offset !== undefined &&
          inflightSource.page_through_offset < source.page_through_offset))
    ) {
      throw new TypeError(
        "capture checkpoint jsonl_inflight_source state is invalid",
      );
    }
    entries.set(path, entry);
    return entry;
  }

  /** Write the checkpoint and return it as it is now cached. `pageStart` and
   * `inflight` name the page being stored, for a pass that dies in it. */
  async function save(
    path: string,
    entry: Entry<Open, Session>,
    inspection: JsonlSourceInspection,
    pageStart?: Position<Open, Session>,
    inflight?: JsonlSourceInspection,
  ): Promise<Entry<Open, Session>> {
    if (inspection.boundary_offset !== entry.offset) {
      throw new RangeError(
        "JSONL checkpoint proof offset does not match entry",
      );
    }
    const generation = entry.source?.generation ?? 0;
    const source = makeJsonlCheckpointSource(inspection, generation);
    const inflightSource =
      inflight === undefined
        ? undefined
        : makeJsonlCheckpointSource(inflight, generation);
    // Only a stored event moves this, and only a move back forgets it.
    const lastTimestamp =
      entry.last_timestamp ?? lastTimestampAt(entry.offset, entries.get(path));
    await storage.upsertCaptureCheckpoint({
      extractor: app,
      resource: path,
      position: entry.offset,
      ...(entry.turn_index >= 0 ? { ordinal: entry.turn_index } : {}),
      state: {
        jsonl_source: source,
        ...(inflightSource !== undefined
          ? { jsonl_inflight_source: inflightSource }
          : {}),
        ...entry.session,
        ...(pageStart !== undefined
          ? {
              jsonl_page_start: {
                offset: pageStart.offset,
                turn_index: pageStart.turn_index,
                ...pageStart.session,
                ...(pageStart.raw_fallback !== undefined
                  ? { raw_fallback: pageStart.raw_fallback }
                  : {}),
                ...(pageStart.open_turn !== undefined
                  ? { open_turn: pageStart.open_turn }
                  : {}),
              },
            }
          : {}),
        ...(entry.raw_fallback !== undefined
          ? { jsonl_raw_fallback: entry.raw_fallback }
          : {}),
        ...(entry.open_turn !== undefined
          ? { jsonl_open_turn: entry.open_turn }
          : {}),
        ...(lastTimestamp !== undefined
          ? { jsonl_last_timestamp: lastTimestamp }
          : {}),
      },
      updated_at: new Date().toISOString(),
    });
    const cached: Entry<Open, Session> = { ...entry, source };
    if (lastTimestamp !== undefined) cached.last_timestamp = lastTimestamp;
    if (pageStart !== undefined) cached.page_start = pageStart;
    else delete cached.page_start;
    if (inflightSource !== undefined) cached.inflight_source = inflightSource;
    else delete cached.inflight_source;
    entries.set(path, cached);
    return cached;
  }

  function prove(
    path: string,
    entry: Entry<Open, Session>,
  ): Promise<JsonlCheckpointProofResult> {
    return inspectJsonlCheckpointProof(
      path,
      entry.offset,
      entry.source,
      entry.inflight_source,
    );
  }

  /** The file no longer matches `entry`. Go back only as far as the change
   * reaches: to the entry's own offset, to the start of its page, or to
   * zero. The new generation is saved before anything is stored under it,
   * so an interrupted re-read is replayed as the same re-read. */
  async function rewind(
    path: string,
    entry: Entry<Open, Session>,
    proof: Changed,
  ): Promise<{
    entry: Entry<Open, Session>;
    inspection: JsonlSourceInspection;
    generation: number;
  }> {
    const pageStart =
      !proof.retry_at_durable_boundary &&
      proof.discontinuity === "page_rewritten" &&
      entry.page_start !== undefined &&
      proof.inspection.size >= entry.page_start.offset
        ? entry.page_start
        : undefined;
    const to = proof.retry_at_durable_boundary ? entry : pageStart;
    const offset = to?.offset ?? 0;
    const inspection = proof.retry_at_durable_boundary
      ? proof.inspection
      : await inspectJsonlSource(path, offset);
    const generation = (entry.source?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation)) {
      throw new RangeError(
        "JSONL source generation exceeds safe integer range",
      );
    }
    const saved = await save(
      path,
      {
        offset,
        turn_index: to?.turn_index ?? entry.turn_index,
        session: to?.session ?? provider.readSession({}),
        ...(to?.raw_fallback !== undefined
          ? { raw_fallback: to.raw_fallback }
          : {}),
        ...(to?.open_turn !== undefined ? { open_turn: to.open_turn } : {}),
        source: makeJsonlCheckpointSource(inspection, generation),
      },
      inspection,
    );
    return { entry: saved, inspection, generation };
  }

  /** Resolves true when it replayed an interrupted page, which ends where
   * that page did and not where the file does. */
  async function pass(path: string): Promise<boolean> {
    let cur = await load(path);
    const resumeProof = await prove(path, cur);
    if (resumeProof.status === "unstable") {
      throw new JsonlSourceChangedError(path);
    }
    let sourceAtResume = resumeProof.inspection;
    if (resumeProof.status === "changed") {
      const reset = await rewind(path, cur, resumeProof);
      log.warn("jsonl_source_reset", {
        path,
        classification: resumeProof.discontinuity,
        previous_offset: cur.offset,
        current_size: reset.inspection.size,
        reset_offset: reset.entry.offset,
        generation: reset.generation,
        durable_boundary: resumeProof.retry_at_durable_boundary,
      });
      cur = reset.entry;
      sourceAtResume = reset.inspection;
    }
    // A checkpoint that still names an inflight page was interrupted while
    // storing it; replay that exact page so every segment gets its old key.
    const inflightThrough = cur.inflight_source?.page_through_offset;
    const replayThrough =
      inflightThrough !== undefined && inflightThrough > cur.offset
        ? inflightThrough
        : undefined;
    const page = await provider.parse(path, {
      offset: cur.offset,
      session: cur.session,
      ...(cur.page_start !== undefined
        ? { rewindSession: cur.page_start.session }
        : {}),
      ...(cur.open_turn !== undefined ? { open: cur.open_turn } : {}),
      ...(replayThrough !== undefined ? { replayThrough } : {}),
      ...(cur.raw_fallback !== undefined ? { inRawRecord: true } : {}),
    });
    const sessions = page.sessions;
    if (sessions !== undefined) {
      cur = { ...cur, session: sessions.start };
      if (cur.page_start !== undefined && sessions.rewind !== undefined) {
        cur.page_start = { ...cur.page_start, session: sessions.rewind };
      }
    }
    // The checkpoint as last written. A save can commit and the check after
    // it still reject, so recovery starts from here and not from `cur`.
    let durable = cur;
    try {
      await assertJsonlSourceSnapshotCurrent(path, sourceAtResume);
      const snapshot = page.readSnapshot;
      const pageStart = snapshot === undefined ? cur.page_start : positionOf(cur);
      const generation = cur.source?.generation ?? 0;
      let nextTurnIndex = cur.turn_index + 1;
      if (snapshot !== undefined) {
        const inflight = snapshot.sourceAt(cur.offset, snapshot.through_offset);
        await assertJsonlReadSnapshotCurrent(path, snapshot);
        await withJsonlReadSnapshot(path, snapshot, async () => {
          durable = await save(
            path,
            cur,
            snapshot.sourceAt(cur.offset),
            pageStart,
            inflight,
          );
        });
        if (page.rawRecord !== undefined) {
          await storeOversizedRecordPage({
            path,
            snapshot,
            record: page.rawRecord,
            fallback: cur.raw_fallback,
            generation,
            namespace: app,
            extractor: provider.dedupePrefix,
            storage,
            policy,
            log,
            save: async (inspection, fallback) => {
              const entry = { ...cur, offset: inspection.boundary_offset };
              if (fallback !== undefined) entry.raw_fallback = fallback;
              else delete entry.raw_fallback;
              durable = await save(path, entry, inspection, pageStart);
            },
          });
          return replayThrough !== undefined;
        }
        let lastTimestamp = cur.last_timestamp;
        for (const [index, turn] of page.turns.entries()) {
          const turnSnapshot = snapshot.rangeAt(
            snapshot.first_offset,
            turn.byte_offset,
          );
          const metadata = await turnMetadata(
            app,
            await provider.metadata(turn, nextTurnIndex),
            projects,
            generation,
            turn.parts_after,
          );
          log.info("candidate", {
            session_id: turn.session_id,
            turn_index: nextTurnIndex,
          });
          const previousTimestamp = lastTimestamp;
          const { result, timestamp } = await withJsonlReadSnapshot(
            path,
            turnSnapshot,
            () =>
              storeJsonlTurn({
                extractor: provider.dedupePrefix,
                position: turnPosition(path, turn),
                generation,
                candidate: {
                  source: `fs:${path}`,
                  timestamp: turn.timestamp,
                  content: `USER: ${turn.user_message}\n\nASSISTANT: ${turn.assistant_message}`,
                  metadata,
                },
                previousTimestamp,
                storage,
                policy,
              }),
          );
          lastTimestamp = timestamp;
          if (result.accepted) {
            nextTurnIndex += 1;
          } else {
            log.warn("candidate_rejected", { reason: result.reason, path });
          }
          // Checkpoint each processed turn so a mid-batch failure resumes
          // after durable work. A segment is durable once its last part is.
          if (turn.parts_after !== undefined) continue;
          const checkpoint: Entry<Open, Session> = {
            offset: turn.byte_offset,
            turn_index: nextTurnIndex - 1,
            session: sessions?.turns[index] ?? cur.session,
            ...(cur.source !== undefined ? { source: cur.source } : {}),
            ...(lastTimestamp !== undefined
              ? { last_timestamp: lastTimestamp }
              : {}),
            ...(turn.open !== undefined ? { open_turn: turn.open } : {}),
          };
          await withJsonlReadSnapshot(path, turnSnapshot, async () => {
            durable = await save(
              path,
              checkpoint,
              snapshot.sourceAt(turn.byte_offset),
              pageStart,
              inflight,
            );
          });
        }
      }
      const pageEnd: Entry<Open, Session> = {
        offset: page.newOffset,
        turn_index: nextTurnIndex - 1,
        session: sessions?.end ?? cur.session,
        ...(cur.source !== undefined ? { source: cur.source } : {}),
        ...(cur.raw_fallback !== undefined
          ? { raw_fallback: cur.raw_fallback }
          : {}),
        ...(page.open !== undefined ? { open_turn: page.open } : {}),
      };
      await assertJsonlSourceSnapshotCurrent(path, sourceAtResume);
      if (snapshot === undefined) {
        durable = await save(path, pageEnd, sourceAtResume, pageStart);
      } else {
        await withJsonlReadSnapshot(path, snapshot, async () => {
          durable = await save(
            path,
            pageEnd,
            snapshot.sourceAt(page.newOffset),
            pageStart,
          );
        });
      }
      await assertJsonlSourceSnapshotCurrent(path, sourceAtResume);
      return replayThrough !== undefined;
    } catch (err) {
      if (!(err instanceof JsonlSourceChangedError)) throw err;
      // A settled append beyond the page is current, while a proof that raced
      // a writer is unstable. Neither may change the generation or the
      // checkpoint; the serialized queue retries under the existing key.
      const recoveryProof = await prove(path, durable);
      if (recoveryProof.status !== "changed") throw err;
      const retry = await rewind(path, durable, recoveryProof);
      log.warn("jsonl_read_retry", {
        path,
        retry_offset: retry.entry.offset,
        generation: retry.generation,
        classification: recoveryProof.discontinuity,
        durable_boundary: recoveryProof.retry_at_durable_boundary,
      });
      throw err;
    }
  }

  const handle = await wireJsonlExtractor({
    prefix,
    offsetMap: entries,
    handle: pass,
    getPersistedOffset: async (path) => (await load(path)).offset,
    isCheckpointCurrent: async (path) => {
      const entry = await load(path);
      if (entry.source === undefined) return false;
      return (await prove(path, entry)).status === "current";
    },
    log,
  });
  log.info("started", { prefix });
  return {
    ...handle,
    stop: async () => {
      await handle.stop();
      log.info("stopped", {});
    },
  };
}
