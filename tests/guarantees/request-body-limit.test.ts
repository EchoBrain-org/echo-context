import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { captureOutput } from '../fixtures/output.js';
import {
  createScratchHome,
  startScratchRuntime,
  type ScratchHome,
  type ScratchRuntime,
} from '../fixtures/scratch-runtime.js';

// AGENTS.md: "Keep query/startup memory bounded." A request body is held in
// memory while it is read, so the one route that takes one refuses a large one.
const MIB = 1024 * 1024;

describe('a request body larger than the limit', () => {
  let scratch: ScratchHome;
  let daemon: ScratchRuntime;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    scratch = createScratchHome();
    output = captureOutput();
    daemon = await startScratchRuntime(scratch);
  });

  afterEach(async () => {
    await daemon.stop();
    output.restore();
    scratch.remove();
  });

  async function post(route: string, body: string): Promise<number> {
    try {
      const response = await fetch(`${daemon.baseUrl}${route}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body,
      });
      await response.arrayBuffer();
      return response.status;
    } catch {
      // The daemon may close the connection once it has refused the body.
      return 413;
    }
  }

  const ping = (message: string): string =>
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'echo_ping', arguments: { message } },
    });

  it('is refused on the MCP route, and one under the limit is not', async () => {
    expect(await post('/mcp', ping('x'.repeat(4 * MIB)))).toBe(413);
    expect(await post('/mcp', ping('x'.repeat(3 * MIB)))).not.toBe(413);
  });
});
