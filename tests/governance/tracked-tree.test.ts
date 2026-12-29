import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('tracked source tree', () => {
  // A tracked database, key or env file would be published with the repository.
  it('holds only regular files and no database, key, env, install or build output', () => {
    const rows = execFileSync('git', ['-C', ROOT, 'ls-files', '-s', '-z'], { encoding: 'utf8' })
      .split('\0')
      .filter(Boolean)
      .map((row) => ({ mode: row.slice(0, 6), path: row.slice(row.indexOf('\t') + 1).toLowerCase() }));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter(({ mode }) => mode !== '100644' && mode !== '100755')).toEqual([]);
    expect(rows.filter(({ path }) =>
      /(?:^|\/)(?:node_modules|dist|build|artifacts|\.echo|\.echo-context|launchagents)\//u.test(path) ||
      /(?:^|\/)\.env(?:\.[^/]*)?$/u.test(path) ||
      /(?:^|\/)\.npmrc$/u.test(path) ||
      /\.(?:db|db3|sqlite|sqlite3)(?:-wal|-shm|-journal)?$/u.test(path) ||
      /\.(?:sock|pid|pem|key|p12|pfx)$/u.test(path))).toEqual([]);
  });
});
