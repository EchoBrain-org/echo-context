// Wire-shape caps shared by the MCP retrieval tools and the cluster engine.

/** Ceiling on the UTF-8 bytes of every tool result's JSON. Overflow continues through
 *  the tool's cursor. */
export const RESULT_BYTE_CEILING = 80_000;

export const WIRE_SHAPE_CAPS = {
  /** Minimal-mode `action.input` / `action.output` budget in the cluster engine. */
  minimal_action: 500,
} as const;
