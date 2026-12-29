// Projects `metadata.tool_calls` to its ordered tool-name list plus a per-name count.

interface ToolCallLike {
  name: string;
}

function isToolCallLike(v: unknown): v is ToolCallLike {
  return (
    typeof v === 'object' &&
    v !== null &&
    'name' in v &&
    typeof (v as { name: unknown }).name === 'string'
  );
}

export interface ToolCallsTrajectoryProjection {
  /** Tool names in call order. */
  trajectory: string[];
  /** Count by tool name. */
  by_name: Record<string, number>;
  /** Original serialized size minus projected serialized size. */
  bytes_elided: number;
  original_count: number;
}

/** Returns null when the value is not an array of name-bearing entries; the caller
 *  falls back to the per-key cap. */
export function projectToolCallsTrajectory(
  value: unknown,
): ToolCallsTrajectoryProjection | null {
  if (!Array.isArray(value)) return null;
  if (value.length === 0) {
    return { trajectory: [], by_name: {}, bytes_elided: 0, original_count: 0 };
  }
  // Any entry without a name disqualifies the whole value: no partial trajectories.
  if (!value.every(isToolCallLike)) return null;

  const trajectory = value.map((tc) => tc.name);
  const by_name: Record<string, number> = {};
  for (const name of trajectory) {
    by_name[name] = (by_name[name] ?? 0) + 1;
  }
  const original_size = JSON.stringify(value).length;
  const projected_size = JSON.stringify(trajectory).length;
  return {
    trajectory,
    by_name,
    bytes_elided: original_size - projected_size,
    original_count: value.length,
  };
}
