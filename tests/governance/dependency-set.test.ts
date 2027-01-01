import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

type LockRow = { version?: string; resolved?: string; integrity?: string; link?: boolean };

describe('locked dependency set', () => {
  // npm installs a lock entry that has no integrity hash without verifying its tarball.
  it('pins every package to an https tarball with a version and a sha512 integrity hash', () => {
    const lock = JSON.parse(readFileSync(join(ROOT, 'npm-shrinkwrap.json'), 'utf8')) as {
      packages: Record<string, LockRow>;
    };
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
    expect([(lock as { version?: string }).version, lock.packages['']?.version]).toEqual([pkg.version, pkg.version]);
    const rows = Object.entries(lock.packages).filter(([name]) => name !== '');
    expect(rows.length).toBeGreaterThan(0);
    for (const [name, row] of rows) {
      expect(row.link, `workspace/path link dependency forbidden: ${name}`).not.toBe(true);
      expect(row.version, `unpinned version: ${name}`).toEqual(expect.any(String));
      expect(row.resolved, `non-registry dependency: ${name}`).toMatch(/^https:\/\//);
      expect(row.integrity, `missing integrity hash: ${name}`).toMatch(/^sha512-[A-Za-z0-9+/]{86}==$/);
    }
  });
});
