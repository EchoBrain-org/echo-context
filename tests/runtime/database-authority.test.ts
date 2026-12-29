import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { startContextRuntime } from '../../src/runtime/context-runtime.js';
import { loadMigrations } from '../../src/storage/migrate.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { acquireDatabaseAuthority } from '../../src/runtime/database-authority.js';

const MIGRATIONS_DIR = fileURLToPath(
  new URL('../../src/storage/migrations', import.meta.url),
);

/** A database as the release before the latest migration left it. */
function createDatabaseOneMigrationBehind(dbPath: string): number {
  const migrations = loadMigrations(MIGRATIONS_DIR).slice(0, -1);
  const db = new Database(dbPath);
  db.function('echo_normalize_path_like_source', (source: string) => source);
  for (const migration of migrations) {
    db.exec(migration.sql);
    db.pragma(`user_version = ${migration.version}`);
  }
  db.close();
  return migrations.length;
}

/** Another process that holds the writer row, as a running daemon does. */
const HOLDER = `
  const Database = require('better-sqlite3');
  const { execFileSync } = require('node:child_process');
  const { statSync } = require('node:fs');
  const dbPath = process.argv[1];
  let identity = 'pid:' + process.pid;
  try {
    identity = execFileSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8' }).trim();
  } catch {}
  const stat = statSync(dbPath);
  const db = new Database(dbPath);
  db.prepare(
    "INSERT INTO context_authority (lock_name, owner_pid, owner_identity, database_identity, owner_token, acquired_at) VALUES ('writer', ?, ?, ?, 'holder', ?)",
  ).run(process.pid, identity, stat.dev + ':' + stat.ino, new Date().toISOString());
  console.log('held');
  setInterval(() => {}, 1000);
`;

describe('database writer authority', () => {
  const roots: string[] = [];

  let holder: ChildProcess | undefined;

  afterEach(() => {
    holder?.kill('SIGKILL');
    holder = undefined;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('enforces one writer across homes and path aliases', () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-db-authority-'));
    roots.push(root);
    const dbPath = join(root, 'context.db');
    new SqliteStorage(dbPath).close();
    const alias = join(root, 'alias.db');
    symlinkSync(dbPath, alias);

    const first = acquireDatabaseAuthority(dbPath);
    expect(() => acquireDatabaseAuthority(alias)).toThrow(/live writer/);
    first?.release();

    const replacement = acquireDatabaseAuthority(alias);
    expect(replacement).not.toBeNull();
    replacement?.release();
  });

  it('owns nothing, and changes nothing, where no writer row exists yet', () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-db-authority-'));
    roots.push(root);
    const dbPath = join(root, 'context.db');
    expect(acquireDatabaseAuthority(dbPath)).toBeNull();
    expect(existsSync(dbPath)).toBe(false);

    const db = new Database(dbPath);
    db.exec('CREATE TABLE events (id TEXT PRIMARY KEY)');
    db.close();
    const before = readFileSync(dbPath);
    expect(acquireDatabaseAuthority(dbPath)).toBeNull();
    expect(readFileSync(dbPath).equals(before)).toBe(true);
  });

  it('migrates an unowned database once it owns it', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-db-authority-'));
    roots.push(root);
    const dbPath = join(root, 'context.db');
    const schemaVersion = createDatabaseOneMigrationBehind(dbPath);
    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: join(root, 'home'),
      ECHO_CONTEXT_DB_PATH: dbPath,
      ECHO_CONTEXT_CAPTURE_CODEX: 'false',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
    });

    const runtime = await startContextRuntime({ ...config, port: 0 });
    try {
      const db = new Database(dbPath, { readonly: true });
      expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion + 1);
      expect(
        db.prepare('SELECT owner_pid FROM context_authority').get(),
      ).toEqual({ owner_pid: process.pid });
      db.close();
    } finally {
      await runtime.stop();
    }
  });

  it('refuses a second daemon without touching the database its owner has not migrated', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-db-authority-'));
    roots.push(root);
    const dbPath = join(root, 'context.db');
    const schemaVersion = createDatabaseOneMigrationBehind(dbPath);

    holder = spawn(process.execPath, ['-e', HOLDER, dbPath], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    await new Promise<void>((resolve, reject) => {
      holder!.stdout!.once('data', () => resolve());
      holder!.once('exit', (code) => reject(new Error(`holder exited ${code}`)));
    });
    const before = readFileSync(dbPath);

    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: join(root, 'second-home'),
      ECHO_CONTEXT_DB_PATH: dbPath,
      ECHO_CONTEXT_CAPTURE_CODEX: 'false',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
    });
    await expect(startContextRuntime({ ...config, port: 0 })).rejects.toThrow(
      new RegExp(`live writer \\(pid ${holder.pid}\\)`),
    );

    expect(holder.exitCode).toBeNull();
    expect(readFileSync(dbPath).equals(before)).toBe(true);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    const db = new Database(dbPath, { readonly: true });
    expect(db.pragma('user_version', { simple: true })).toBe(schemaVersion);
    db.close();
  });
});
