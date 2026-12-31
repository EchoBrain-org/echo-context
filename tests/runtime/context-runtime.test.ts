import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { startContextRuntime } from '../../src/runtime/context-runtime.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

describe('context runtime resource transaction', () => {
  const roots: string[] = [];
  let occupied: Server | undefined;

  afterEach(async () => {
    if (occupied !== undefined) {
      await new Promise<void>((resolve) => occupied!.close(() => resolve()));
      occupied = undefined;
    }
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('releases the database when MCP binding fails, so the next start is not refused', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-runtime-'));
    roots.push(root);
    occupied = createServer();
    await new Promise<void>((resolve) => occupied!.listen(0, '127.0.0.1', resolve));
    const address = occupied.address();
    if (typeof address !== 'object' || address === null) throw new Error('missing test address');

    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: root,
      ECHO_CONTEXT_PORT: String(address.port),
      ECHO_CONTEXT_CAPTURE_CODEX: 'false',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
    });
    await expect(startContextRuntime(config)).rejects.toMatchObject({ code: 'EADDRINUSE' });
    await new Promise<void>((resolve) => occupied!.close(() => resolve()));
    occupied = undefined;
    const runtime = await startContextRuntime({ ...config, port: 0 });
    await runtime.stop();
  });

  it('refuses a second daemon on the same home and database, by the database\'s writer row alone', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-runtime-'));
    roots.push(root);
    const config = {
      ...resolveContextRuntimeConfig({
        ECHO_CONTEXT_HOME: root,
        ECHO_CONTEXT_CAPTURE_CODEX: 'false',
        ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
      }),
      port: 0,
    };
    const first = await startContextRuntime(config);
    try {
      await expect(startContextRuntime(config)).rejects.toThrow(/already has a live writer/);
      expect(first.health().status).toBe('healthy');
    } finally {
      await first.stop();
    }
    expect(existsSync(join(root, 'daemon.pid'))).toBe(false);
  });

  it('rejects a partial exact-launch identity before opening runtime state', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-runtime-'));
    roots.push(root);
    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: root,
      ECHO_CONTEXT_ARTIFACT_DIGEST: 'a'.repeat(64),
      ECHO_CONTEXT_CAPTURE_CODEX: 'false',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
    });
    await expect(startContextRuntime(config)).rejects.toThrow(
      /exact launch requires instance, artifact, promotion receipt, and database identity/,
    );
    expect(existsSync(config.dbPath)).toBe(false);
  });

  it('refuses to start on a database file that was copied over beside the log of a killed daemon', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-runtime-'));
    roots.push(root);
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const address = probe.address();
    if (typeof address !== 'object' || address === null) throw new Error('missing test address');
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: root,
      ECHO_CONTEXT_PORT: String(address.port),
      ECHO_CONTEXT_CAPTURE_CODEX: 'false',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'false',
    });
    const store = async (storage: SqliteStorage, from: number, to: number): Promise<void> => {
      for (let n = from; n < to; n += 1) {
        await storage.append({
          source: 'fs:/sessions/a.jsonl',
          timestamp: new Date(Date.UTC(2026, 4, 1) + n * 1_000).toISOString(),
          content: `${n} ${'x'.repeat(3_000)}`,
        });
      }
    };
    const first = new SqliteStorage(config.dbPath);
    await store(first, 0, 300);
    first.close();
    const backup = join(root, 'backup.db');
    copyFileSync(config.dbPath, backup);
    // A daemon that stores much more and is then killed: its log stays.
    const killed = new SqliteStorage(config.dbPath);
    await store(killed, 300, 2_000);
    const log = join(root, 'left.db-wal');
    copyFileSync(`${config.dbPath}-wal`, log);
    killed.close();
    copyFileSync(backup, config.dbPath);
    copyFileSync(log, `${config.dbPath}-wal`);
    const sha = (path: string): string =>
      createHash('sha256').update(readFileSync(path)).digest('hex');

    await expect(startContextRuntime(config)).rejects.toThrow(
      /context\.db-wal does not belong to this database file/,
    );
    expect(sha(config.dbPath)).toBe(sha(backup));

    rmSync(`${config.dbPath}-wal`);
    const runtime = await startContextRuntime(config);
    expect(runtime.health().status).toBe('healthy');
    await runtime.stop();
    const restored = new SqliteStorage(config.dbPath);
    expect(await restored.count()).toBe(300);
    restored.close();
  }, 60_000);
});
