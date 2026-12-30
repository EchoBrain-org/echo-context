import {
  isAbsolute,
  normalize as pathNormalize,
  relative as pathRelative,
  sep as pathSeparator,
} from 'node:path';
import { STORAGE_DESCRIPTOR_SOURCE_BYTES } from './budgets.js';
import { sourceEquals } from './source-match.js';

export const MAX_LEGACY_PROJECT_ROOTS = 3;

const LOCAL_WORKSPACE_PROJECT_PREFIX = 'local:workspace:';
const PROJECT_IDENTITY_FIELDS = ['project_key', 'canonical_root', 'repo_root'] as const;

function canonicalRootFromProjectKey(projectKey: string): string | undefined {
  if (!projectKey.startsWith(LOCAL_WORKSPACE_PROJECT_PREFIX)) return undefined;
  const root = projectKey.slice(LOCAL_WORKSPACE_PROJECT_PREFIX.length);
  return root.length > 0 ? root : undefined;
}

function normalizeAbsoluteRoot(root: string): string {
  if (!isAbsolute(root) || root.includes('\u0000')) {
    throw new RangeError('QueryFilter.legacy_project_roots entries must be absolute paths');
  }
  const normalized = pathNormalize(root);
  return normalized.length > 1 && normalized.endsWith('/')
    ? normalized.slice(0, -1)
    : normalized;
}

/** The canonical root encoded in a local workspace project key is always
 * included as an alias. */
export function normalizeLegacyProjectRoots(
  projectKey: string,
  roots: readonly string[] | undefined,
): string[] {
  if (roots !== undefined && roots.length > MAX_LEGACY_PROJECT_ROOTS) {
    throw new RangeError(
      `QueryFilter.legacy_project_roots accepts at most ${MAX_LEGACY_PROJECT_ROOTS} roots`,
    );
  }

  const normalized: string[] = [];
  const append = (root: string): void => {
    const candidate = normalizeAbsoluteRoot(root);
    if (!normalized.includes(candidate)) normalized.push(candidate);
  };

  const canonicalRoot = canonicalRootFromProjectKey(projectKey);
  if (canonicalRoot !== undefined) append(canonicalRoot);
  for (const root of roots ?? []) append(root);

  if (normalized.length > MAX_LEGACY_PROJECT_ROOTS) {
    throw new RangeError(
      'QueryFilter.legacy_project_roots must include the canonical root encoded by project_key',
    );
  }
  return normalized;
}

/** JSON.stringify drops own properties whose value is `undefined`, which
 * would turn an explicitly malformed project identity into an absent one
 * and enable a weaker fallback. Encode those three fields as JSON null. */
export function preserveUndefinedProjectIdentityForJson(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  let encoded = metadata;
  for (const field of PROJECT_IDENTITY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(metadata, field) && metadata[field] === undefined) {
      if (encoded === metadata) encoded = { ...metadata };
      encoded[field] = null;
    }
  }
  return encoded;
}

export function pathEqualsOrDescendsFrom(path: string, root: string): boolean {
  if (
    !isAbsolute(path) ||
    !isAbsolute(root) ||
    path.includes('\u0000') ||
    root.includes('\u0000') ||
    Buffer.byteLength(path) > STORAGE_DESCRIPTOR_SOURCE_BYTES ||
    Buffer.byteLength(root) > STORAGE_DESCRIPTOR_SOURCE_BYTES
  ) {
    return false;
  }
  const normalizedPath = pathNormalize(path);
  const normalizedRoot = pathNormalize(root);
  const relative = pathRelative(normalizedRoot, normalizedPath);
  if (relative.length === 0) return true;
  return relative !== '..' && !relative.startsWith(`..${pathSeparator}`) && !isAbsolute(relative);
}

/** Whether an exact legacy Git source names this project. Only valid for an
 * exact-source query; a prefix query does not prove that an identity-less
 * row belongs to one project. */
export function isLegacyGitSourceForProject(
  source: string,
  legacyRoots: readonly string[],
): boolean {
  return legacyRoots.some((root) => sourceEquals(source, `git:${root}`));
}

/** Presence, not type validity, controls precedence: a malformed explicit
 * field fails closed instead of falling back to repo_root matching.
 * Identity-less Git rows are admitted only when an exact source filter has
 * already proved that `git:<root>` names the project. */
export function metadataMatchesProject(
  metadata: Record<string, unknown> | undefined,
  projectKey: string,
  legacyRoots: readonly string[],
  allowIdentityLessLegacyGitSource = false,
): boolean {
  if (metadata !== undefined && Object.prototype.hasOwnProperty.call(metadata, 'project_key')) {
    return metadata['project_key'] === projectKey;
  }
  if (metadata !== undefined && Object.prototype.hasOwnProperty.call(metadata, 'canonical_root')) {
    const canonicalRoot = metadata['canonical_root'];
    return (
      typeof canonicalRoot === 'string' &&
      `${LOCAL_WORKSPACE_PROJECT_PREFIX}${canonicalRoot}` === projectKey
    );
  }
  if (metadata !== undefined && Object.prototype.hasOwnProperty.call(metadata, 'repo_root')) {
    const repoRoot = metadata['repo_root'];
    return (
      typeof repoRoot === 'string' &&
      legacyRoots.some((root) => pathEqualsOrDescendsFrom(repoRoot, root))
    );
  }
  return allowIdentityLessLegacyGitSource;
}
