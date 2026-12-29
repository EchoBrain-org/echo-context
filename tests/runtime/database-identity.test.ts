import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { startContextRuntime } from '../../src/runtime/context-runtime.js';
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

describe('database identity across a reboot', () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function managedConfig(deviceWhenInstalled: (dbPath: string) => number) {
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
      ECHO_CONTEXT_DATABASE_DIGEST: digestWithDevice(dbPath, deviceWhenInstalled(dbPath)),
    });
    return { ...config, port: 0 };
  }

  it('starts on its database when the device number is the one it was installed under', async () => {
    const config = managedConfig((dbPath) => statSync(dbPath).dev);
    const runtime = await startContextRuntime(config);
    await runtime.stop();
  });

  it.fails('starts on its database after the device number has changed', async () => {
    const config = managedConfig((dbPath) => statSync(dbPath).dev + 4);
    const runtime = await startContextRuntime(config);
    await runtime.stop();
  });

  it('refuses a different file at the configured path', async () => {
    const config = managedConfig((dbPath) => statSync(dbPath).dev);
    rmSync(config.dbPath);
    new SqliteStorage(join(config.dataDir, 'other.db')).close();
    new SqliteStorage(config.dbPath).close();
    await expect(startContextRuntime(config)).rejects.toThrow(
      /configured database digest does not match/,
    );
  });
});
