import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startMcpServer, type McpServerHandle } from '../../src/mcp/server.js';
import { MemoryStorage } from '../../src/storage/memory.js';

interface Route {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
  /** Status a loopback client gets for this request. */
  ok: number;
}

const ROUTES: Route[] = [
  { method: 'GET', path: '/healthz', ok: 200 },
  { method: 'GET', path: '/mcp/recent-calls', ok: 200 },
  {
    method: 'POST',
    path: '/mcp',
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    ok: 200,
  },
  { method: 'GET', path: '/v1/ping', ok: 200 },
  {
    method: 'POST',
    path: '/v1/capture',
    body: {
      source: 'api:granola',
      timestamp: '2026-07-20T12:00:00.000Z',
      content: 'written through the service API',
    },
    ok: 200,
  },
  { method: 'POST', path: '/v1/search', body: { query: 'service' }, ok: 200 },
  { method: 'POST', path: '/v1/clusters', body: {}, ok: 200 },
  { method: 'POST', path: '/v1/atoms', body: { atom_ids: ['missing'] }, ok: 200 },
  {
    method: 'POST',
    path: '/v1/wait',
    body: {
      sources: ['api:granola'],
      since: '2026-07-20T12:00:00.000Z',
      timeout: 0,
    },
    ok: 200,
  },
  // An unknown path is refused like any other before it is routed.
  { method: 'GET', path: '/anything-else', ok: 405 },
];

describe('Host header validation', () => {
  let handle: McpServerHandle;
  let storage: MemoryStorage;

  beforeEach(async () => {
    storage = new MemoryStorage();
    handle = await startMcpServer(storage, { port: 0 });
  });

  afterEach(async () => {
    await handle.stop();
  });

  function send(route: Route, host: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const payload = route.body === undefined ? undefined : JSON.stringify(route.body);
      const req = request(
        {
          host: '127.0.0.1',
          port: handle.port,
          method: route.method,
          path: route.path,
          setHost: false,
          headers: {
            host,
            accept: 'application/json, text/event-stream',
            ...(payload !== undefined
              ? {
                  'content-type': 'application/json',
                  'content-length': Buffer.byteLength(payload),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
          );
        },
      );
      req.on('error', reject);
      req.end(payload);
    });
  }

  it.each(ROUTES.filter((route) => route.path === '/mcp'))(
    'refuses $method $path under a Host that is not this loopback endpoint',
    async (route) => {
      const response = await send(route, `evil.example:${handle.port}`);
      expect(response.status).toBe(403);
    },
  );

  it.fails.each(ROUTES.filter((route) => route.path !== '/mcp'))(
    'refuses $method $path under a Host that is not this loopback endpoint',
    async (route) => {
      for (const host of [
        `evil.example:${handle.port}`,
        'evil.example',
        `127.0.0.1.evil.example:${handle.port}`,
        `127.0.0.1:${handle.port + 1}`,
      ]) {
        const response = await send(route, host);
        expect([host, response.status]).toEqual([host, 403]);
        expect(response.body).toContain('Invalid Host header');
      }
      expect(await storage.count()).toBe(0);
    },
  );

  it.each(ROUTES)('serves $method $path to a loopback client', async (route) => {
    for (const host of [
      `127.0.0.1:${handle.port}`,
      `localhost:${handle.port}`,
      `[::1]:${handle.port}`,
    ]) {
      const response = await send(route, host);
      expect([host, response.status]).toEqual([host, route.ok]);
    }
  });
});
