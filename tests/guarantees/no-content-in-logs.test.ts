import { homedir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../src/logging/index.js';
import {
  beginRecentMcpCall,
  failRecentMcpCall,
  finishRecentMcpCall,
  readRecentMcpCalls,
  resetRecentMcpCallLogForTests,
} from '../../src/mcp/request-log.js';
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

// The logger reads its level once, when it is first loaded. Debug is the
// level at which a line is most likely to be logged whole.
vi.hoisted(() => {
  process.env['ECHO_CONTEXT_LOG_LEVEL'] = 'debug';
});

function session(provider: string) {
  return {
    id: `019f5f43-20f0-7000-8000-${provider === 'codex' ? '0000000000c1' : '0000000000c2'}`,
    turns: [
      // A reply that answers nothing, then a prompt that is never answered.
      { assistant: `orphan ${marker(`${provider}-orphan-reply`)}` },
      { user: `unanswered ${marker(`${provider}-unanswered-prompt`)}` },
      {
        user: `first ${marker(`${provider}-prompt`)}`,
        assistant: `reply ${marker(`${provider}-reply`)}`,
        tool: {
          name: 'Bash',
          args: { command: `echo ${marker(`${provider}-tool-argument`)}` },
          output: marker(`${provider}-tool-output`),
        },
      },
      // Malformed lines. A JSON parser quotes the line in its error message
      // for some shapes and not for others, so each shape is seeded.
      { raw: `{"type":"user","broken":"${marker(`${provider}-unterminated-string`)}` },
      { raw: `{"type":"user","broken": ${marker(`${provider}-unexpected-token`)}}` },
      { raw: `${marker(`${provider}-not-json`)} {"type":"user"}` },
      { raw: `{"type":"user"} ${marker(`${provider}-trailing-text`)}` },
      { raw: JSON.stringify(marker(`${provider}-bare-string`)) },
      { raw: JSON.stringify({ type: marker(`${provider}-unknown-type`), payload: marker(`${provider}-unknown-payload`) }) },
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
    resetRecentMcpCallLogForTests();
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

  it('records no argument text for any argument of any tool on the roster', async () => {
    daemon = await startScratchRuntime(scratch);
    const tools = await daemon.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(6);
    let argumentsSent = 0;
    for (const tool of tools) {
      const properties = Object.entries(tool.inputSchema.properties ?? {});
      const value = (name: string, type: string | undefined): unknown => {
        const text = marker(`${tool.name}-${name}`);
        if (type === 'array') return [text];
        if (type === 'object') return { [text]: text };
        if (type === 'number' || type === 'integer') return 1;
        if (type === 'boolean') return true;
        return text;
      };
      const everything = Object.fromEntries(
        properties.map(([name, schema]) => [name, value(name, schema.type)]),
      );
      const required = Object.fromEntries(
        (tool.inputSchema.required ?? []).map((name) => [name, everything[name]]),
      );
      const attempts = [
        everything,
        // One argument at a time, so a refusal of one cannot hide the rest,
        // and as text where the tool expects something else.
        ...properties.flatMap(([name]) => [
          { ...required, [name]: everything[name] },
          { ...required, [name]: marker(`${tool.name}-${name}-as-text`) },
        ]),
      ];
      for (const args of attempts) {
        await daemon.callTool(tool.name, args).catch(() => undefined);
      }
      argumentsSent += properties.length;
    }
    expect(argumentsSent).toBeGreaterThan(20);
    const recentCalls = await (await fetch(`${daemon.baseUrl}/mcp/recent-calls`)).text();
    await daemon.stop();
    daemon = undefined;

    expect(JSON.parse(recentCalls).calls.length).toBeGreaterThan(tools.length);
    expect(recentCalls).not.toContain('CANARY');
    expect(output.text()).not.toContain('CANARY');
  });

  it.each(['search_memories', 'find_clusters', 'get_atoms', 'echo_ping', 'wait_for_new_turns', 'echo_resolve_mru', 'a-tool-not-on-the-roster'])(
    'records no text of an error or a result of %s',
    (tool) => {
      const text = marker(`${tool}-result`);
      const thrown = beginRecentMcpCall(tool, {});
      failRecentMcpCall(thrown, tool, new Error(text));
      const refused = beginRecentMcpCall(tool, {});
      finishRecentMcpCall(refused, tool, { isError: true, content: [{ type: 'text', text }] });
      const answered = beginRecentMcpCall(tool, {});
      finishRecentMcpCall(answered, tool, {
        content: [{ type: 'text', text: JSON.stringify({ [text]: text, matches: [{ content: text }] }) }],
        structuredContent: { [text]: text, matches: [{ content: text }], warnings: [text] },
      });

      const recorded = JSON.stringify(readRecentMcpCalls());
      expect(recorded).toContain(tool);
      expect(recorded).not.toContain('CANARY');
    },
  );

  it('logs at debug level while these tests run', () => {
    createLogger('test').debug('probe');
    expect(output.text()).toContain('"level":"debug"');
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
        metadata: { note: marker('posted-metadata') },
      }),
    });
    expect(response.status).toBe(200);
    expect(await stored(marker('posted-content'))).toBe(true);
    await daemon.stop();
    daemon = undefined;

    expect(output.text().trim().split('\n').length).toBeGreaterThan(1);
    expect(output.text()).not.toContain('CANARY');
  });

  it('refuses an event on the capture route without logging anything the caller sent', async () => {
    daemon = await startScratchRuntime(scratch);
    const post = async (body: string): Promise<number> =>
      (
        await fetch(`${daemon!.baseUrl}/v1/capture`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
      ).status;
    const event = {
      source: 'api:granola',
      timestamp: '2026-07-20T00:00:01.000Z',
      content: marker('refused-content'),
    };
    const refused = [
      // A source that is not on the allowlist, of each kind.
      ...['api', 'fs', 'app', 'domain', 'git'].map((kind) => ({
        ...event,
        source: `${kind}:${marker(`refused-${kind}-source`)}`,
      })),
      { ...event, source: marker('refused-source-without-kind') },
      { ...event, source: `${marker('refused-source-kind')}:granola` },
      { ...event, timestamp: marker('refused-timestamp') },
      // A source the allowlist accepts by its prefix, in an event refused later.
      {
        ...event,
        source: `fs:${homedir()}/.codex/sessions/${marker('refused-allowed-path')}.jsonl`,
        timestamp: 'not a time',
      },
      { ...event, metadata: marker('refused-metadata') },
      { ...event, content: { text: marker('refused-content-object') } },
      [marker('refused-array')],
      marker('refused-string'),
    ];
    for (const body of refused) {
      const status = await post(JSON.stringify(body));
      expect(status, JSON.stringify(body)).toBeGreaterThanOrEqual(400);
      expect(status, JSON.stringify(body)).toBeLessThan(500);
    }
    expect(await post(`{"source": ${marker('refused-not-json')}`)).toBeGreaterThanOrEqual(400);
    expect(await stored(marker('refused-content'))).toBe(false);
    await daemon.stop();
    daemon = undefined;

    expect(output.text()).toContain('rejected');
    expect(output.text()).not.toContain('CANARY');
  });

  it('serves the other service routes without logging their request bodies', async () => {
    daemon = await startScratchRuntime(scratch);
    const bodies: Record<string, unknown> = {
      '/v1/search': { query: marker('route-search-query'), source_prefix: `fs:/${marker('route-search-prefix')}` },
      '/v1/clusters': { repo_path: `/tmp/${marker('route-clusters-repo')}`, group_by: marker('route-clusters-group') },
      '/v1/atoms': { atom_ids: [marker('route-atoms-id')], prefer: marker('route-atoms-prefer') },
      '/v1/wait': { source_prefix: `fs:/${marker('route-wait-prefix')}`, since: marker('route-wait-since'), timeout: 0 },
      [`/v1/${marker('route-unknown')}`]: { anything: marker('route-unknown-body') },
    };
    for (const [route, body] of Object.entries(bodies)) {
      for (const text of [JSON.stringify(body), `{"query": ${marker('route-not-json')}`]) {
        await fetch(`${daemon.baseUrl}${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: text,
        });
      }
    }
    await fetch(`${daemon.baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: `{"jsonrpc":"2.0","id":1,"method": ${marker('mcp-not-json')}`,
    });
    await daemon.callTool(marker('unknown-tool'), { text: marker('unknown-tool-argument') }).catch(() => undefined);
    await daemon.stop();
    daemon = undefined;

    expect(output.text()).not.toContain('CANARY');
  });
});
