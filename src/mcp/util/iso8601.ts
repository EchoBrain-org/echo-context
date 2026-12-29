// Timestamp inputs must carry an explicit UTC offset; an offset-less string parses as
// local time.

import { z } from 'zod';

// Accepts all four legal ISO 8601 offset forms: Z, ±HH:MM, ±HHMM, ±HH.
export const ISO8601_TZ_REQUIRED_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;

export const isoStringWithOffset = z
  .string()
  .regex(
    ISO8601_TZ_REQUIRED_RE,
    'expected ISO 8601 timestamp with an explicit offset like 2026-04-30T12:00:00.000Z or 2026-04-30T05:00:00-07:00',
  );

/** The same rule for in-process and service callers, which bypass the schema. */
export function assertIsoWithOffset(tool: string, field: string, value: string | undefined): void {
  if (value !== undefined && !ISO8601_TZ_REQUIRED_RE.test(value)) {
    throw new Error(
      `${tool}: ${field} must be a valid ISO 8601 timestamp with an explicit offset (Z or ±HH:MM)`,
    );
  }
}
