export interface ToolCall {
  name: string;
  args?: string;
  args_truncated?: boolean;
  output?: string;
  output_truncated?: boolean;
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

const ARGS_LIMIT = 2_000;
const OUTPUT_LIMIT = 4_000;
const THINKING_LIMIT = 8_000;

export function truncate(s: string, limit: number): { value: string; truncated: boolean } {
  if (s.length <= limit) return { value: s, truncated: false };
  const dropped = s.length - limit;
  return {
    value: s.slice(0, limit) + `\n[…truncated; ${dropped} chars dropped]`,
    truncated: true,
  };
}

export function truncateArgs(s: string): { value: string; truncated: boolean } {
  return truncate(s, ARGS_LIMIT);
}

export function truncateOutput(s: string): { value: string; truncated: boolean } {
  return truncate(s, OUTPUT_LIMIT);
}

export function truncateThinking(s: string): { value: string; truncated: boolean } {
  return truncate(s, THINKING_LIMIT);
}

export const MAX_TOOL_CALLS_PER_TURN = 50;

// Bounded so a segment's whole metadata fits in what storage has left once
// the text budget is spent.
const NAME_LIMIT = 200;
const FILE_PATH_LIMIT = 1_024;
export const MAX_FILES_PER_TURN = 100;

export function boundFiles(files: string[]): string[] {
  return [...new Set(files)]
    .filter((file) => file.length <= FILE_PATH_LIMIT)
    .slice(0, MAX_FILES_PER_TURN);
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
  const tc: ToolCall = { name: truncate(opts.name, NAME_LIMIT).value };
  if (opts.call_id !== undefined)
    tc.call_id = truncate(opts.call_id, NAME_LIMIT).value;
  if (opts.argsRaw !== undefined) {
    const t = truncateArgs(opts.argsRaw);
    tc.args = t.value;
    if (t.truncated) tc.args_truncated = true;
  }
  if (opts.outputRaw !== undefined) {
    const t = truncateOutput(opts.outputRaw);
    tc.output = t.value;
    if (t.truncated) tc.output_truncated = true;
  }
  if (opts.is_error === true) tc.is_error = true;
  return tc;
}
