// Declarative caps for every wire-shape decision across the MCP retrieval
// tools and the cluster engine.
// Single source of truth — every retrieval tool that surfaces atoms over the
// wire imports from here.

/** Hard ceiling on the UTF-8 bytes of every tool result's JSON. Overflow
 *  continues through the tool's cursor. Kept below the largest result a
 *  current client was observed to inline (86,857 bytes). */
export const RESULT_BYTE_CEILING = 80_000;

export const WIRE_SHAPE_CAPS = {
  /** Serialized JSON budget for a stored source descriptor. Escape-heavy
   * filesystem paths can cost several times their raw UTF-8 size and must not
   * make a single otherwise valid atom unpageable. */
  match_source: 1_024,

  /** Serialized JSON budget for one atom's `content`. Turns are returned
   *  whole; only a turn that could not fit a page by itself (this budget plus
   *  the bounded source, metadata and envelope) is clipped. */
  match_content: 64_000,

  /** Per-metadata-VALUE clip (search_memories, get_atoms). Surfaced by
   *  Bug A2 (2026-05-08 16:14 PDT) — codex extractor stores raw tool_calls
   *  payloads in metadata at 120-130KB per atom, so Bug A1's content cap
   *  alone left envelopes at 305k. Capping per-key (not per total
   *  metadata) lets small structured fields (git_state, session_id,
   *  byte_offset) pass through verbatim while large variadic ones
   *  (tool_calls, files_referenced, thinking) get clipped. */
  metadata_value: 1_000,

  /** Total serialized metadata retained on one projected atom. Per-value
   *  clipping alone is insufficient when an adapter emits thousands of
   *  individually-small keys. The key count is bounded independently so
   *  object traversal and trust-signal arrays stay predictable. */
  metadata_total: 4_000,
  metadata_keys: 32,

  /** Minimal-mode `action.input` / `action.output` clip in the cluster
   *  engine (`MINIMAL_CONTENT_CAP`). */
  minimal_action: 500,
} as const;
