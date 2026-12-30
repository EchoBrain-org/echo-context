import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { startMcpServer, type McpServerHandle } from '../../src/mcp/server.js';
import { TestStorage } from '../fixtures/storage.js';

describe('a request that is never finished', () => {
  let server: McpServerHandle | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  /** Seconds until the server closes a connection that sent `bytes` and then nothing. */
  function closedAfter(port: number, bytes: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const socket = connect(port, '127.0.0.1', () => socket.write(bytes));
      socket.on('data', () => undefined);
      socket.once('close', () => resolve((Date.now() - started) / 1000));
      socket.once('error', reject);
    });
  }

  it('closes a POST /mcp whose body stops half-way within its five-second deadline', async () => {
    server = await startMcpServer(new TestStorage(), { port: 0 });
    const seconds = await closedAfter(
      server.port,
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\n` +
        'Content-Type: application/json\r\nContent-Length: 200\r\n\r\n{"jsonrpc":"2.0",',
    );
    expect(seconds).toBeGreaterThanOrEqual(4);
    expect(seconds).toBeLessThan(8);
  }, 20_000);

  it('closes a connection whose headers never end within the same deadline', async () => {
    server = await startMcpServer(new TestStorage(), { port: 0 });
    const seconds = await closedAfter(server.port, 'POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\n');
    expect(seconds).toBeLessThan(8);
  }, 20_000);
});
