// Wire-shape projection for the atom-shape tools (search_memories, get_atoms).

import type { CaptureEvent } from '../../storage/interface.js';
import { jsonByteLength } from './bytes.js';
import { clipJsonString, fitMetadata } from './clip.js';

export interface ProjectedMatch {
  id: string;
  source: string;
  timestamp: string;
  /** Whole unless the atom cannot fit a result by itself; then head + marker + tail. */
  content: string;
  bytes_elided?: number;
  /** Whole unless the atom cannot fit a result by itself; then its largest values are
   *  replaced by `{__elided: true, original_size: N}`. */
  metadata?: Record<string, unknown>;
  metadata_bytes_elided?: number;
  /** Always present, possibly empty. `content` and `metadata` name a clipped field. */
  truncations: string[];
}

/** Projects a storage row onto the wire shape. `room` is the serialized JSON bytes the
 *  atom's content and metadata may use together, for a caller that must return an atom
 *  larger than its result; without it both come back as stored. */
export function projectMatch(e: CaptureEvent, room?: number): ProjectedMatch {
  const m: ProjectedMatch = {
    id: e.id,
    source: e.source,
    timestamp: e.timestamp,
    content: e.content,
    truncations: [],
  };
  if (e.metadata !== undefined) m.metadata = e.metadata;
  if (room === undefined) return m;

  const metadata = e.metadata === undefined ? undefined : fitMetadata(e.metadata, room);
  const content = clipJsonString(
    e.content,
    room - (metadata === undefined ? 0 : jsonByteLength(metadata.metadata)),
  );
  if (content.bytes_elided > 0) {
    m.content = content.value;
    m.bytes_elided = content.bytes_elided;
    m.truncations.push('content');
  }
  if (metadata !== undefined && metadata.bytes_elided > 0) {
    m.metadata = metadata.metadata;
    m.metadata_bytes_elided = metadata.bytes_elided;
    m.truncations.push('metadata');
  }
  return m;
}

/** A longer string is text a row carries, not something that identifies it. */
export const IDENTIFYING_VALUE_MAX_CHARS = 256;

/** The fields of a row's metadata that tell which row it is: its short scalar values
 *  (ids, paths, times, flags). `omitted` names the others: lists, nested records and
 *  long text, such as tool calls and thinking. */
export function identifyingMetadata(metadata: Record<string, unknown>): {
  metadata: Record<string, unknown>;
  omitted: string[];
} {
  const identifying: Record<string, unknown> = {};
  const omitted: string[] = [];
  for (const [key, value] of Object.entries(metadata)) {
    const scalar =
      value === null ||
      typeof value === 'number' ||
      typeof value === 'boolean' ||
      (typeof value === 'string' && value.length <= IDENTIFYING_VALUE_MAX_CHARS);
    if (scalar) identifying[key] = value;
    else omitted.push(key);
  }
  return { metadata: identifying, omitted };
}
