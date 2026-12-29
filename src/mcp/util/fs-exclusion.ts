// Excludes migrated raw filesystem notifications (`metadata.surface === 'fs'`) from retrieval.

import type { QueryFilter } from '../../storage/interface.js';

export const EXCLUDE_FS_SURFACE: readonly ['fs'] = ['fs'] as const;

export function withFsExclusion<F extends Omit<QueryFilter, 'exclude_metadata_surface'>>(
  filter: F,
): F & { exclude_metadata_surface: string[] } {
  return { ...filter, exclude_metadata_surface: [...EXCLUDE_FS_SURFACE] };
}
