import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';

// src/ must not import or reference Project_echo, sibling repos, out-of-root
// modules, or live-state paths. Test fixtures may embed sample paths as
// data, so only src/ is scanned.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const GIT = process.env.ECHO_TEST_GIT_BIN ?? 'git';
const gitOut = (args: string[]) => execFileSync(GIT, ['-C', ROOT, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const FORBIDDEN_LOCAL = [
  '../coord/', '../brain/', '../daemon/', '../surfaces/', '../../src/coord/', '../../src/brain/',
  '../../src/daemon/', '../../src/surfaces/', 'echo-brain', 'echo-loop', 'Project_echo',
];

describe('AC6 — source independence', () => {
  const srcFiles = gitOut(['ls-files', '--', 'src']).split('\n').filter((f) => f.endsWith('.ts'));

  it('no src/ file imports a sibling/product/out-of-root module', () => {
    const importRe = /\bfrom\s+['"]([^'"]+)['"]|\bimport\s*\(\s*['"]([^'"]+)['"]/g;
    for (const f of srcFiles) {
      const text = execFileSync(GIT, ['-C', ROOT, 'cat-file', 'blob', `HEAD:${f}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      let m: RegExpExecArray | null;
      importRe.lastIndex = 0;
      while ((m = importRe.exec(text))) {
        const spec = m[1] ?? m[2];
        for (const bad of FORBIDDEN_LOCAL) {
          if (spec.includes(bad)) throw new Error(`src/${f} imports forbidden module '${spec}'`);
        }
      }
    }
    expect(srcFiles.length).toBeGreaterThan(0);
  });

  it('no src/ file READS a sibling/live-state path at import/module scope (escape)', () => {
    // This guards against runtime reads of a live database or sibling
    // repository, not incidental strings.
    const escapeRe = /(readFileSync|existsSync|openSync|new\s+SqliteStorage)\s*\([^)]*(echo-brain|echo-loop|Library\/Application Support\/ECHO)/;
    for (const f of srcFiles) {
      const text = execFileSync(GIT, ['-C', ROOT, 'cat-file', 'blob', `HEAD:${f}`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
      if (escapeRe.test(text)) throw new Error(`${f} reads a sibling/live-state path`);
    }
  });

  it('the default context home is echo-context-scoped, distinct from ~/.echo and siblings', () => {
    const sp = execFileSync(GIT, ['-C', ROOT, 'cat-file', 'blob', 'HEAD:src/echo-home/state-paths.ts'], { encoding: 'utf8' });
    expect(sp).toContain("ECHO_CONTEXT_HOME");
    expect(sp).toContain(".echo-context");
    expect(sp).not.toMatch(/'\.echo'/);
  });
});
