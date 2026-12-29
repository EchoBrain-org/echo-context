import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type LockRow = { version?: string; resolved?: string; integrity?: string; link?: boolean };

describe('locked dependency set', () => {
  it('keeps the audited lock and npm install shrinkwrap byte-identical', () => {
    const packageLock = readFileSync(join(ROOT, 'package-lock.json'));
    const shrinkwrap = readFileSync(join(ROOT, 'npm-shrinkwrap.json'));
    expect(shrinkwrap.equals(packageLock)).toBe(true);
  });

  // npm installs a lock entry that has no integrity hash without verifying its tarball.
  it('pins every package to an https tarball with a version and a sha512 integrity hash', () => {
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, LockRow>;
    };
    const rows = Object.entries(lock.packages).filter(([name]) => name !== '');
    expect(rows.length).toBeGreaterThan(0);
    for (const [name, row] of rows) {
      expect(row.link, `workspace/path link dependency forbidden: ${name}`).not.toBe(true);
      expect(row.version, `unpinned version: ${name}`).toEqual(expect.any(String));
      expect(row.resolved, `non-registry dependency: ${name}`).toMatch(/^https:\/\//);
      expect(row.integrity, `missing integrity hash: ${name}`).toMatch(/^sha512-/);
    }
  });
});
