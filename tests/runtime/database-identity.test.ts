import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { startContextRuntime } from '../../src/runtime/context-runtime.js';
import { readDatabaseId } from '../../src/storage/database-id.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { ECHO_CONTEXT_VERSION } from '../../src/version.js';

// The release here digests to 'a' repeated; its own tests cover the hashing.
const release = vi.hoisted(() => ({ treeChanged: false, checks: [] as unknown[] }));
vi.mock('../../src/runtime/promotion-receipt.js', () => ({
  verifyPromotionReceipt: (input: {
    expectedArtifactDigest: string;
    expectedPromotionReceiptDigest: string;
    tarball?: boolean;
  }) => {
    release.checks.push(input.tarball);
    if (input.expectedArtifactDigest !== 'a'.repeat(64)) {
      throw new Error('promotion receipt artifact digest mismatch');
    }
    if (release.treeChanged) throw new Error('installed tree does not match the promotion receipt');
    return {
      receipt: { version: ECHO_CONTEXT_VERSION, artifactDigest: input.expectedArtifactDigest },
      receiptDigest: input.expectedPromotionReceiptDigest,
    };
  },
}));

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

  it('refuses to start when the package files are not the artifact it was installed with', async () => {
    const config = managedConfig();
    const installedWith = { ...config.identity, artifactDigest: 'b'.repeat(64) };

    await expect(startContextRuntime({ ...config, identity: installedWith })).rejects.toThrow(
      /this release is not the one this service was installed with.*artifact digest mismatch/,
    );
  });

  it('refuses to start when a file of the installed tree has changed, and needs no tarball', async () => {
    const config = managedConfig();
    release.checks.length = 0;
    release.treeChanged = true;
    try {
      await expect(startContextRuntime(config)).rejects.toThrow(
        /this release is not the one this service was installed with.*installed tree/,
      );
    } finally {
      release.treeChanged = false;
    }
    expect(release.checks).toEqual([false]);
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
});
