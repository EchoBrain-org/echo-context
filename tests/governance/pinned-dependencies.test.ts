import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertBuildTreeIsPinned,
  assertBundleIsPinned,
  bundledDependencyFiles,
  bundlePins,
  differencesFromShrinkwrap,
  // @ts-expect-error the build and smoke tools are plain .mjs.
} from '../../tools/pinned-dependencies.mjs';

interface BundledFile {
  path: string;
  bytes: number;
  sha256: string;
}
const bundledFiles = bundledDependencyFiles as (root: string) => BundledFile[];
const pinsOf = bundlePins as (root: string, files: BundledFile[]) => Record<string, unknown>;
const assertBundle = assertBundleIsPinned as (root: string, files: BundledFile[]) => void;

const differencesFrom = differencesFromShrinkwrap as (root: string, shrinkwrap: string) => string[];
const assertPinned = assertBuildTreeIsPinned as (root: string) => void;

const ROOT = process.cwd();

describe('the installed dependencies are the ones the shrinkwrap pins', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A package folder holding `installed`, beside a shrinkwrap pinning `pinned`. */
  function tree(installed: Record<string, string>, pinned: Record<string, object>): string {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-pinned-'));
    roots.push(root);
    for (const [path, version] of Object.entries(installed)) {
      mkdirSync(join(root, path), { recursive: true });
      writeFileSync(join(root, path, 'package.json'), JSON.stringify({ version }));
    }
    writeFileSync(
      join(root, 'npm-shrinkwrap.json'),
      JSON.stringify({ packages: { '': {}, ...pinned } }),
    );
    return root;
  }
  const differences = (root: string): string[] =>
    differencesFrom(root, join(root, 'npm-shrinkwrap.json'));

  const pinned = {
    'node_modules/a': { version: '1.0.0', integrity: 'sha512-a' },
    'node_modules/@s/b': { version: '2.0.0', integrity: 'sha512-b' },
    'node_modules/a/node_modules/c': { version: '3.0.0', integrity: 'sha512-c' },
    'node_modules/tool': { version: '9.0.0', dev: true },
  };
  const installed = {
    'node_modules/a': '1.0.0',
    'node_modules/@s/b': '2.0.0',
    'node_modules/a/node_modules/c': '3.0.0',
  };

  it('accepts a tree that holds exactly the pinned production packages', () => {
    expect(differences(tree(installed, pinned))).toEqual([]);
  });

  it('names a package installed at another version than the one pinned', () => {
    const root = tree({ ...installed, 'node_modules/a/node_modules/c': '3.0.1' }, pinned);
    expect(differences(root)).toEqual(['node_modules/a/node_modules/c is 3.0.1, pinned at 3.0.0']);
  });

  it('names a pinned package that is absent and an installed one that is not pinned', () => {
    const rest = { 'node_modules/a': '1.0.0', 'node_modules/a/node_modules/c': '3.0.0' };
    const root = tree({ ...rest, 'node_modules/d': '4.0.0' }, pinned);
    expect(differences(root)).toEqual([
      'node_modules/@s/b is pinned at 2.0.0 and absent',
      'node_modules/d@4.0.0 is not in the shrinkwrap',
    ]);
  });

  it('refuses to build from a linked node_modules, which npm bundles only in part', () => {
    const real = tree(installed, pinned);
    const linked = tree({}, pinned);
    symlinkSync(join(real, 'node_modules'), join(linked, 'node_modules'));
    expect(() => assertPinned(linked)).toThrow(/must be a real folder/);
  });

  it('refuses to build from a tree npm installed with another integrity', () => {
    const root = tree(installed, pinned);
    const record = join(root, 'node_modules', '.package-lock.json');
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(
      record,
      JSON.stringify({ packages: { 'node_modules/a': { version: '1.0.0', integrity: 'sha512-other' } } }),
    );
    expect(() => assertPinned(root)).toThrow(
      /node_modules\/a was installed with another integrity/,
    );
  });

  describe('the content of the bundle', () => {
    const file = (path: string, content: string): BundledFile => ({
      path,
      bytes: content.length,
      sha256: content.padEnd(64, '0'),
    });
    const files = [
      file('node_modules/@s/b/index.js', 'b'),
      file('node_modules/a/index.js', 'a'),
      file('node_modules/a/node_modules/c/index.js', 'c'),
    ];
    function pinnedBundle(): string {
      const root = tree(installed, pinned);
      writeFileSync(join(root, 'bundled-dependencies.json'), JSON.stringify(pinsOf(root, files)));
      return root;
    }

    it('accepts the files the repository pins, package by package', () => {
      const root = pinnedBundle();
      expect(Object.keys(pinsOf(root, files))).toEqual([
        'node_modules/@s/b',
        'node_modules/a',
        'node_modules/a/node_modules/c',
      ]);
      expect(() => assertBundle(root, files)).not.toThrow();
    });

    it('refuses to build with a changed file in a dependency, and names the package', () => {
      const root = pinnedBundle();
      const changed = [files[0]!, files[1]!, file('node_modules/a/node_modules/c/index.js', 'd')];
      expect(() => assertBundle(root, changed)).toThrow(
        /^the bundled dependencies are not the ones bundled-dependencies\.json pins.*\n {2}node_modules\/a\/node_modules\/c: [^\n]*$/s,
      );
    });

    it('refuses a file that is added to a dependency or belongs to none', () => {
      const root = pinnedBundle();
      expect(() => assertBundle(root, [...files, file('node_modules/a/more.js', 'm')])).toThrow(
        /\n {2}node_modules\/a: /,
      );
      expect(() => assertBundle(root, [...files, file('node_modules/stray.js', 's')])).toThrow(
        /node_modules\/stray\.js belongs to no pinned package/,
      );
    });

    // Not in a copy that links node_modules: npm packs only part through a
    // link, and the build refuses such a tree.
    const buildTree = !lstatSync(join(ROOT, 'node_modules')).isSymbolicLink();
    it.skipIf(!buildTree)('pins the dependencies this tree would bundle', () => {
      const bundled = bundledFiles(ROOT);
      expect(bundled.length).toBeGreaterThan(1_000);
      expect(bundled.some((entry) => entry.path.endsWith('.node'))).toBe(false);
      expect(() => assertBundle(ROOT, bundled)).not.toThrow();
    }, 60_000);
  });

  it('bundles every dependency, so an install from the tarball resolves none', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
      bundleDependencies?: unknown;
    };
    expect(manifest.bundleDependencies).toBe(true);
    const lock = JSON.parse(readFileSync(join(ROOT, 'npm-shrinkwrap.json'), 'utf8')) as {
      packages: Record<string, { dev?: boolean; inBundle?: boolean }>;
    };
    const unbundled = Object.entries(lock.packages)
      .filter(([path, entry]) => path !== '' && entry.dev !== true && entry.inBundle !== true)
      .map(([path]) => path);
    expect(unbundled).toEqual([]);
  });
});
