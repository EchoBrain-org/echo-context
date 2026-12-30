import {
  eventStoredBytes,
  STORAGE_DESCRIPTOR_ID_BYTES,
  STORAGE_DESCRIPTOR_TIMESTAMP_BYTES,
  STORAGE_PAYLOAD_PAGE_BYTES,
} from "../../storage/budgets.js";

export interface ToolCall {
  name: string;
  args?: string;
  output?: string;
  /** True iff the tool reported failure (CC `is_error`, Codex non-zero exit). */
  is_error?: boolean;
  /** Tool-call linkage id from the JSONL (CC `tool_use.id`, Codex
   * `function_call.call_id`). */
  call_id?: string;
}

export interface GitState {
  head_sha?: string;
  /** Branch ref name (`HEAD` if detached). */
  branch?: string;
  /** Origin URL with userinfo stripped. */
  origin_url?: string;
  dirty_count?: number;
  /** When ECHO sampled `git`. May be later than the turn timestamp for
   * boot-scanned turns. */
  captured_at: string;
  /** True iff `captured_at - turn_timestamp` was within the freshness window. */
  fresh: boolean;
}

/** Unanswered tool calls a checkpoint carries from one segment of a turn to
 * the next; checkpoint state has its own byte budget. */
export const MAX_CARRIED_TOOL_CALLS = 50;

/** Room for the note that marks a shortened value. */
const FIT_SLACK = 64;

/** Storage rejects an event over its byte budget, and the extractor would
 * then re-read the same turn forever. Only then is the longest of the
 * event's tool args, tool outputs and thinking shortened until it fits.
 * Returns whether anything was shortened. */
export function fitEventBudget(event: {
  source: string;
  content: string;
  metadata: Record<string, unknown>;
}): boolean {
  const { metadata } = event;
  const calls = (metadata["tool_calls"] as ToolCall[] | undefined) ?? [];
  for (let shortened = false; ; shortened = true) {
    const over =
      eventStoredBytes({
        id: "",
        source: event.source,
        timestamp: "",
        content: event.content,
        metadataJson: JSON.stringify(metadata),
        embeddingBytes: 0,
      }) +
      STORAGE_DESCRIPTOR_ID_BYTES +
      STORAGE_DESCRIPTOR_TIMESTAMP_BYTES -
      STORAGE_PAYLOAD_PAGE_BYTES;
    if (over <= 0) return shortened;
    let longest =
      typeof metadata["thinking"] === "string" ? metadata["thinking"] : "";
    let shorten = (value: string): void => {
      metadata["thinking"] = value;
    };
    for (const call of calls) {
      for (const key of ["args", "output"] as const) {
        const value = call[key];
        if (value === undefined || value.length <= longest.length) continue;
        longest = value;
        shorten = (next) => {
          call[key] = next;
        };
      }
    }
    if (longest.length <= FIT_SLACK) return shortened;
    const stored = (chars: number): number =>
      Buffer.byteLength(JSON.stringify(longest.slice(0, chars)));
    const room = stored(longest.length) - over - FIT_SLACK;
    let kept = 0;
    let most = longest.length;
    while (kept < most) {
      const mid = Math.ceil((kept + most) / 2);
      if (stored(mid) <= room) kept = mid;
      else most = mid - 1;
    }
    shorten(
      `${longest.slice(0, kept)}\n[…truncated; ${longest.length - kept} chars dropped]`,
    );
  }
}

/** Tool-input keys whose values are file paths. */
export const FILE_INPUT_KEYS = ['file_path', 'path', 'notebook_path'] as const;

export const FILE_INPUT_REGEX = new RegExp(
  `"(?:${FILE_INPUT_KEYS.join('|')})"\\s*:\\s*"([^"]+)"`,
  'g',
);

export function buildToolCall(opts: {
  name: string;
  call_id?: string;
  argsRaw?: string;
  outputRaw?: string;
  is_error?: boolean;
}): ToolCall {
  const tc: ToolCall = { name: opts.name };
  if (opts.call_id !== undefined) tc.call_id = opts.call_id;
  if (opts.argsRaw !== undefined) tc.args = opts.argsRaw;
  if (opts.outputRaw !== undefined) tc.output = opts.outputRaw;
  if (opts.is_error === true) tc.is_error = true;
  return tc;
}
