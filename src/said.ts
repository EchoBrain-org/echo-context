import { createHash } from "node:crypto";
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

/** What a stored row says of a turn: its text and all of its metadata that
 *  comes from the turn itself. Capture stores a turn again only when this
 *  differs, and a reader tells two rows at one place apart by it. A row
 *  shortened to fit the storage budget carries the key of the whole turn, so
 *  the turn read again matches it however much it is shortened by. */
export function saidKey(event: {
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
