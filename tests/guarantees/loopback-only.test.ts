import { spawnSync } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startMcpServer, type McpServerHandle } from '../../src/mcp/server.js';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { startContextRuntime } from '../../src/runtime/context-runtime.js';
import { MemoryStorage } from '../../src/storage/memory.js';
import { captureOutput } from '../fixtures/output.js';
import {
  createScratchHome,
  startScratchRuntime,
  type ScratchHome,
  type ScratchRuntime,
} from '../fixtures/scratch-runtime.js';

// AGENTS.md: "The runtime binds loopback only."

/** The address of every TCP socket this process is listening on, as the
 * operating system reports it: `127.0.0.1:38478`, `[::1]:38478`, `*:38478`. */
function listeningSockets(): string[] {
  const listed = spawnSync(
    '/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(process.pid), '-iTCP', '-sTCP:LISTEN', '-Fn'],
    { encoding: 'utf8' },
  );
  if (listed.error !== undefined) throw listed.error;
  return listed.stdout
    .split('\n')
    .filter((line) => line.startsWith('n'))
    .map((line) => line.slice(1))
    .sort();
}

const isLoopback = (socket: string): boolean =>
  socket.startsWith('127.0.0.1:') || socket.startsWith('[::1]:');

/** An address of this machine that other machines can reach, if it has one. */
const lanAddress = Object.values(networkInterfaces())
  .flatMap((addresses) => addresses ?? [])
  .find((address) => address.family === 'IPv4' && !address.internal)?.address;

const NOT_LOOPBACK = [
  '0.0.0.0',
  '::',
  '::ffff:0.0.0.0',
  '192.0.2.10',
  ...(lanAddress !== undefined ? [lanAddress] : []),
  '',
];

describe('the daemon listens on loopback only', () => {
  let scratch: ScratchHome;
  let daemon: ScratchRuntime | undefined;
  let server: McpServerHandle | undefined;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    scratch = createScratchHome();
    output = captureOutput();
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    await server?.stop();
    server = undefined;
    output.restore();
    scratch.remove();
  });

  it('opens no listening socket on any other address', async () => {
    expect(listeningSockets()).toEqual([]);

    daemon = await startScratchRuntime(scratch);

    const sockets = listeningSockets();
    expect(sockets).toEqual([`127.0.0.1:${daemon.runtime.mcp.port}`]);
    expect(sockets.every(isLoopback)).toBe(true);
  });

  it.each(['127.0.0.1', '::1', 'localhost'])('listens on %s when asked to', async (host) => {
    server = await startMcpServer(new MemoryStorage(), { port: 0, host });

    const sockets = listeningSockets();
    expect(sockets.length).toBeGreaterThan(0);
    expect(sockets.filter((socket) => !isLoopback(socket))).toEqual([]);
  });

  it.each(NOT_LOOPBACK)('a server asked to listen on "%s" refuses and opens no socket', async (host) => {
    await expect(
      startMcpServer(new MemoryStorage(), { port: 0, host }).then((handle) => {
        server = handle;
      }),
    ).rejects.toThrow(/loopback/);
    expect(listeningSockets()).toEqual([]);
  });

  it.each(NOT_LOOPBACK)('a daemon configured to listen on "%s" refuses and opens no socket', async (host) => {
    const config = { ...resolveContextRuntimeConfig(scratch.env), port: 0, host };

    await expect(
      startContextRuntime(config).then(async (runtime) => {
        await runtime.stop();
      }),
    ).rejects.toThrow(/loopback/);
    expect(listeningSockets()).toEqual([]);
  });

  it.each(NOT_LOOPBACK)('configuration refuses the host "%s"', (host) => {
    expect(() => resolveContextRuntimeConfig({ ECHO_CONTEXT_HOST: host })).toThrow(/loopback/);
  });
});
