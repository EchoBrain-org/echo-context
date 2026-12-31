import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { CAPTURE_OPTIONS } from '../context-adapters/registry.js';

export const DEFAULT_CONTEXT_PORT = 38478;
export const DEFAULT_CONTEXT_HOST = '127.0.0.1';

/** Per capturing provider, by its app name: whether it is captured, and
 * from which folder. */
export type CaptureRuntimeConfig = Readonly<
  Record<string, { readonly enabled: boolean; readonly directory: string }>
>;

export interface ContextRuntimeConfig {
  home: string;
  dataDir: string;
  dbPath: string;
  host: string;
  port: number;
  capture: CaptureRuntimeConfig;
  identity: {
    instanceNonce: string | null;
    artifactDigest: string | null;
    promotionReceiptDigest: string | null;
    databaseId: string | null;
  };
}

function readBoolean(env: NodeJS.ProcessEnv, key: string, fallback: boolean): boolean {
  const raw = env[key];
  if (raw === undefined || raw.length === 0) return fallback;
  if (raw === '1' || raw.toLowerCase() === 'true') return true;
  if (raw === '0' || raw.toLowerCase() === 'false') return false;
  throw new Error(`${key} must be true, false, 1, or 0`);
}

function readPort(env: NodeJS.ProcessEnv): number {
  const raw = env['ECHO_CONTEXT_PORT'];
  if (raw === undefined || raw.length === 0) return DEFAULT_CONTEXT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error('ECHO_CONTEXT_PORT must be an integer between 1 and 65535');
  }
  return port;
}

export function assertLoopbackHost(host: string): void {
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
    throw new Error('ECHO Context only binds to a loopback host');
  }
}

export function resolveContextRuntimeConfig(
  env: NodeJS.ProcessEnv = process.env,
): ContextRuntimeConfig {
  const userHome = homedir();
  const home = resolve(env['ECHO_CONTEXT_HOME'] ?? join(userHome, '.echo-context'));
  const dataDir = resolve(env['ECHO_CONTEXT_DATA_DIR'] ?? join(home, 'data'));
  const dbPath = resolve(env['ECHO_CONTEXT_DB_PATH'] ?? join(dataDir, 'context.db'));
  const host = env['ECHO_CONTEXT_HOST'] ?? DEFAULT_CONTEXT_HOST;
  assertLoopbackHost(host);

  return {
    home,
    dataDir,
    dbPath,
    host,
    port: readPort(env),
    capture: Object.fromEntries(
      CAPTURE_OPTIONS.map((option) => [
        option.app,
        {
          enabled: readBoolean(env, option.toggleEnv, true),
          directory: resolve(
            env[option.directoryEnv] ?? join(userHome, ...option.defaultDirectory),
          ),
        },
      ]),
    ),
    identity: {
      instanceNonce: env['ECHO_CONTEXT_INSTANCE_NONCE'] ?? null,
      artifactDigest: env['ECHO_CONTEXT_ARTIFACT_DIGEST'] ?? null,
      promotionReceiptDigest:
        env['ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST'] ?? null,
      databaseId: env['ECHO_CONTEXT_DATABASE_ID'] ?? null,
    },
  };
}
