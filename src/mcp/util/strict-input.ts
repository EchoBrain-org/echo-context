// Strict input schemas for the MCP tools: unknown top-level keys are rejected instead of
// silently stripped, and the published schema carries `additionalProperties: false`.

import { z } from 'zod';

export interface StrictInputOptions {
  /** Message for a specific unknown key, replacing the generic one. */
  keyGuidance?: Record<string, string>;
  /** Extra JSON-Schema keywords merged into the published schema; parsing is unaffected. */
  jsonSchemaExtras?: Record<string, unknown>;
}

export function strictInputSchema<Shape extends z.ZodRawShape>(
  tool: string,
  shape: Shape,
  options: StrictInputOptions = {},
) {
  const schema = z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== 'unrecognized_keys') return undefined;
      for (const key of issue.keys) {
        const guidance = options.keyGuidance?.[key];
        if (guidance !== undefined) return guidance;
      }
      const keys = issue.keys.map((key) => `\`${key}\``).join(', ');
      return `${tool}: unknown input key(s) ${keys} — unknown keys are rejected, not ignored`;
    },
  });
  return options.jsonSchemaExtras !== undefined
    ? schema.meta(options.jsonSchemaExtras)
    : schema;
}
