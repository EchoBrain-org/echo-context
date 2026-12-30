// Composite {timestamp, id} cursor helpers shared by the paginating MCP tools.

import type { CaptureEvent } from '../../storage/interface.js';

export interface DecodedCursor {
  timestamp: string;
  id: string;
}

export type BeforeFilter = DecodedCursor;

export class CursorDecodeError extends Error {
  constructor(reason: string) {
    super(`malformed cursor: ${reason}; pass back the prior call's next_cursor verbatim`);
    this.name = 'CursorDecodeError';
  }
}

export function encodeCursor(c: DecodedCursor): string {
  return Buffer.from(JSON.stringify(c)).toString('base64');
}

export function decodeCursor(raw: string): DecodedCursor {
  let json: string;
  try {
    json = Buffer.from(raw, 'base64').toString('utf8');
  } catch {
    throw new CursorDecodeError('not valid base64');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new CursorDecodeError('decoded value is not JSON');
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new CursorDecodeError('decoded JSON is not an object');
  }
  const obj = parsed as { timestamp?: unknown; id?: unknown };
  if (typeof obj.timestamp !== 'string') {
    throw new CursorDecodeError('missing or non-string `timestamp` field');
  }
  if (typeof obj.id !== 'string') {
    throw new CursorDecodeError('missing or non-string `id` field');
  }
  return { timestamp: obj.timestamp, id: obj.id };
}

/** Slices an overfetched (limit + 1) list; next_cursor comes from the last kept row. */
export function emitCursor(
  rows: CaptureEvent[],
  limitApplied: number,
): { kept: CaptureEvent[]; next_cursor: string | null } {
  if (rows.length > limitApplied) {
    const kept = rows.slice(0, limitApplied);
    const last = kept[kept.length - 1]!;
    return { kept, next_cursor: encodeCursor({ timestamp: last.timestamp, id: last.id }) };
  }
  return { kept: rows, next_cursor: null };
}
