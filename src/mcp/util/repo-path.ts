// Shared `repo_path` validation and resolution for the retrieval tools.

import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, normalize as pathNormalize } from 'node:path';
import {
  projectKeyForCanonicalRoot,
  resolveCanonicalRoot,
} from '../../project-identity.js';
import { normalizeLegacyProjectRoots } from '../../storage/project-filter.js';

/** Normalize a repository path without touching the filesystem or resolving
 * symlinks. */
export function normaliseRepoPath(p: string): string {
  const normalized = pathNormalize(p);
  if (
    normalized.length > 1 &&
    (normalized.endsWith('/') || normalized.endsWith('\\'))
  ) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export interface ResolvedRepoPath {
  normalized_path: string;
  project_key: string;
  /** Bounded storage-only aliases for pre-project-key repo_root/source rows. */
  legacy_project_roots: readonly string[];
}

/** Resolves an existing project path the way capture does. A path that does not exist
 * keeps its structural key instead of failing. */
export async function resolveRepoPath(p: string): Promise<ResolvedRepoPath> {
  const normalizedPath = normaliseRepoPath(p);
  let canonicalRoot = normalizedPath;
  try {
    const pathStat = await stat(normalizedPath);
    if (pathStat.isDirectory()) {
      canonicalRoot = await resolveCanonicalRoot(normalizedPath);
    }
  } catch {
    // Missing path: keep the structural identity.
  }
  let casePreservedRoot = canonicalRoot;
  try {
    // canonicalRoot case-folds on case-insensitive filesystems; realpath recovers the
    // stored spelling.
    casePreservedRoot = normaliseRepoPath(await realpath(canonicalRoot));
  } catch {
    // Missing/offline paths retain their structural canonical identity.
  }
  const projectKey = projectKeyForCanonicalRoot(canonicalRoot);
  return {
    normalized_path: normalizedPath,
    project_key: projectKey,
    legacy_project_roots: normalizeLegacyProjectRoots(projectKey, [
      canonicalRoot,
      casePreservedRoot,
      normalizedPath,
    ]),
  };
}

/** Throws when `repo_path` is not absolute. The `<toolName>: ` prefix is what the tool
 * handlers match to return `isError`. */
export function assertAbsoluteRepoPath(toolName: string, repo_path: string): void {
  if (!isAbsolute(repo_path)) {
    throw new Error(`${toolName}: repo_path must be absolute`);
  }
}
