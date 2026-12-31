// Timestamp inputs must carry an explicit UTC offset; an offset-less string parses as
// local time.

import { z } from 'zod';

export const ISO8601_TZ_REQUIRED_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;

/** Longer than any instant needs, and well inside what storage reads. */
const MAX_TIMESTAMP_CHARS = 64;

/** Accepted means the query can read it: the shape alone admits an hour 25
 * and a fraction of any length. */
function isReadableWithOffset(value: string): boolean {
  return (
    value.length <= MAX_TIMESTAMP_CHARS &&
    ISO8601_TZ_REQUIRED_RE.test(value) &&
    !Number.isNaN(Date.parse(value))
  );
}

export const isoStringWithOffset = z
  .string()
  .regex(ISO8601_TZ_REQUIRED_RE)
  .refine(isReadableWithOffset, {
    message:
      'expected ISO 8601 timestamp with an explicit offset like 2026-04-30T12:00:00.000Z or 2026-04-30T05:00:00-07:00',
  });

/** The same rule for in-process and service callers, which bypass the schema. */
export function assertIsoWithOffset(tool: string, field: string, value: string | undefined): void {
  if (value !== undefined && !isReadableWithOffset(value)) {
    throw new Error(
      `${tool}: ${field} must be a valid ISO 8601 timestamp with an explicit offset (Z or ±HH:MM)`,
    );
  }
}
