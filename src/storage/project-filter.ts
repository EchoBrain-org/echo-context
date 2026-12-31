import { isAbsolute, normalize as pathNormalize } from 'node:path';
import { canonicalRootOfProjectKey } from '../project-identity.js';
import { sourceEquals } from './source-match.js';

export const MAX_LEGACY_PROJECT_ROOTS = 3;

const PROJECT_IDENTITY_FIELDS = ['project_key', 'canonical_root', 'repo_root'] as const;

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

  const canonicalRoot = canonicalRootOfProjectKey(projectKey);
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

/** Whether an exact legacy Git source names this project. Only valid for an
 * exact-source query; a prefix query does not prove that an identity-less
 * row belongs to one project. */
export function isLegacyGitSourceForProject(
  source: string,
  legacyRoots: readonly string[],
): boolean {
  return legacyRoots.some((root) => sourceEquals(source, `git:${root}`));
}
