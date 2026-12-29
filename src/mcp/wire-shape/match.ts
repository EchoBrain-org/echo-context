// Wire-shape projection for the atom-shape tools (search_memories, get_atoms).

import type { CaptureEvent } from '../../storage/interface.js';
import { WIRE_SHAPE_CAPS } from './caps.js';
import { clipJsonString, clipMetadataValues } from './clip.js';
import { projectToolCallsTrajectory } from './tool-calls.js';

export interface ProjectedMatch {
  id: string;
  source: string;
  timestamp: string;
  /** Whole unless it alone exceeds the content budget; then head + marker + tail. */
  content: string;
  bytes_elided?: number;
  /** A value over `WIRE_SHAPE_CAPS.metadata_value` is replaced by
   *  `{__elided: true, original_size: N}`. `tool_calls` is instead projected to its name
   *  trajectory, with a sibling `tool_calls_by_name` count map. */
  metadata?: Record<string, unknown>;
  /** Bytes dropped by elision placeholders and by projections. */
  metadata_bytes_elided?: number;
  /** Keys whose value was replaced by the elision placeholder. */
  metadata_keys_elided?: string[];
  /** Count only: names are not enumerated, so the signal stays bounded. */
  metadata_keys_omitted?: number;
  /** Keys whose value was reshaped to a smaller representation. The projected value is
   *  real data, not a placeholder. */
  metadata_keys_projected?: string[];
  /** Always present, possibly empty. Entries:
   *    - `source`: the source descriptor was clipped.
   *    - `content`: the content was clipped.
   *    - `metadata.<key>`: the value was replaced by an elision placeholder (lossy).
   *    - `metadata.<key>:projected`: the value was reshaped by a projector, not clipped. */
  truncations: string[];
}

/** Projects a storage row onto the wire shape. `contentBudget` is for a caller that
 *  knows how much of the result one atom may use. */
export function projectMatch(
  e: CaptureEvent,
  contentBudget: number = WIRE_SHAPE_CAPS.match_content,
): ProjectedMatch {
  const source = clipJsonString(e.source, WIRE_SHAPE_CAPS.match_source).value;
  const content = clipJsonString(e.content, contentBudget);
  const truncations: string[] = [];
  const m: ProjectedMatch = {
    id: e.id,
    source,
    timestamp: e.timestamp,
    content: content.value,
    truncations,
  };
  if (source !== e.source) truncations.push('source');
  if (content.bytes_elided > 0) {
    m.bytes_elided = content.bytes_elided;
    truncations.push('content');
  }
  if (e.metadata !== undefined) {
    // Projections run before the per-key cap so the cap sees the reshaped value.
    const preprocessed: Record<string, unknown> = { ...e.metadata };
    let projectedBytes = 0;
    const projectedKeys: string[] = [];

    const tcRaw = preprocessed['tool_calls'];
    if (tcRaw !== undefined) {
      const tcProj = projectToolCallsTrajectory(tcRaw);
      if (tcProj !== null && tcProj.bytes_elided > 0) {
        preprocessed['tool_calls'] = tcProj.trajectory;
        if (Object.keys(tcProj.by_name).length > 0) {
          preprocessed['tool_calls_by_name'] = tcProj.by_name;
        }
        projectedBytes += tcProj.bytes_elided;
        projectedKeys.push('tool_calls');
      }
    }

    const md = clipMetadataValues(
      preprocessed,
      WIRE_SHAPE_CAPS.metadata_value,
      WIRE_SHAPE_CAPS.metadata_total,
      WIRE_SHAPE_CAPS.metadata_keys,
    );
    m.metadata = md.metadata;

    const totalElided = projectedBytes + md.bytes_elided;
    if (totalElided > 0) m.metadata_bytes_elided = totalElided;
    if (md.keys_elided.length > 0) m.metadata_keys_elided = md.keys_elided;
    if (md.keys_omitted > 0) m.metadata_keys_omitted = md.keys_omitted;
    const retainedProjectedKeys = projectedKeys.filter((key) =>
      Object.prototype.hasOwnProperty.call(md.metadata, key),
    );
    if (retainedProjectedKeys.length > 0) m.metadata_keys_projected = retainedProjectedKeys;

    for (const k of md.keys_elided) truncations.push(`metadata.${k}`);
    if (md.keys_omitted > 0) truncations.push('metadata');
    for (const k of retainedProjectedKeys) truncations.push(`metadata.${k}:projected`);
  }
  return m;
}
