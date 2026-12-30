import { homedir } from 'node:os';
import { isNonEmptyString } from '../guards.js';

const HOME = homedir();

function expandTilde(p: string): string {
  if (p === '~') return HOME;
  if (p.startsWith('~/')) return HOME + p.slice(1);
  return p;
}

export function _isAllowedPathIn(path: unknown, fsPaths: ReadonlyArray<string>): boolean {
  if (!isNonEmptyString(path)) return false;
  return fsPaths.some((entry) => pathContainsOrEquals(path, entry));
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
