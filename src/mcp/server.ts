import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer, type Server as HttpServer } from 'node:http';
import { createLogger } from '../logging/index.js';
import { assertLoopbackHost } from '../runtime/config.js';
import {
  HealthTracker,
  type HealthSnapshot,
  type HealthSnapshotProvider,
} from '../runtime/health.js';
import type { Storage } from '../storage/interface.js';
import { ECHO_CONTEXT_VERSION } from '../version.js';
import {
  instrumentMcpServer,
  readRecentMcpCalls,
  type RecentMcpCallStatus,
} from './request-log.js';
import { registerEchoPing } from './tools/echo-ping.js';
import { registerEchoResolveMru } from './tools/echo-resolve-mru.js';
import { registerFindClusters } from './tools/find-clusters.js';
import { registerGetAtoms } from './tools/get-atoms.js';
import { registerSearchMemories } from './tools/search-memories.js';
import { registerWaitForNewTurns } from './tools/wait-for-new-turns.js';

const log = createLogger('mcp.server');

export interface McpServerHandle {
  stop: () => Promise<void>;
  port: number;
  url: string;
}

export interface StartMcpServerOptions {
  port?: number;
  host?: string;
  healthSnapshotProvider?: HealthSnapshotProvider;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function urlHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

class BodyTooLargeError extends Error {
  constructor() {
    super('request body exceeds limit');
  }
}

async function readJsonBody(req: import('node:http').IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new BodyTooLargeError();
    chunks.push(buf);
  }
  if (chunks.length === 0) return undefined;
  const raw = Buffer.concat(chunks).toString('utf8');
  if (raw.length === 0) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function methodNotAllowed(
  res: import('node:http').ServerResponse,
  method: string | undefined,
  allow = 'POST',
): void {
  res.statusCode = 405;
  res.setHeader('Allow', allow);
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: `Method Not Allowed: ${method ?? 'unknown'} (${allow} only)`,
      },
      id: null,
    }),
  );
}

function handleRecentCalls(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  url: URL,
): void {
  if (req.method !== 'GET') {
    methodNotAllowed(res, req.method, 'GET');
    return;
  }

  const since = parseNumberParam(url.searchParams.get('since'), 0);
  const until = parseNumberParam(url.searchParams.get('until'), Number.POSITIVE_INFINITY);
  const status = parseStatusParam(url.searchParams.get('status'));
  if (since === null || until === null || status === null) {
    res.statusCode = 400;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ error: 'invalid recent-calls query parameters' }));
    return;
  }

  res.statusCode = 200;
  res.setHeader('content-type', 'application/json');
  res.end(
    JSON.stringify({
      calls: readRecentMcpCalls({ since, until, ...(status !== undefined ? { status } : {}) }),
    }),
  );
}

async function handleHealthz(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  healthSnapshotProvider: HealthSnapshotProvider,
): Promise<void> {
  if (req.method !== 'GET') {
    methodNotAllowed(res, req.method, 'GET');
    return;
  }

  let snapshot: HealthSnapshot;
  try {
    snapshot = await healthSnapshotProvider();
  } catch (err) {
    const now = new Date().toISOString();
    snapshot = {
      schema_version: 1,
      status: 'unhealthy',
      started_at: now,
      updated_at: now,
      components: {
        health_snapshot_provider: {
          status: 'unhealthy',
          updated_at: now,
          message: 'health snapshot unavailable',
        },
      },
    };
    log.error('health_snapshot_failed', { message: (err as Error).message });
  }

  res.statusCode = snapshot.status === 'healthy' ? 200 : 503;
  res.setHeader('cache-control', 'no-store');
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(snapshot));
}

function parseNumberParam(raw: string | null, fallback: number): number | null {
  if (raw === null || raw === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStatusParam(raw: string | null): RecentMcpCallStatus | undefined | null {
  if (raw === null || raw === '') return undefined;
  if (raw === 'pending' || raw === 'ok' || raw === 'error') {
    return raw;
  }
  return null;
}

export async function startMcpServer(
  storage: Storage,
  options: StartMcpServerOptions = {},
): Promise<McpServerHandle> {
  const host = options.host ?? '127.0.0.1';
  // Checked where the socket is opened, so no caller can listen elsewhere.
  assertLoopbackHost(host);
  const requestedPort = options.port ?? 38478;
  const defaultHealthTracker = new HealthTracker({ initialStatus: 'healthy' });
  const healthSnapshotProvider =
    options.healthSnapshotProvider ?? (() => defaultHealthTracker.snapshot());

  let boundPort = requestedPort;

  // Stateless: each request gets its own McpServer and transport; storage is process-scoped.
  async function handlePost(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    body: unknown,
  ): Promise<void> {
    const mcp = new McpServer({ name: 'echo-context', version: ECHO_CONTEXT_VERSION });
    instrumentMcpServer(mcp);
    registerEchoPing(mcp);
    registerSearchMemories(mcp, storage);
    registerFindClusters(mcp, storage);
    registerGetAtoms(mcp, storage);
    registerWaitForNewTurns(mcp, storage);
    registerEchoResolveMru(mcp, storage);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    // A client that is gone gets no answer, so its work is cancelled.
    res.once('close', () => {
      if (!res.writableFinished) void mcp.close();
    });

    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } finally {
      await transport.close();
      await mcp.close();
    }
  }

  // Node looks for requests past their deadline only this often; its
  // default of 30 s would make the 5 s deadlines below 30.
  const httpServer: HttpServer = createServer({ connectionsCheckingInterval: 1_000 }, (req, res) => {
    void (async () => {
      // Every route reads or writes stored conversations. A browser page
      // whose hostname has been rebound to this address still sends its own
      // name as Host, so only the loopback names of this port are served.
      const requestHost = req.headers.host;
      if (
        requestHost !== `127.0.0.1:${boundPort}` &&
        requestHost !== `localhost:${boundPort}` &&
        requestHost !== `[::1]:${boundPort}`
      ) {
        res.statusCode = 403;
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: `Invalid Host header: ${requestHost ?? ''}`,
            },
            id: null,
          }),
        );
        return;
      }
      // These three paths are the whole surface.
      const url = new URL(req.url ?? '/', `http://${requestHost}`);
      if (url.pathname === '/healthz') {
        await handleHealthz(req, res, healthSnapshotProvider);
        return;
      }
      if (url.pathname === '/mcp/recent-calls') {
        handleRecentCalls(req, res, url);
        return;
      }
      if (url.pathname !== '/mcp') {
        res.statusCode = 404;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'not found' }));
        return;
      }

      if (req.method !== 'POST') {
        methodNotAllowed(res, req.method);
        return;
      }

      let body: unknown;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        if (err instanceof BodyTooLargeError) {
          res.statusCode = 413;
          res.setHeader('content-type', 'application/json');
          res.end(
            JSON.stringify({
              jsonrpc: '2.0',
              error: { code: -32000, message: 'request body too large' },
              id: null,
            }),
          );
          return;
        }
        throw err;
      }

      await handlePost(req, res, body);
    })().catch((err: unknown) => {
      log.error('handle_request_failed', {
        message: (err as Error).message,
      });
      if (!res.headersSent) {
        res.statusCode = 500;
        res.end();
      }
    });
  });
  httpServer.requestTimeout = 5_000;
  httpServer.headersTimeout = 5_000;
  httpServer.keepAliveTimeout = 1_000;

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      httpServer.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = (): void => {
      httpServer.removeListener('error', onError);
      resolve();
    };
    httpServer.once('error', onError);
    httpServer.once('listening', onListening);
    httpServer.listen(requestedPort, host);
  });

  const addr = httpServer.address();
  boundPort = typeof addr === 'object' && addr !== null ? addr.port : requestedPort;
  const url = `http://${urlHost(host)}:${boundPort}/mcp`;

  log.info('started', { port: boundPort, url, host });

  return {
    port: boundPort,
    url,
    stop: async () => {
      await new Promise<void>((resolve) => {
        httpServer.close(() => {
          resolve();
        });
        httpServer.closeAllConnections?.();
      });
      log.info('stopped', {});
    },
  };
}
