import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { waitFor } from '../fixtures/jsonl.js';
import { captureOutput } from '../fixtures/output.js';
import {
  createScratchHome,
  startScratchRuntime,
  type ScratchHome,
  type ScratchRuntime,
} from '../fixtures/scratch-runtime.js';
import { seedClaudeSession, seedCodexSession } from '../fixtures/sessions.js';

// AGENTS.md: "Never put product credentials in this package, its plist, logs,
// or evidence." The daemon cannot tell a credential from other text, so what
// it guarantees is stronger: nothing a session or a caller says reaches the
// log or the record of recent calls. Each marker below stands for such text.
const marker = (where: string): string => `CANARY-${where}-5f1c9e`;

function session(provider: string) {
  return {
    id: `019f5f43-20f0-7000-8000-${provider === 'codex' ? '0000000000c1' : '0000000000c2'}`,
    turns: [
      {
        user: `first ${marker(`${provider}-prompt`)}`,
        assistant: `reply ${marker(`${provider}-reply`)}`,
        tool: {
          name: 'Bash',
          args: { command: `echo ${marker(`${provider}-tool-argument`)}` },
          output: marker(`${provider}-tool-output`),
        },
      },
      { raw: `{"type":"user","broken":"${marker(`${provider}-malformed-line`)}` },
      {
        user: `second ${marker(`${provider}-second-prompt`)}`,
        assistant: `done ${marker(`${provider}-second-reply`)}`,
      },
    ],
  };
}

describe('nothing a session or a caller says reaches the logs', () => {
  let scratch: ScratchHome;
  let daemon: ScratchRuntime | undefined;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(() => {
    scratch = createScratchHome();
    output = captureOutput();
  });

  afterEach(async () => {
    await daemon?.stop();
    daemon = undefined;
    output.restore();
    scratch.remove();
  });

  async function stored(text: string): Promise<boolean> {
    return (await daemon!.search(text)).some((match) => match.content.includes(text));
  }

  it('captures both providers and serves tool calls without logging their text', async () => {
    seedCodexSession(scratch.codexSessionsDir, session('codex'));
    seedClaudeSession(scratch.claudeProjectsDir, session('claude'));
    daemon = await startScratchRuntime(scratch);

    // The text was captured: the log is silent about it, not empty of work.
    for (const provider of ['codex', 'claude']) {
      await waitFor(() => stored(marker(`${provider}-prompt`)));
      await waitFor(() => stored(marker(`${provider}-second-reply`)));
    }

    await daemon.callTool('echo_ping', { message: marker('ping-message') });
    await daemon.callTool('search_memories', {
      query: marker('search-query'),
      repo_path: `/tmp/${marker('repo-path')}`,
    });
    await daemon.callTool('search_memories', { source_prefix: `fs:/${marker('source-prefix')}` });
    await daemon.callTool('get_atoms', { atom_ids: [marker('atom-id')] });
    // Arguments the tools reject are not recorded either.
    await daemon.callTool('search_memories', { query: 'x', since: marker('since') }).catch(() => undefined);
    await daemon.callTool('find_clusters', { group_by: marker('group-by') }).catch(() => undefined);
    await daemon.callTool('get_atoms', { atom_ids: ['x'], prefer: marker('prefer') }).catch(() => undefined);
    await daemon.callTool('find_clusters', { repo_path: `/tmp/${marker('cluster-repo')}` });
    await daemon.callTool('wait_for_new_turns', {
      source_prefix: `fs:/${marker('wait-prefix')}`,
      since: new Date().toISOString(),
      timeout: 0,
    });
    const recentCalls = await (await fetch(`${daemon.baseUrl}/mcp/recent-calls`)).text();
    await daemon.stop();
    daemon = undefined;

    const logged = output.text();
    expect(logged.trim().split('\n').length).toBeGreaterThan(1);
    expect(logged).not.toContain('CANARY');
    expect(JSON.parse(recentCalls).calls.length).toBeGreaterThanOrEqual(6);
    expect(recentCalls).not.toContain('CANARY');
  });

  it('accepts an event on the capture route without logging its content', async () => {
    daemon = await startScratchRuntime(scratch);
    const response = await fetch(`${daemon.baseUrl}/v1/capture`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        source: 'api:granola',
        timestamp: '2026-07-20T00:00:01.000Z',
        content: marker('posted-content'),
      }),
    });
    expect(response.status).toBe(200);
    expect(await stored(marker('posted-content'))).toBe(true);
    await daemon.stop();
    daemon = undefined;

    expect(output.text().trim().split('\n').length).toBeGreaterThan(1);
    expect(output.text()).not.toContain('CANARY');
  });
});
