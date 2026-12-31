import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
} from 'node:path';
import { promisify } from 'node:util';
import { STORAGE_DESCRIPTOR_SOURCE_BYTES } from './storage/budgets.js';

const execFileP = promisify(execFile);

export const GIT_PROBE_TIMEOUT_MS = 1_500;

/** Safe to write into SQL text: storage builds the same key there. */
export const WORKSPACE_PROJECT_KEY_PREFIX = 'local:workspace:';
/** A longer value is not a path a row could have stored as its source. */
const MAX_ROOT_BYTES = STORAGE_DESCRIPTOR_SOURCE_BYTES;

export function projectKeyForCanonicalRoot(canonicalRoot: string): string {
  return `${WORKSPACE_PROJECT_KEY_PREFIX}${canonicalRoot}`;
}

export function canonicalRootOfProjectKey(projectKey: string): string | undefined {
  if (!projectKey.startsWith(WORKSPACE_PROJECT_KEY_PREFIX)) return undefined;
  const root = projectKey.slice(WORKSPACE_PROJECT_KEY_PREFIX.length);
  return root.length > 0 ? root : undefined;
}

export interface RowProject {
  key: string;
  canonical_root?: string;
  observed_root?: string;
  /** The key is the directory the row was observed in, taken as a workspace
   * because the row stored nothing stronger. */
  fallback?: true;
}

/** The project a stored row is in, whatever query reads it. Which field is
 * present decides, strongest first: a field that is there but unusable names
 * no project and never falls back to a weaker one. A row that stored only the
 * directory it was observed in is in the workspace of that directory, marked
 * as a fallback: nothing stored says the directory is a workspace root.
 * `observedRoot` is where the row was observed when its provider recorded
 * that somewhere other than `repo_root`. */
export function projectOfRow(
  metadata: Record<string, unknown> | undefined,
  observedRoot: string | undefined = stringField(metadata, 'repo_root'),
): RowProject | undefined {
  const canonicalRoot = stringField(metadata, 'canonical_root');
  let key: string | undefined;
  let fallback = false;
  if (hasField(metadata, 'project_key')) {
    key = stringField(metadata, 'project_key');
  } else if (hasField(metadata, 'canonical_root')) {
    key =
      canonicalRoot !== undefined && canonicalRoot.length > 0
        ? projectKeyForCanonicalRoot(canonicalRoot)
        : undefined;
  } else if (observedRoot !== undefined && observedRoot.length > 0) {
    key = projectKeyForCanonicalRoot(observedRoot);
    fallback = true;
  }
  if (key === undefined || key.length === 0) return undefined;
  const project: RowProject = { key };
  if (canonicalRoot !== undefined) project.canonical_root = canonicalRoot;
  if (observedRoot !== undefined) project.observed_root = observedRoot;
  if (fallback) project.fallback = true;
  return project;
}

/** What a repository-scoped query asks for: the workspace key, and the
 * directories whose rows count as that workspace when a row stored only a
 * directory. */
export interface ProjectScope {
  key: string;
  roots: readonly string[];
}

/** Whether a repository-scoped query reaches the row. The same precedence as
 * `projectOfRow`; storage's SQL filter is its translation. A row that stored
 * only a directory is reached when that directory is inside the repository,
 * and keeps the project of its own directory. A row with no identity at all is reached only
 * when the caller proved it another way. */
export function rowIsInScope(
  metadata: Record<string, unknown> | undefined,
  scope: ProjectScope,
  admitUnidentified = false,
): boolean {
  if (hasField(metadata, 'project_key')) return metadata['project_key'] === scope.key;
  if (hasField(metadata, 'canonical_root')) {
    const canonicalRoot = metadata['canonical_root'];
    return (
      typeof canonicalRoot === 'string' && projectKeyForCanonicalRoot(canonicalRoot) === scope.key
    );
  }
  if (hasField(metadata, 'repo_root')) {
    const repoRoot = metadata['repo_root'];
    return (
      typeof repoRoot === 'string' &&
      scope.roots.some((root) => pathEqualsOrDescendsFrom(repoRoot, root))
    );
  }
  return admitUnidentified;
}

export function pathEqualsOrDescendsFrom(path: string, root: string): boolean {
  if (
    !isAbsolute(path) ||
    !isAbsolute(root) ||
    path.includes('\u0000') ||
    root.includes('\u0000') ||
    Buffer.byteLength(path) > MAX_ROOT_BYTES ||
    Buffer.byteLength(root) > MAX_ROOT_BYTES
  ) {
    return false;
  }
  const between = relative(normalize(root), normalize(path));
  if (between.length === 0) return true;
  return between !== '..' && !between.startsWith(`..${sep}`) && !isAbsolute(between);
}

function hasField(
  metadata: Record<string, unknown> | undefined,
  field: string,
): metadata is Record<string, unknown> {
  return metadata !== undefined && Object.prototype.hasOwnProperty.call(metadata, field);
}

function stringField(
  metadata: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const value = metadata?.[field];
  return typeof value === 'string' ? value : undefined;
}

const PROJECT_ANCHORS = [
  '.git',
  'package.json',
  'go.mod',
  'Cargo.toml',
  'pyproject.toml',
  'pnpm-workspace.yaml',
] as const;

interface CanonicalizeOptions {
  caseInsensitiveFilesystem?: boolean;
}

/** What git says of a path: its repository's root, or null when it says the
 * path is in none. Undefined when git gave no answer: it ran out of time or
 * could not be run. */
async function askGit(path: string): Promise<string | null | undefined> {
  try {
    const { stdout } = await execFileP('git', ['-C', path, 'rev-parse', '--show-toplevel'], {
      timeout: GIT_PROBE_TIMEOUT_MS,
      maxBuffer: 1_024 * 1_024,
    });
    const out = stdout.trim();
    return out.length > 0 ? out : null;
  } catch (err) {
    // An exit status is git's own refusal; anything else is no answer.
    return typeof (err as { code?: unknown }).code === 'number' ? null : undefined;
  }
}

export async function gitToplevel(path: string): Promise<string | null> {
  return (await askGit(path)) ?? null;
}

export interface ResolvedRoot {
  canonical_root: string;
  /** False when git gave no answer, so the root is a guess from the folders
   * above the path and may differ once git is asked again. */
  git_answered: boolean;
}

export async function resolveRoot(path: string): Promise<ResolvedRoot> {
  const toplevel = await askGit(path);
  const gitAnswered = toplevel !== undefined;
  try {
    const root = toplevel ?? (await findAnchorRoot(path)) ?? path;
    return { canonical_root: await canonicalizePath(root), git_answered: gitAnswered };
  } catch {
    return { canonical_root: await canonicalizePath(path), git_answered: gitAnswered };
  }
}

export async function resolveCanonicalRoot(path: string): Promise<string> {
  return (await resolveRoot(path)).canonical_root;
}

export async function canonicalizePath(path: string): Promise<string> {
  return canonicalizePathInternal(path, {});
}

export async function _canonicalizePathForTest(
  path: string,
  options: CanonicalizeOptions,
): Promise<string> {
  return canonicalizePathInternal(path, options);
}

async function canonicalizePathInternal(
  path: string,
  options: CanonicalizeOptions,
): Promise<string> {
  const absolute = normalize(isAbsolute(path) ? path : resolve(path));
  const { existing, missing } = await longestExistingPrefix(absolute);
  let canonical = existing;
  if (missing.length > 0) canonical = normalize(join(existing, ...missing));

  const caseInsensitive =
    options.caseInsensitiveFilesystem ?? (await isCaseInsensitiveFilesystem(existing));
  return caseInsensitive ? canonical.toLowerCase() : canonical;
}

async function longestExistingPrefix(
  absolutePath: string,
): Promise<{ existing: string; missing: string[] }> {
  let cur = absolutePath;
  const missing: string[] = [];
  for (;;) {
    try {
      return { existing: await realpath(cur), missing };
    } catch {
      const parent = dirname(cur);
      if (parent === cur) {
        return { existing: cur, missing };
      }
      missing.unshift(basename(cur));
      cur = parent;
    }
  }
}

async function isCaseInsensitiveFilesystem(existingPath: string): Promise<boolean> {
  const alternate = firstCaseVariant(existingPath);
  if (alternate === null || alternate === existingPath) return false;
  try {
    const [a, b] = await Promise.all([realpath(existingPath), realpath(alternate)]);
    return a === b;
  } catch {
    return false;
  }
}

function firstCaseVariant(path: string): string | null {
  for (let i = 0; i < path.length; i++) {
    const ch = path[i] as string;
    const lower = ch.toLowerCase();
    const upper = ch.toUpperCase();
    if (lower !== upper) {
      return `${path.slice(0, i)}${ch === lower ? upper : lower}${path.slice(i + 1)}`;
    }
  }
  return null;
}

async function findAnchorRoot(startPath: string): Promise<string | null> {
  // The directory as the filesystem spells it: the home directory is, and a
  // caller's own spelling of a path under it would not be seen to be under it.
  const { existing, missing } = await longestExistingPrefix(
    normalize(isAbsolute(startPath) ? startPath : resolve(startPath)),
  );
  const start = normalize(join(existing, ...missing));
  const home = await resolvedHome();
  const homeCeilingApplies = home !== null && pathContainsOrEquals(start, home);
  let cur = start;

  for (;;) {
    const currentIsHomeCeiling = homeCeilingApplies && home !== null && samePath(cur, home);
    const currentIsAmbient = isAmbientRoot(cur, home);
    if (!currentIsAmbient && (await hasProjectAnchor(cur))) return cur;
    if (currentIsHomeCeiling) return null;
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

async function hasProjectAnchor(dir: string): Promise<boolean> {
  for (const anchor of PROJECT_ANCHORS) {
    try {
      await stat(join(dir, anchor));
      return true;
    } catch {
      // Missing or unreadable anchors are ordinary in daemon capture paths.
    }
  }
  return false;
}

async function resolvedHome(): Promise<string | null> {
  try {
    return normalize(await realpath(homedir()));
  } catch {
    return null;
  }
}

function isAmbientRoot(path: string, home: string | null): boolean {
  const normalized = normalize(path);
  const root = parse(normalized).root;
  return (
    normalized === root ||
    normalized === '/tmp' ||
    normalized === '/private/tmp' ||
    (home !== null && samePath(normalized, home))
  );
}

function samePath(a: string, b: string): boolean {
  return normalize(a) === normalize(b);
}

function pathContainsOrEquals(path: string, root: string): boolean {
  const normalizedPath = normalize(path);
  const normalizedRoot = normalize(root);
  if (normalizedPath === normalizedRoot) return true;
  return normalizedPath.startsWith(
    normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`,
  );
}
