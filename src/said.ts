import { createHash } from "node:crypto";
import { scrubOriginUrlCredentials } from "./capture/git-state.js";
import { SOURCE_APP_FIELD } from "./source-app.js";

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

/** A row shortened to fit the storage budget carries capture's key of the
 *  whole turn, and is compared by that key however much it was shortened by. */
function keyOfWholeTurn(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const whole = metadata?.["unshortened_digest"];
  return typeof whole === "string" ? whole : undefined;
}

/** A session's git remote as it is stored today. A row stored before the
 *  credential in a remote was scrubbed still says what the turn read again
 *  says. */
function remoteScrubbed(git: unknown): unknown {
  if (typeof git !== "object" || git === null || Array.isArray(git)) return git;
  const { origin_url: stored, ...rest } = git as Record<string, unknown>;
  if (typeof stored !== "string") return git;
  const remote = scrubOriginUrlCredentials(stored);
  return remote === undefined ? rest : { ...rest, origin_url: remote };
}

/** Capture's question: is everything I would store equal to what is stored? */
export function saidKey(event: {
  content: string;
  metadata?: Record<string, unknown>;
}): string {
  const whole = keyOfWholeTurn(event.metadata);
  if (whole !== undefined) return whole;
  const said = Object.entries(event.metadata ?? {})
    .filter(([key]) => !NOT_COMPARED.has(key))
    .map(([key, value]) => [key, key === "git" ? remoteScrubbed(value) : value]);
  return createHash("sha256")
    .update(
      JSON.stringify([event.content, inKeyOrder(Object.fromEntries(said))]),
    )
    .digest()
    .subarray(0, 12)
    .toString("base64");
}

/** A reader's question: are two rows at one place the same version of the
 *  turn, in its text, tool calls and thinking? */
export function versionKey(event: {
  content: string;
  metadata?: Record<string, unknown>;
}): string {
  const meta = event.metadata;
  return (
    keyOfWholeTurn(meta) ??
    createHash("sha256")
      .update(
        JSON.stringify([
          event.content,
          meta?.["tool_calls"] ?? null,
          meta?.["thinking"] ?? null,
        ]),
        "utf8",
      )
      .digest("hex")
  );
}
