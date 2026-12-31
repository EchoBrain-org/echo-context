// The production dependency tree, as npm-shrinkwrap.json pins it and as a
// folder holds it. npm does not apply a shrinkwrap found inside a tarball it
// installs from a file, so the package bundles its dependencies and these
// comparisons show that the bundle is the pinned tree.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BUNDLE_PINS = 'bundled-dependencies.json';

/** `node_modules/...` path to `{ version, integrity }` for every package the
 * shrinkwrap installs without `--include=dev`. */
export function pinnedProductionPackages(shrinkwrapPath) {
  const lock = JSON.parse(readFileSync(shrinkwrapPath, 'utf8'));
  return new Map(
    Object.entries(lock.packages)
      .filter(([path, entry]) => path !== '' && entry.dev !== true)
      .map(([path, entry]) => [path, entry]),
  );
}

/** `node_modules/...` path to version for every package under `root`. */
export function installedPackages(root) {
  const found = new Map();
  const visit = (relative) => {
    const modules = join(root, relative, 'node_modules');
    if (!existsSync(modules)) return;
    const names = readdirSync(modules).flatMap((name) =>
      name.startsWith('@')
        ? readdirSync(join(modules, name)).map((scoped) => `${name}/${scoped}`)
        : name.startsWith('.')
          ? []
          : [name],
    );
    for (const name of names) {
      const path = relative === '' ? `node_modules/${name}` : `${relative}/node_modules/${name}`;
      const manifest = join(root, path, 'package.json');
      if (!existsSync(manifest)) continue;
      found.set(path, JSON.parse(readFileSync(manifest, 'utf8')).version);
      visit(path);
    }
  };
  visit('');
  return found;
}

/** Every way the packages under `root` differ from the shrinkwrap: a pinned
 * package absent or at another version, or a package that is not pinned. */
export function differencesFromShrinkwrap(root, shrinkwrapPath) {
  const pinned = pinnedProductionPackages(shrinkwrapPath);
  const installed = installedPackages(root);
  const differences = [];
  for (const [path, entry] of pinned) {
    const version = installed.get(path);
    if (version === undefined) {
      if (entry.optional !== true) differences.push(`${path} is pinned at ${entry.version} and absent`);
    } else if (version !== entry.version) {
      differences.push(`${path} is ${version}, pinned at ${entry.version}`);
    }
  }
  for (const [path, version] of installed) {
    if (!pinned.has(path)) differences.push(`${path}@${version} is not in the shrinkwrap`);
  }
  return differences;
}

/** Refuse to build a package whose bundle would not be the tree `npm ci`
 * verified: the build tree must hold the pinned versions, and npm's own
 * record of what it installed must carry the pinned integrity for each. */
export function assertBuildTreeIsPinned(root) {
  const modules = join(root, 'node_modules');
  if (!existsSync(modules) || lstatSync(modules).isSymbolicLink()) {
    throw new Error(
      'node_modules must be a real folder installed by `npm ci`: npm packs only the direct ' +
        'dependencies through a linked one',
    );
  }
  const shrinkwrap = join(root, 'npm-shrinkwrap.json');
  const recordPath = join(modules, '.package-lock.json');
  if (!existsSync(recordPath)) {
    throw new Error('node_modules has no install record; run `npm ci`');
  }
  const record = JSON.parse(readFileSync(recordPath, 'utf8')).packages;
  const differences = differencesFromShrinkwrap(root, shrinkwrap).filter(
    // The build tree also holds the development dependencies.
    (difference) => !difference.endsWith('is not in the shrinkwrap'),
  );
  for (const [path, entry] of pinnedProductionPackages(shrinkwrap)) {
    if (record[path] !== undefined && record[path].integrity !== entry.integrity) {
      differences.push(`${path} was installed with another integrity than the shrinkwrap pins`);
    }
  }
  if (differences.length > 0) {
    throw new Error(
      `node_modules is not the tree npm-shrinkwrap.json pins; run \`npm ci\`:\n  ${differences.join('\n  ')}`,
    );
  }
}

/** Every file npm would pack from the bundled dependencies, as the artifact
 * manifest lists a file: path, size and SHA-256, in ordinal path order. npm
 * decides which files those are, by each package's own `files`.
 *
 * It does so only when it reads the packages themselves. Straight after
 * `npm ci` it reads its own record of the install instead, which has no
 * `files`, and packs everything in a package's folder: a changelog, and the
 * native binary built for this machine. npm trusts that record only while
 * it is newer than every package folder, so dating it at the epoch makes the
 * list the same on every run, for this listing and for the `npm pack` that
 * follows a build. The record's content, which the tree check reads, stays. */
export function bundledDependencyFiles(root) {
  const installRecord = join(root, 'node_modules', '.package-lock.json');
  if (existsSync(installRecord)) utimesSync(installRecord, 0, 0);
  const npmCli = process.env.npm_execpath;
  const listed = spawnSync(
    npmCli === undefined ? 'npm' : process.execPath,
    [...(npmCli === undefined ? [] : [npmCli]), 'pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (listed.status !== 0) {
    throw new Error(`npm could not list the files it would pack: ${listed.stderr || listed.error}`);
  }
  return JSON.parse(listed.stdout)[0]
    .files.map((file) => file.path)
    .filter((path) => path.startsWith('node_modules/'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((path) => {
      const content = readFileSync(join(root, path));
      return {
        path,
        bytes: content.byteLength,
        sha256: createHash('sha256').update(content).digest('hex'),
      };
    });
}

/** `node_modules/...` package path to the count and digest of the files it
 * bundles. A file belongs to the deepest pinned package that holds it. */
export function bundlePins(root, files) {
  const packages = [...pinnedProductionPackages(join(root, 'npm-shrinkwrap.json')).keys()].sort(
    (a, b) => b.length - a.length,
  );
  const byPackage = new Map();
  for (const file of files) {
    const owner = packages.find((path) => file.path.startsWith(`${path}/`));
    if (owner === undefined) throw new Error(`${file.path} belongs to no pinned package`);
    byPackage.set(owner, [...(byPackage.get(owner) ?? []), file]);
  }
  return Object.fromEntries(
    [...byPackage]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([path, owned]) => [
        path,
        {
          files: owned.length,
          sha256: createHash('sha256').update(JSON.stringify(owned)).digest('hex'),
        },
      ]),
  );
}

/** Refuse to build a package whose bundled files are not, byte for byte, the
 * ones the repository pins: the shrinkwrap pins what npm fetched, and nothing
 * else would notice a file changed in node_modules afterwards. */
export function assertBundleIsPinned(root, files) {
  const pinned = JSON.parse(readFileSync(join(root, BUNDLE_PINS), 'utf8'));
  const found = bundlePins(root, files);
  const differences = [...new Set([...Object.keys(pinned), ...Object.keys(found)])]
    .sort()
    .filter((path) => JSON.stringify(pinned[path]) !== JSON.stringify(found[path]))
    .map(
      (path) =>
        `${path}: ${found[path] === undefined ? 'absent' : `${found[path].files} files, ${found[path].sha256}`}` +
        `, pinned ${pinned[path] === undefined ? 'nothing' : `${pinned[path].files} files, ${pinned[path].sha256}`}`,
    );
  if (differences.length > 0) {
    throw new Error(
      `the bundled dependencies are not the ones ${BUNDLE_PINS} pins; run \`npm ci\`, or after ` +
        `a reviewed change of npm-shrinkwrap.json pin the new bundle with ` +
        `\`node tools/pinned-dependencies.mjs --pin\`:\n  ${differences.join('\n  ')}`,
    );
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== '--pin') {
    throw new Error('usage: node tools/pinned-dependencies.mjs --pin');
  }
  const root = dirname(dirname(fileURLToPath(import.meta.url)));
  assertBuildTreeIsPinned(root);
  const pins = bundlePins(root, bundledDependencyFiles(root));
  writeFileSync(join(root, BUNDLE_PINS), `${JSON.stringify(pins, null, 2)}\n`);
  process.stdout.write(`pinned ${Object.keys(pins).length} bundled packages in ${BUNDLE_PINS}\n`);
}
