// Wire-shape caps shared by the MCP retrieval tools and the cluster engine.

/** Ceiling on the UTF-8 bytes of every tool result's JSON. Overflow continues through
 *  the tool's cursor. */
export const RESULT_BYTE_CEILING = 80_000;

export const WIRE_SHAPE_CAPS = {
  /** Serialized JSON budget for a stored source descriptor. */
  match_source: 1_024,

  /** Serialized JSON budget for one atom's `content`. Only a turn that cannot fit a page
   *  by itself is clipped. */
  match_content: 64_000,

  /** Per-metadata-value budget. */
  metadata_value: 1_000,

  /** Total serialized metadata, and key count, retained on one projected atom. */
  metadata_total: 4_000,
  metadata_keys: 32,

  /** Minimal-mode `action.input` / `action.output` budget in the cluster engine. */
  minimal_action: 500,
} as const;
