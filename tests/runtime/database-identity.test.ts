import { createHash } from 'node:crypto';
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { copyDatabaseForContext } from '../../src/migration/copy-database.js';
import { assertCopyContainsCurrentLegacy } from '../../src/migration/copy-lineage.js';
import {
  databaseIdentityDigest,
  databaseIdentityMatches,
} from '../../src/runtime/artifact-identity.js';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { startContextRuntime } from '../../src/runtime/context-runtime.js';
import { readDatabaseId } from '../../src/storage/database-id.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { ECHO_CONTEXT_VERSION } from '../../src/version.js';

vi.mock('../../src/runtime/promotion-receipt.js', () => ({
  verifyPromotionReceipt: (input: {
    expectedArtifactDigest: string;
    expectedPromotionReceiptDigest: string;
  }) => ({
    receipt: {
      version: ECHO_CONTEXT_VERSION,
      artifactDigest: input.expectedArtifactDigest,
    },
    receiptDigest: input.expectedPromotionReceiptDigest,
  }),
}));

/** The digest releases up to beta.11 stored: path, device number, inode. */
function digestWithDevice(dbPath: string, device: number): string {
  return createHash('sha256')
    .update(`${realpathSync(dbPath)}\0${device}\0${statSync(dbPath).ino}`)
    .digest('hex');
}

const fileDigest = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex');

describe('database identity', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A service installed on a new database: its plist names the id in it. */
  function managedConfig() {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-db-identity-'));
    roots.push(root);
    const dbPath = join(root, 'data', 'context.db');
    new SqliteStorage(dbPath).close();
    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: root,
      ECHO_CONTEXT_CAPTURE_CODEX: 'false',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
      ECHO_CONTEXT_INSTANCE_NONCE: 'nonce',
      ECHO_CONTEXT_ARTIFACT_DIGEST: 'a'.repeat(64),
      ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST: 'c'.repeat(64),
      ECHO_CONTEXT_DATABASE_ID: readDatabaseId(dbPath) ?? '',
    });
    return { ...config, port: 0 };
  }

  it('gives every database its own id, once', () => {
    const { dbPath, dataDir } = managedConfig();
    const id = readDatabaseId(dbPath);
    expect(id).toMatch(/^[a-f0-9]{32}$/);
    new SqliteStorage(dbPath).close();
    expect(readDatabaseId(dbPath)).toBe(id);
    const other = join(dataDir, 'other.db');
    new SqliteStorage(other).close();
    expect(readDatabaseId(other)).not.toBe(id);
    expect(readDatabaseId(join(dataDir, 'absent.db'))).toBeNull();
  });

  it('starts on its database', async () => {
    const runtime = await startContextRuntime(managedConfig());
    expect(runtime.health().components['runtime']?.details).toMatchObject({
      database_id: runtime.config.identity.databaseId,
    });
    await runtime.stop();
  });

  it('accepts a backup of its database restored as another file', async () => {
    const config = managedConfig();
    const inodeBefore = statSync(config.dbPath).ino;
    const backup = join(config.dataDir, 'backup.db');
    const source = new Database(config.dbPath);
    await source.backup(backup);
    source.close();
    rmSync(config.dbPath);
    renameSync(backup, config.dbPath);
    expect(statSync(config.dbPath).ino).not.toBe(inodeBefore);

    const runtime = await startContextRuntime(config);
    await runtime.stop();
  });

  it('refuses a different database at the configured path and leaves it as it was', async () => {
    const config = managedConfig();
    rmSync(config.dbPath);
    new SqliteStorage(config.dbPath).close();
    const before = fileDigest(config.dbPath);

    await expect(startContextRuntime(config)).rejects.toThrow(
      /is not the one this service was installed on/,
    );
    expect(fileDigest(config.dbPath)).toBe(before);
  });

  it('refuses a database from before the id without migrating it', async () => {
    const config = managedConfig();
    const db = new Database(config.dbPath);
    db.exec('DROP TABLE context_database');
    db.pragma('user_version = 7');
    db.close();

    await expect(startContextRuntime(config)).rejects.toThrow(/its id is absent/);
    const after = new Database(config.dbPath, { readonly: true });
    expect(after.pragma('user_version', { simple: true })).toBe(7);
    after.close();
  });

  it('accepts its own digest and an earlier release\'s digest under any device number', () => {
    const { dbPath } = managedConfig();
    const device = statSync(dbPath).dev;
    expect(databaseIdentityMatches(dbPath, databaseIdentityDigest(dbPath))).toBe(true);
    for (const stored of [device, device + 4, device - 2]) {
      expect(databaseIdentityMatches(dbPath, digestWithDevice(dbPath, stored))).toBe(true);
    }
    const other = join(dbPath, '..', 'other.db');
    new SqliteStorage(other).close();
    expect(databaseIdentityMatches(dbPath, databaseIdentityDigest(other))).toBe(false);
    expect(databaseIdentityMatches(dbPath, digestWithDevice(other, device))).toBe(false);
  });

  it('accepts a copy whose lineage was recorded under another device number', async () => {
    const { dbPath: source } = managedConfig();
    const copy = join(source, '..', 'copy', 'context.db');
    await copyDatabaseForContext(source, copy);
    const db = new Database(copy);
    db.prepare('UPDATE context_copy_lineage SET source_database_digest = ?').run(
      digestWithDevice(source, statSync(source).dev + 4),
    );
    db.close();
    expect(() => assertCopyContainsCurrentLegacy(source, copy)).not.toThrow();

    const unrelated = join(source, '..', 'unrelated.db');
    new SqliteStorage(unrelated).close();
    expect(() => assertCopyContainsCurrentLegacy(unrelated, copy)).toThrow(
      /sourceDatabaseDigest no longer matches/,
    );
  });
});
