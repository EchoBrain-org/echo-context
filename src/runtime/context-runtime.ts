import { chmodSync, mkdirSync } from 'node:fs';
import {
  captureAdapterStatus,
  createCaptureAdapterRegistrations,
} from '../context-adapters/registry.js';
import { createLogger } from '../logging/index.js';
import { startMcpServer, type McpServerHandle } from '../mcp/server.js';
import { SqliteStorage } from '../storage/sqlite.js';
import { assertWalFitsDatabase } from '../storage/wal-fit.js';
import type { ContextRuntimeConfig } from './config.js';
import { HealthTracker, type HealthSnapshot } from './health.js';
import {
  ECHO_CONTEXT_NODE_VERSION,
  ECHO_CONTEXT_VERSION,
} from '../version.js';
import { fileURLToPath } from 'node:url';
import {
  acquireDatabaseAuthority,
  type DatabaseAuthorityLock,
} from './database-authority.js';
import { readDatabaseId } from '../storage/database-id.js';
import { verifyPromotionReceipt } from './promotion-receipt.js';
import { createCaptureAdapterRunner } from './capture-adapter-runner.js';

const log = createLogger('runtime.context');

export interface ContextRuntimeHandle {
  config: ContextRuntimeConfig;
  captureStatus: Readonly<Record<string, boolean>>;
  health: () => HealthSnapshot;
  mcp: McpServerHandle;
  stop: () => Promise<void>;
}

async function settleStop(name: string, stop: () => Promise<void>): Promise<void> {
  try {
    await stop();
  } catch (err) {
    log.error('component_stop_failed', { name, message: (err as Error).message });
  }
}

/**
 * The MCP socket opens while health is still `starting`; capture adapters
 * are then started and caught up one at a time so cold-start work does not
 * multiply memory pressure.
 */
export async function startContextRuntime(
  config: ContextRuntimeConfig,
): Promise<ContextRuntimeHandle> {
  if (process.versions.node !== ECHO_CONTEXT_NODE_VERSION) {
    throw new Error(
      `echo-context requires Node ${ECHO_CONTEXT_NODE_VERSION}; running ${process.versions.node}`,
    );
  }
  const identityValues = [
    config.identity.instanceNonce,
    config.identity.artifactDigest,
    config.identity.promotionReceiptDigest,
    config.identity.databaseId,
  ];
  const exactLaunch = identityValues.some((value) => value !== null);
  if (exactLaunch && identityValues.some((value) => value === null)) {
    throw new Error(
      'exact launch requires instance, artifact, promotion receipt, and database identity',
    );
  }
  const { artifactDigest, promotionReceiptDigest } = config.identity;
  if (exactLaunch) {
    // Every start re-hashes the package's own files and the whole installed
    // tree, bundled dependencies and native binary included, against the
    // receipt its plist names. Only the tarball is left to install and upgrade.
    let version: string;
    try {
      version = verifyPromotionReceipt({
        startPath: fileURLToPath(import.meta.url),
        expectedArtifactDigest: artifactDigest as string,
        expectedPromotionReceiptDigest: promotionReceiptDigest as string,
        tarball: false,
      }).receipt.version;
    } catch (err) {
      throw new Error(
        `this release is not the one this service was installed with: ` +
          `${(err as Error).message}; install the reviewed release again: its install ` +
          `--replace with its two digests (and --label for another label) keeps this ` +
          `service's port and database`,
      );
    }
    if (version !== ECHO_CONTEXT_VERSION) {
      throw new Error('verified package version does not match runtime version');
    }
  }
  const databaseId = config.identity.databaseId;
  // Compose provider bindings before acquiring process-owned resources.
  const captureRegistrations = createCaptureAdapterRegistrations(
    config.capture,
  );
  const captureStatus = captureAdapterStatus(captureRegistrations);
  mkdirSync(config.home, { recursive: true, mode: 0o700 });
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  chmodSync(config.home, 0o700);
  chmodSync(config.dataDir, 0o700);
  const health = new HealthTracker({ initialStatus: 'starting' });
  const runtimeDetails = {
    version: ECHO_CONTEXT_VERSION,
    instance_nonce: config.identity.instanceNonce,
    artifact_digest: artifactDigest,
    promotion_receipt_digest: promotionReceiptDigest,
    database_id: databaseId,
  };
  health.setComponent('runtime', 'starting', {
    details: runtimeDetails,
  });
  const captureRunner = createCaptureAdapterRunner(
    captureRegistrations,
    {
      onStopError: (name, err) => {
        log.error('component_stop_failed', {
          name,
          message: (err as Error).message,
        });
      },
    },
  );
  let storage: SqliteStorage | undefined;
  let databaseAuthority: DatabaseAuthorityLock | undefined;
  let mcp: McpServerHandle | undefined;
  let stopped = false;

  function observedHealth(): HealthSnapshot {
    return captureRunner.observe(health.snapshot());
  }

  try {
    // Opening the database writes its log into it, so look first.
    assertWalFitsDatabase(config.dbPath);
    // Read before anything is written: a database that is not the one this
    // service was installed on is left exactly as it was found.
    if (databaseId !== null) {
      const found = readDatabaseId(config.dbPath);
      if (found !== databaseId) {
        throw new Error(
          `the database at ${config.dbPath} is not the one this service was installed on ` +
            `(its id is ${found ?? 'absent'}, the service expects ${databaseId}); ` +
            `restore the right database, or accept this one: install --replace with the ` +
            `release's two digests (and --label for another label) keeps this service's ` +
            `port and database path`,
        );
      }
    }
    // Own the database before opening storage, which migrates it: a daemon
    // refused here has not touched a database another daemon is serving.
    databaseAuthority = acquireDatabaseAuthority(config.dbPath) ?? undefined;
    storage = new SqliteStorage(config.dbPath);
    const startupStorage = storage;
    databaseAuthority ??= acquireDatabaseAuthority(config.dbPath) ?? undefined;
    if (databaseAuthority === undefined) {
      throw new Error('context database has no writer row after migration');
    }
    health.setComponent('storage', 'healthy');
    mcp = await startMcpServer(startupStorage, {
      host: config.host,
      port: config.port,
      healthSnapshotProvider: observedHealth,
    });
    health.setComponent('mcp', 'healthy');

    const startupUnhealthy = await captureRunner.start(startupStorage, health);

    health.setComponent('runtime', startupUnhealthy ? 'unhealthy' : 'healthy', {
      details: runtimeDetails,
    });
    health.transition(startupUnhealthy ? 'unhealthy' : 'healthy');
  } catch (err) {
    health.transition('unhealthy');
    health.setComponent('startup', 'unhealthy', (err as Error).message);
    await Promise.all([
      captureRunner.stop(),
      ...(mcp !== undefined ? [settleStop('mcp', mcp.stop)] : []),
    ]);
    storage?.close();
    databaseAuthority?.release();
    throw err;
  }

  if (mcp === undefined || storage === undefined) {
    await Promise.all([
      ...(mcp !== undefined ? [settleStop('mcp', mcp.stop)] : []),
    ]);
    storage?.close();
    databaseAuthority?.release();
    throw new Error('context runtime startup completed without required resources');
  }
  const runningMcp = mcp;
  const runningStorage = storage;

  return {
    config,
    captureStatus,
    mcp: runningMcp,
    health: observedHealth,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      health.transition('stopping');
      await captureRunner.stop();
      await settleStop('mcp', runningMcp.stop);
      runningStorage.close();
      databaseAuthority?.release();
        log.info('stopped', {});
    },
  };
}

export async function runContextDaemon(config: ContextRuntimeConfig): Promise<void> {
  const runtime = await startContextRuntime(config);
  log.info('ready', {
    url: runtime.mcp.url,
    db_path: config.dbPath,
    capture: runtime.captureStatus,
  });

  await new Promise<void>((resolve) => {
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      void runtime.stop().finally(resolve);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}
