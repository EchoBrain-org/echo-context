import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { _isAllowedPathIn } from '../../src/capture/sources.js';

describe('_isAllowedPathIn', () => {
  const roots: ReadonlyArray<string> = [
    '~/Library/Application Support/Cursor/User/workspaceStorage/',
    '/var/log/echo/',
  ];

  it('is false for anything that is not a non-empty string, and for no roots', () => {
    for (const value of [null, undefined, 42, '', {}, [], true, false]) {
      expect(_isAllowedPathIn(value, roots)).toBe(false);
    }
    expect(_isAllowedPathIn('/var/log/echo/access.log', [])).toBe(false);
  });

  it('accepts a path under a root, expanding ~ on either side', () => {
    expect(
      _isAllowedPathIn('~/Library/Application Support/Cursor/User/workspaceStorage/foo.db', roots),
    ).toBe(true);
    expect(_isAllowedPathIn('/var/log/echo/access.log', roots)).toBe(true);
    const expanded = `${homedir()}/Library/Application Support/Cursor/User/workspaceStorage/x.json`;
    expect(_isAllowedPathIn(expanded, roots)).toBe(true);
    expect(_isAllowedPathIn('~', [homedir()])).toBe(true);
  });

  it('refuses a path outside every root, and a sibling that only shares a prefix', () => {
    expect(_isAllowedPathIn('/etc/passwd', roots)).toBe(false);
    expect(_isAllowedPathIn('~/Documents/secret.txt', roots)).toBe(false);
    expect(_isAllowedPathIn('/var/log/echo-other/access.log', roots)).toBe(false);
  });
});
