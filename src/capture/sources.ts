import { homedir } from 'node:os';
import { isNonEmptyString } from '../guards.js';

export const CAPTURED_SOURCES = {
  apps: {},
  domains: {},
  fs_paths: [
    '~/.claude/projects/',
    '~/.codex/sessions/',
  ],
  apis: ['granola'],
  git_repos: [],
} as const;

const HOME = homedir();

export function expandTilde(p: string): string {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return HOME + p.slice(1);
  return p;
}

export function _isAllowedAppIn(
  bundleId: unknown,
  apps: Readonly<Record<string, unknown>>,
): boolean {
  if (!isNonEmptyString(bundleId)) return false;
  return Object.prototype.hasOwnProperty.call(apps, bundleId);
}

export function _isAllowedDomainIn(
  host: unknown,
  domains: Readonly<Record<string, unknown>>,
): boolean {
  if (!isNonEmptyString(host)) return false;
  return Object.prototype.hasOwnProperty.call(domains, host);
}

export function _isAllowedPathIn(path: unknown, fsPaths: ReadonlyArray<string>): boolean {
  if (!isNonEmptyString(path)) return false;
  return fsPaths.some((entry) => pathContainsOrEquals(path, entry));
}

export function _isAllowedApiIn(name: unknown, apis: ReadonlyArray<string>): boolean {
  if (!isNonEmptyString(name)) return false;
  return apis.includes(name);
}

function stripTrailingSlash(p: string): string {
  let out = p;
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1);
  return out;
}

function isWindowsPathLike(p: string): boolean {
  return /^[A-Za-z]:(?:\/|$)/.test(p) || p.startsWith('//');
}

function normalizePathForCompare(p: string): string {
  const normalized = stripTrailingSlash(expandTilde(p).replace(/\\/g, '/'));
  return process.platform === 'win32' || isWindowsPathLike(normalized)
    ? normalized.toLowerCase()
    : normalized;
}

function pathContainsOrEquals(path: string, prefix: string): boolean {
  const normalizedPath = normalizePathForCompare(path);
  const normalizedPrefix = normalizePathForCompare(prefix);
  if (normalizedPath === normalizedPrefix) return true;
  return normalizedPath.startsWith(
    normalizedPrefix.endsWith('/') ? normalizedPrefix : `${normalizedPrefix}/`,
  );
}

export function normalizeRepoPath(p: string): string {
  return normalizePathForCompare(p);
}

export function _isAllowedRepoIn(repoPath: unknown, repos: ReadonlyArray<string>): boolean {
  if (!isNonEmptyString(repoPath)) return false;
  const normalized = normalizeRepoPath(repoPath);
  return repos.some((entry) => normalizeRepoPath(entry) === normalized);
}

export function isAllowedApp(bundleId: string): boolean {
  return _isAllowedAppIn(bundleId, CAPTURED_SOURCES.apps);
}

export function isAllowedDomain(host: string): boolean {
  return _isAllowedDomainIn(host, CAPTURED_SOURCES.domains);
}

export function isAllowedPath(path: string): boolean {
  return _isAllowedPathIn(path, CAPTURED_SOURCES.fs_paths);
}

export function isAllowedApi(name: string): boolean {
  return _isAllowedApiIn(name, CAPTURED_SOURCES.apis);
}

export function isAllowedRepo(repoPath: string): boolean {
  return _isAllowedRepoIn(repoPath, CAPTURED_SOURCES.git_repos);
}
