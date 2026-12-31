import { afterEach, expect, it, vi } from 'vitest';
import { startMcpServer, type McpServerHandle } from '../../src/mcp/server.js';
import { TestStorage } from '../fixtures/storage.js';

let server: McpServerHandle | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

it('stops a search when its client disconnects', async () => {
  const storage = new TestStorage();
  // A range with no end, until the test ends it.
  let ended = false;
  const query = vi.spyOn(storage, 'query').mockImplementation(async () => ({
    events: [],
    next: ended ? null : { timestamp: '2026-01-01T00:00:00.000Z', id: 'more' },
  }));
  server = await startMcpServer(storage, { port: 0 });
  const client = new AbortController();
  const response = fetch(server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'search_memories', arguments: { query: 'absent' } },
    }),
    signal: client.signal,
  }).catch(() => undefined);
  try {
    await vi.waitFor(() => expect(query.mock.calls.length).toBeGreaterThan(3));

    client.abort();
    await response;

    await vi.waitFor(
      async () => {
        const reads = query.mock.calls.length;
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(query.mock.calls.length).toBe(reads);
      },
      { timeout: 2_000 },
    );
  } finally {
    ended = true;
  }
});
