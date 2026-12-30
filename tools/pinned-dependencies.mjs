// The production dependency tree, as npm-shrinkwrap.json pins it and as a
// folder holds it. npm does not apply a shrinkwrap found inside a tarball it
// installs from a file, so the package bundles its dependencies and these
// comparisons show that the bundle is the pinned tree.

import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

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
