import { afterEach, describe, expect, it, vi } from 'vitest';
import { startMcpServer, type McpServerHandle } from '../../src/mcp/server.js';
import { TestStorage } from '../fixtures/storage.js';

/** Every tool that scans a range, with a call that scans. */
const SCANNING: Record<string, Record<string, unknown>> = {
  search_memories: { query: 'absent' },
  find_clusters: { since: '2026-01-01T00:00:00Z' },
  echo_resolve_mru: { sources: ['codex'] },
  wait_for_new_turns: { sources: ['codex'], since: '2026-01-01T00:00:00Z' },
};
/** Tools whose work is bounded by their input. */
const NOT_SCANNING = ['echo_ping', 'get_atoms'];

let server: McpServerHandle | undefined;
afterEach(async () => {
  await server?.stop();
  server = undefined;
});

function post(url: string, method: string, params: unknown, signal?: AbortSignal): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    ...(signal === undefined ? {} : { signal }),
  });
}

describe('a client that disconnects', () => {
  it('is tested against every tool the server has', async () => {
    server = await startMcpServer(new TestStorage(), { port: 0 });
    const listed = (await (await post(server.url, 'tools/list', {})).json()) as {
      result: { tools: { name: string }[] };
    };
    expect(listed.result.tools.map((tool) => tool.name).sort()).toEqual(
      [...Object.keys(SCANNING), ...NOT_SCANNING].sort(),
    );
  });

  it.each(Object.entries(SCANNING))('stops the scan of %s', async (name, args) => {
    const storage = new TestStorage();
    // A range with no end, until the test ends it.
    let ended = false;
    const query = vi.spyOn(storage, 'query').mockImplementation(async () => ({
      events: [],
      next: ended ? null : { timestamp: '2026-01-01T00:00:00.000Z', id: 'more' },
    }));
    server = await startMcpServer(storage, { port: 0 });
    const client = new AbortController();
    const response = post(server.url, 'tools/call', { name, arguments: args }, client.signal).catch(
      () => undefined,
    );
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
});
