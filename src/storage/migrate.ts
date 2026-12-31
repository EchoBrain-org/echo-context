import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { normalizePathLikeSource } from './source-match.js';

const FILENAME_PATTERN = /^(\d{4})_[A-Za-z0-9_-]+\.sql$/;

export interface Migration {
  version: number;
  filename: string;
  sql: string;
}

export interface SchemaCompatibility {
  current_version: number;
  latest_supported_version: number;
  compatible: boolean;
}

export function loadMigrations(migrationsDir: string): Migration[] {
  const entries = readdirSync(migrationsDir);
  const migrations: Migration[] = [];
  for (const filename of entries) {
    const match = FILENAME_PATTERN.exec(filename);
    if (match === null) continue;
    const version = Number.parseInt(match[1]!, 10);
    const sql = readFileSync(join(migrationsDir, filename), 'utf8');
    migrations.push({ version, filename, sql });
  }
  migrations.sort((a, b) => a.version - b.version);

  for (const [i, m] of migrations.entries()) {
    const expected = i + 1;
    if (m.version !== expected) {
      throw new Error(
        `migration sequence error: expected version ${expected} but found ${m.version} (${m.filename})`,
      );
    }
  }
  return migrations;
}

export function migrate(db: Database.Database, migrationsDir: string): number {
  // Keep SQLite's temporary b-trees on disk so migrating a large database does
  // not grow process memory. `temp_store` is connection-local and does not
  // change the database file.
  db.pragma('temp_store = FILE');
  const migrations = loadMigrations(migrationsDir);
  const compatibility = inspectSchemaCompatibility(db, migrations);
  if (!compatibility.compatible) {
    throw new Error(
      `database schema version ${compatibility.current_version} is newer than supported version ${compatibility.latest_supported_version}`,
    );
  }
  let applied = compatibility.current_version;

  // Uses the same path normalization as runtime writes. No event payload is
  // selected into JS during the backfill.
  db.function(
    'echo_normalize_path_like_source',
    { deterministic: true },
    (source: string) => normalizePathLikeSource(source),
  );

  for (const m of migrations) {
    if (m.version <= applied) continue;
    // Another process may be migrating the same file. Taking the write lock
    // first makes this one wait for it, and the version read under the lock
    // is the one the other process left.
    const apply = db.transaction(() => {
      const current = db.pragma('user_version', { simple: true }) as number;
      if (current >= m.version) return current;
      db.exec(m.sql);
      db.pragma(`user_version = ${m.version}`);
      return m.version;
    });
    applied = apply.immediate();
  }
  if (applied > compatibility.latest_supported_version) {
    throw new Error(
      `database schema version ${applied} is newer than supported version ${compatibility.latest_supported_version}`,
    );
  }
  return applied;
}

/** Read-only compatibility preflight. Pass preloaded migrations to avoid a
 * second directory read. */
export function inspectSchemaCompatibility(
  db: Database.Database,
  migrationsOrDir: readonly Migration[] | string,
): SchemaCompatibility {
  const migrations =
    typeof migrationsOrDir === 'string' ? loadMigrations(migrationsOrDir) : migrationsOrDir;
  const currentVersion = db.pragma('user_version', { simple: true }) as number;
  const latestSupportedVersion = migrations[migrations.length - 1]?.version ?? 0;
  return {
    current_version: currentVersion,
    latest_supported_version: latestSupportedVersion,
    compatible: currentVersion <= latestSupportedVersion,
  };
}
