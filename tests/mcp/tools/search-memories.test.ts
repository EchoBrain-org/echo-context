import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { RESULT_BYTE_CEILING } from '../../../src/mcp/wire-shape/caps.js';
import {
  SEARCH_SCAN_PAGE_ROWS,
  searchMemories,
  type SearchResult,
} from '../../../src/mcp/tools/search-memories.js';
import { startMcpServer, type McpServerHandle } from '../../../src/mcp/server.js';
import { getAtoms } from '../../../src/mcp/tools/get-atoms.js';
import { TestStorage } from '../../fixtures/storage.js';
import type { CaptureEvent } from '../../../src/storage/interface.js';
import { captureStdout } from '../../fixtures/stdout.js';

interface ToolContent {
  type: string;
  text: string;
}

interface CallToolResultLike {
  content?: ToolContent[];
  isError?: boolean;
}

async function withClient<T>(url: string, fn: (client: Client) => Promise<T>): Promise<T> {
  const transport = new StreamableHTTPClientTransport(new URL(url));
  const client = new Client({ name: 'echo-test', version: '0.0.0' });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

// 3 cursor-chat + 3 claude-code + 2 git events, with varied timestamps and content.
async function seedFixtureEvents(store: TestStorage): Promise<void> {
  const events: Omit<CaptureEvent, 'id'>[] = [
    {
      source: 'cursor-chat:workspace-a',
      timestamp: '2026-04-25T09:00:00.000Z',
      content: 'discussing TypeScript stack with the team',
      metadata: { workspace_id: 'a', thread_id: 't1' },
    },
    {
      source: 'cursor-chat:workspace-a',
      timestamp: '2026-04-26T10:00:00.000Z',
      content: 'reviewing PR for the new auth flow',
      metadata: { workspace_id: 'a', thread_id: 't2' },
    },
    {
      source: 'cursor-chat:workspace-b',
      timestamp: '2026-04-27T11:00:00.000Z',
      content: 'pricing experiment notes — needle in cursor only',
    },
    {
      source: 'claude-code:session-1',
      timestamp: '2026-04-25T12:00:00.000Z',
      content: 'building the MCP server skeleton',
    },
    {
      source: 'claude-code:session-1',
      timestamp: '2026-04-26T13:00:00.000Z',
      content: 'wiring up storage and capture pipeline',
    },
    {
      source: 'claude-code:session-2',
      timestamp: '2026-04-27T14:00:00.000Z',
      content: 'debug session for the git watcher',
    },
    {
      source: 'git:project-echo',
      timestamp: '2026-04-26T15:00:00.000Z',
      content: 'commit: add storage interface',
    },
    {
      source: 'git:project-echo',
      timestamp: '2026-04-28T16:00:00.000Z',
      content: 'commit: ship MCP scaffold',
    },
  ];
  for (const e of events) {
    await store.append(e);
  }
}

describe('searchMemories (pure handler)', () => {
  let store: TestStorage;

  beforeEach(async () => {
    store = new TestStorage();
    await seedFixtureEvents(store);
  });

  it('with no params, returns all 8 events ordered by timestamp DESC', async () => {
    const r = await searchMemories(store, {});
    expect(r.total_returned).toBe(8);
    expect(r.limit_applied).toBe(10);
    const ts = r.matches.map((m) => m.timestamp);
    expect(ts).toEqual([...ts].sort().reverse());
    expect(ts[0]).toBe('2026-04-28T16:00:00.000Z');
  });

  it('query substring filter narrows to a single matching event', async () => {
    const r = await searchMemories(store, { query: 'needle in cursor only' });
    expect(r.total_returned).toBe(1);
    expect(r.matches[0]!.content).toContain('needle in cursor only');
  });

  it('query is case-insensitive', async () => {
    const r = await searchMemories(store, { query: 'TYPESCRIPT' });
    expect(r.total_returned).toBe(1);
    expect(r.matches[0]!.content).toContain('TypeScript');
  });

  it('source_prefix "cursor-chat:" returns only the 3 cursor events', async () => {
    const r = await searchMemories(store, { source_prefix: 'cursor-chat:' });
    expect(r.total_returned).toBe(3);
    expect(r.matches.every((m) => m.source.startsWith('cursor-chat:'))).toBe(true);
  });

  it('source_prefix "git:" returns only the 2 git events', async () => {
    const r = await searchMemories(store, { source_prefix: 'git:' });
    expect(r.total_returned).toBe(2);
    expect(r.matches.every((m) => m.source.startsWith('git:'))).toBe(true);
  });

  it('source_prefix "claude-code:" returns only the 3 claude-code events', async () => {
    const r = await searchMemories(store, { source_prefix: 'claude-code:' });
    expect(r.total_returned).toBe(3);
    expect(r.matches.every((m) => m.source.startsWith('claude-code:'))).toBe(true);
  });

  it('since (inclusive) and until (exclusive) bound the window', async () => {
    const r = await searchMemories(store, {
      since: '2026-04-26T00:00:00.000Z',
      until: '2026-04-28T00:00:00.000Z',
    });
    // events on 26th and 27th: 2 cursor + 2 claude + 1 git = 5
    expect(r.total_returned).toBe(5);
    for (const m of r.matches) {
      expect(m.timestamp >= '2026-04-26T00:00:00.000Z').toBe(true);
      expect(m.timestamp < '2026-04-28T00:00:00.000Z').toBe(true);
    }
  });

  it('limit=2 returns the 2 most recent events', async () => {
    const r = await searchMemories(store, { limit: 2 });
    expect(r.total_returned).toBe(2);
    expect(r.limit_applied).toBe(2);
    expect(r.matches[0]!.timestamp).toBe('2026-04-28T16:00:00.000Z');
    expect(r.matches[1]!.timestamp).toBe('2026-04-27T14:00:00.000Z');
  });

  it('combined query + source_prefix + limit returns the correct intersection', async () => {
    const r = await searchMemories(store, {
      query: 'commit',
      source_prefix: 'git:',
      limit: 5,
    });
    expect(r.total_returned).toBe(2);
    expect(r.matches.every((m) => m.source.startsWith('git:'))).toBe(true);
    expect(r.matches.every((m) => m.content.toLowerCase().includes('commit'))).toBe(true);
    expect(r.matches[0]!.timestamp).toBe('2026-04-28T16:00:00.000Z');
  });

  it('applies a limit above 50 as given', async () => {
    const r = await searchMemories(store, { limit: 100 });
    expect(r.limit_applied).toBe(100);
  });

  it('clamps non-positive limit up to 1', async () => {
    const r = await searchMemories(store, { limit: 0 });
    expect(r.limit_applied).toBe(1);
    expect(r.total_returned).toBe(1);
  });

  it('query_echo reflects original parameters and applied limit', async () => {
    const r = await searchMemories(store, {
      query: 'auth',
      source_prefix: 'cursor-chat:',
      since: '2026-04-26T00:00:00.000Z',
      limit: 3,
    });
    expect(r.query_echo).toEqual({
      query: 'auth',
      source_app: null,
      source_prefix: 'cursor-chat:',
      source: null,
      since: '2026-04-26T00:00:00.000Z',
      until: null,
      cursor: null,
      limit: 3,
      repo_path: null,
      metadata_match: null,
    });
  });

  it('preserves metadata when present, omits when absent', async () => {
    const r = await searchMemories(store, { query: 'TypeScript' });
    expect(r.matches[0]!.metadata).toEqual({ workspace_id: 'a', thread_id: 't1' });
    const r2 = await searchMemories(store, { query: 'commit' });
    expect(r2.matches[0]!.metadata).toBeUndefined();
  });

  it('returns 0 matches when query has no hits', async () => {
    const r = await searchMemories(store, { query: 'no-such-needle-anywhere' });
    expect(r.total_returned).toBe(0);
    expect(r.matches).toHaveLength(0);
  });

  it('filter-before-slice: out-of-overfetch substring match is still returned (item 022 Bug D)', async () => {
    const fresh = new TestStorage();
    // 30 events; the 25th-newest carries a unique substring, so the content
    // filter must run before the slice.
    for (let i = 0; i < 30; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      await fresh.append({
        source: 'git:bulk',
        timestamp: ts,
        content: i === 5 ? 'needle-out-of-overfetch' : `event-${i}`,
      });
    }
    const r = await searchMemories(fresh, {
      query: 'needle-out-of-overfetch',
      limit: 5,
    });
    expect(r.total_returned).toBe(1);
    expect(r.matches[0]!.content).toBe('needle-out-of-overfetch');
  });

  it('description clarifies substring (not semantic) search (item 022 Bug E)', async () => {
    const { SEARCH_MEMORIES_DESCRIPTION } =
      await import('../../../src/mcp/tools/search-memories.js');
    expect(SEARCH_MEMORIES_DESCRIPTION).toMatch(/case-insensitive literal substring/);
    expect(SEARCH_MEMORIES_DESCRIPTION).toMatch(/NOT a semantic/);
  });

  it('recency-only path returns DESC top-N regardless of fixture size', async () => {
    const big = new TestStorage();
    for (let i = 0; i < 250; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      await big.append({
        source: 'git:bulk',
        timestamp: ts,
        content: `commit-${i}`,
      });
    }
    const r = await searchMemories(big, { limit: 50 });
    expect(r.total_returned).toBe(50);
    expect(r.matches[0]!.content).toBe('commit-249');
    expect(r.matches[49]!.content).toBe('commit-200');
  });

  it('a limit above 50 pages through every match with query and without', async () => {
    const big = new TestStorage();
    for (let i = 0; i < 250; i++) {
      await big.append({
        source: 'git:bulk',
        timestamp: new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString(),
        content: `commit-${i}`,
      });
    }
    for (const query of [undefined, 'commit-']) {
      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;
      do {
        const r = await searchMemories(big, {
          limit: 1_000,
          ...(query !== undefined ? { query } : {}),
          ...(cursor !== undefined ? { cursor } : {}),
        });
        expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(
          RESULT_BYTE_CEILING,
        );
        seen.push(...r.matches.map((m) => m.content));
        cursor = r.next_cursor ?? undefined;
        pages += 1;
      } while (cursor !== undefined);
      expect(seen).toEqual(Array.from({ length: 250 }, (_, i) => `commit-${249 - i}`));
      expect(pages).toBeLessThan(5);
    }
  });
});

describe('searchMemories — matches come back as stored', () => {
  it('a short turn is returned verbatim with no bytes_elided field', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:tiny',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'short turn that fits well under the per-match cap',
    });
    const r = await searchMemories(store, {});
    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]!.content).toBe('short turn that fits well under the per-match cap');
    expect(r.matches[0]!.bytes_elided).toBeUndefined();
    expect(r.matches[0]!.truncations).toEqual([]);
  });

  it('a turn that fits one result is returned whole', async () => {
    const store = new TestStorage();
    const big = 'HEAD_SENTINEL_' + 'a'.repeat(70_000) + '_TAIL_SENTINEL';
    await store.append({
      source: 'fs:big.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: big,
    });

    const r = await searchMemories(store, {});

    expect(r.matches).toHaveLength(1);
    expect(r.matches[0]!.content).toBe(big);
    expect(r.matches[0]!.bytes_elided).toBeUndefined();
    expect(r.matches[0]!.truncations).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it('a match with a ~300 KB tool output carries its text and identity, and names what get_atoms holds', async () => {
    const store = new TestStorage();
    const toolCalls = [{ name: 'Bash', args: 'npm run build', output: 'o'.repeat(300_000) }];
    const id = await store.append({
      source: 'fs:build.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'ran the build',
      metadata: { session_id: 'abc', thinking: 't'.repeat(5_000), tool_calls: toolCalls },
    });
    await store.append({
      source: 'fs:build.jsonl',
      timestamp: '2026-05-08T21:00:00.000Z',
      content: 'ran the build earlier',
    });

    const found = await searchMemories(store, { query: 'ran the build' });
    expect(found.matches).toEqual([
      {
        id,
        source: 'fs:build.jsonl',
        timestamp: '2026-05-08T22:00:00.000Z',
        content: 'ran the build',
        metadata: { session_id: 'abc' },
        metadata_omitted: ['thinking', 'tool_calls'],
        truncations: [],
      },
      expect.objectContaining({ content: 'ran the build earlier', truncations: [] }),
    ]);
    expect(found.next_cursor).toBeNull();
    expect(found.warnings).toEqual([]);

    // Nothing stored is out of reach: get_atoms returns the tool call and the thinking.
    const read = await getAtoms(store, { atom_ids: [id], fields: ['metadata'] });
    expect(read.atoms[0]!.metadata).toMatchObject({ thinking: 't'.repeat(5_000) });
    expect(JSON.stringify(read.atoms[0]!.metadata)).toContain('npm run build');
  });

  it('with whole metadata asked for, a match larger than one result comes back as an ID alone', async () => {
    const store = new TestStorage();
    const id = await store.append({
      source: 'fs:build.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'ran the build',
      metadata: {
        session_id: 'abc',
        tool_calls: [{ name: 'Bash', args: 'npm run build', output: 'o'.repeat(300_000) }],
      },
    });
    await store.append({
      source: 'fs:build.jsonl',
      timestamp: '2026-05-08T21:00:00.000Z',
      content: 'ran the build earlier',
    });
    const whole = { query: 'ran the build', fields: ['content', 'metadata'] };

    const found = await searchMemories(store, whole);
    expect(Buffer.byteLength(JSON.stringify(found), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
    expect(found.matches).toHaveLength(2);
    expect(found.matches[0]).toMatchObject({
      id,
      content: '',
      truncations: ['content', 'metadata'],
    });
    expect(found.matches[0]!.metadata).toBeUndefined();
    expect(found.matches[0]!.metadata_bytes_elided).toBeGreaterThan(300_000);
    expect(found.matches[1]).toMatchObject({ content: 'ran the build earlier', truncations: [] });
    expect(found.next_cursor).toBeNull();
    expect(found.warnings).toEqual([]);
  });

  it('a turn larger than one result comes back as an identity stub that get_atoms can hydrate', async () => {
    const store = new TestStorage();
    const id = await store.append({
      source: 'fs:big.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'x'.repeat(100_000),
      metadata: { session_id: 'abc' },
    });

    const r = await searchMemories(store, {});

    expect(r.matches).toEqual([
      {
        id,
        source: 'fs:big.jsonl',
        timestamp: '2026-05-08T22:00:00.000Z',
        content: '',
        bytes_elided: 100_000,
        metadata_bytes_elided: 20,
        truncations: ['content', 'metadata'],
      },
    ]);
    expect(r.next_cursor).toBeNull();
    expect(r.warnings).toEqual([]);
  });

  it('every page stays under the result ceiling on a 10× ~100KB-match fixture, and the cursor reaches all ten (the 15:54 PDT failure mode)', async () => {
    const store = new TestStorage();
    for (let i = 0; i < 10; i++) {
      await store.append({
        source: `fs:codex-${i}.jsonl`,
        timestamp: `2026-05-08T22:00:${i.toString().padStart(2, '0')}.000Z`,
        content: `JSON-RPC turn ${i} ` + 'x'.repeat(100_000),
      });
    }

    const sources: string[] = [];
    let cursor: string | undefined;
    do {
      const r = await searchMemories(store, {
        query: 'JSON-RPC',
        limit: 10,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
      expect(r.total_returned).toBeGreaterThan(0);
      sources.push(...r.matches.map((m) => m.source));
      cursor = r.next_cursor ?? undefined;
    } while (cursor !== undefined);
    expect(sources).toHaveLength(10);
    expect(new Set(sources).size).toBe(10);
  });

  it('returns every match of ten tool-heavy turns in one page, and whole metadata page by page when asked', async () => {
    const store = new TestStorage();
    const toolCalls = Array.from({ length: 10 }, (_, j) => ({
      name: 'exec_command',
      args: 'a'.repeat(2_000),
      output: 'b'.repeat(1_000),
      call_id: `call_${j}`,
    }));
    for (let i = 0; i < 10; i++) {
      await store.append({
        source: `fs:codex-${i}.jsonl`,
        timestamp: `2026-05-08T22:00:${i.toString().padStart(2, '0')}.000Z`,
        content: `JSON-RPC turn ${i} short body`,
        metadata: {
          session_id: `019e09${i}`,
          git_state: { branch: 'main' },
          tool_calls: toolCalls,
          ...Object.fromEntries(Array.from({ length: 40 }, (_, k) => [`key_${k}`, k])),
        },
      });
    }

    const found = await searchMemories(store, { query: 'JSON-RPC', limit: 10 });
    expect(found.matches).toHaveLength(10);
    expect(found.next_cursor).toBeNull();
    for (const m of found.matches) {
      expect(Object.keys(m.metadata!)).toHaveLength(41);
      expect(m.metadata_omitted).toEqual(['git_state', 'tool_calls']);
      expect(m.truncations).toEqual([]);
    }

    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const r = await searchMemories(store, {
        query: 'JSON-RPC',
        limit: 10,
        fields: ['content', 'metadata'],
        ...(cursor !== undefined ? { cursor } : {}),
      });
      pages += 1;
      expect(Buffer.byteLength(JSON.stringify(r), 'utf8')).toBeLessThanOrEqual(RESULT_BYTE_CEILING);
      expect(r.warnings).toEqual([]);
      for (const m of r.matches) {
        expect(m.metadata!['tool_calls']).toEqual(toolCalls);
        expect(m).not.toHaveProperty('metadata_omitted');
        expect(Object.keys(m.metadata!)).toHaveLength(43);
        expect(m.truncations).toEqual([]);
      }
      seen.push(...r.matches.map((m) => m.source));
      cursor = r.next_cursor ?? undefined;
    } while (cursor !== undefined);
    expect(new Set(seen).size).toBe(10);
    expect(pages).toBeGreaterThan(1);
  });

  it('carries short scalar metadata only by default, and says which fields a caller left out', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:row.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'a row',
      metadata: {
        session_id: 's',
        repo_root: '/repo',
        turn_index: 3,
        had_tool_use: true,
        parent: null,
        long_text: 'x'.repeat(257),
        files_referenced: ['/repo/a.ts'],
        git_state: { branch: 'main' },
      },
    });
    const [byDefault] = (await searchMemories(store, {})).matches;
    expect(byDefault!.metadata).toEqual({
      session_id: 's',
      repo_root: '/repo',
      turn_index: 3,
      had_tool_use: true,
      parent: null,
    });
    expect(byDefault!.metadata_omitted).toEqual(['long_text', 'files_referenced', 'git_state']);

    const [contentOnly] = (await searchMemories(store, { fields: ['content'] })).matches;
    expect(contentOnly).toMatchObject({ content: 'a row', truncations: ['fields_omitted'] });
    expect(contentOnly).not.toHaveProperty('metadata');
    const [metadataOnly] = (await searchMemories(store, { fields: ['metadata'] })).matches;
    expect(metadataOnly).toMatchObject({ content: '', truncations: ['fields_omitted'] });
    expect(Object.keys(metadataOnly!.metadata!)).toHaveLength(8);
    await expect(searchMemories(store, { fields: ['body'] })).rejects.toThrow(
      'search_memories: fields entries must be "content" or "metadata"',
    );
  });
});

describe('searchMemories — whole-response UTF-8 budget', () => {
  it('pages every emoji-heavy match exactly once when the response budget trims pages', async () => {
    const store = new TestStorage();
    const ids: string[] = [];
    const timestamp = '2026-05-08T23:30:00.000Z';
    for (let i = 0; i < 50; i += 1) {
      ids.push(
        await store.append({
          source: `fs:/tmp/emoji-${i}.jsonl`,
          timestamp,
          content: `emoji-${i} ` + '😀'.repeat(2_000),
        }),
      );
    }
    const expected = [...ids].sort((left, right) => (left < right ? 1 : left > right ? -1 : 0));
    const observed: string[] = [];
    let cursor: string | undefined;
    let pages = 0;

    for (let page = 0; page < 30; page += 1) {
      const result = await searchMemories(store, { limit: 50, ...(cursor ? { cursor } : {}) });
      expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThanOrEqual(
        RESULT_BYTE_CEILING,
      );
      observed.push(...result.matches.map((match) => match.id));
      expect(result.warnings).toEqual([]);
      pages += 1;
      if (result.next_cursor === null) break;
      cursor = result.next_cursor;
    }

    expect(pages).toBeGreaterThan(1);
    expect(observed).toEqual(expected);
    expect(new Set(observed).size).toBe(50);
  });

  it('returns an escape-heavy source whole and bounds the echo of it', async () => {
    const store = new TestStorage();
    const hugeSource = 'fs:/' + '\\"'.repeat(7_000);
    const id = await store.append({
      source: hugeSource,
      timestamp: '2026-05-08T23:45:00.000Z',
      content: 'identity fallback',
    });

    const first = await searchMemories(store, { source: hugeSource, limit: 1 });
    expect(first.matches[0]?.id).toBe(id);
    expect(first.matches[0]?.source).toBe(hugeSource);
    expect(first.matches[0]?.truncations).toEqual([]);
    expect(first.matches[0]?.content).toBe('identity fallback');
    expect(first.warnings.some((warning) => warning.startsWith('[SEARCH_QUERY_ECHO_CAP]'))).toBe(
      true,
    );
    expect(Buffer.byteLength(JSON.stringify(first), 'utf8')).toBeLessThanOrEqual(
      RESULT_BYTE_CEILING,
    );
    expect(first.next_cursor).toBeNull();
  });
});

describe('searchMemories — historical raw filesystem events are excluded', () => {
  it('source_app cursor returns stored semantic atoms, not legacy raw notifications', async () => {
    const store = new TestStorage();
    const HOME = process.env['HOME'] ?? '/tmp';
    const cursorPrefix = `fs:${HOME}/Library/Application Support/Cursor/`;
    const wsRoot = `${cursorPrefix}User/workspaceStorage/abc/`;

    // Seed five legacy raw workspace notifications and two stored historical
    // Cursor semantic atoms under the same source-app prefix.
    for (let i = 0; i < 5; i++) {
      await store.append({
        source: `${wsRoot}cursor-retrieval/embeddable_files.txt`,
        timestamp: `2026-05-08T22:00:${i.toString().padStart(2, '0')}.000Z`,
        content: JSON.stringify({
          event_type: 'change',
          path: `${wsRoot}cursor-retrieval/embeddable_files.txt`,
          mtime: `2026-05-08T22:00:${i}.000Z`,
          size: 1234 + i,
        }),
        metadata: { surface: 'fs', file_kind: 'cursor-workspace' },
      });
    }
    for (let i = 0; i < 2; i++) {
      await store.append({
        source: `${cursorPrefix}User/globalStorage/state.vscdb`,
        timestamp: `2026-05-08T22:10:${i.toString().padStart(2, '0')}.000Z`,
        content: `EXTRACTOR_TURN_${i}: cursor user said something`,
        metadata: { workspace_id: 'abc', thread_id: 't1' },
      });
    }

    const r = await searchMemories(store, { source_app: 'cursor', limit: 10 });

    expect(r.total_returned).toBe(2);
    expect(r.matches.every((m) => m.content.startsWith('EXTRACTOR_TURN_'))).toBe(true);
    expect(r.matches.every((m) => (m.metadata as { surface?: string }).surface !== 'fs')).toBe(
      true,
    );
  });

  it('no source_app: fs exclusion still applies (whole-store substring search)', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/some/path.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: JSON.stringify({ event_type: 'change' }),
      metadata: { surface: 'fs' },
    });
    await store.append({
      source: 'fs:/some/path.jsonl',
      timestamp: '2026-05-08T22:10:00.000Z',
      content: 'real conversation about the change event',
      metadata: { session_id: 's1' },
    });

    const r = await searchMemories(store, { query: 'change', limit: 10 });

    expect(r.total_returned).toBe(1);
    expect(r.matches[0]!.content).toBe('real conversation about the change event');
  });
});

// Offset-less timestamps parse as local time; every tool rejects them.
describe('searchMemories — warnings and timestamp offsets', () => {
  it('warnings is always present (empty when no advisories)', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:x',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'hello',
    });
    const r = await searchMemories(store, { limit: 5 });
    expect(Array.isArray(r.warnings)).toBe(true);
    expect(r.warnings).toEqual([]);
  });

  it('rejects an offset-less `since` or `until`', async () => {
    const store = new TestStorage();
    await expect(searchMemories(store, { since: '2026-05-08T22:00:00' })).rejects.toThrow(
      /since must be a valid ISO 8601 timestamp with an explicit offset/,
    );
    await expect(searchMemories(store, { until: '2026-05-08T22:00:00' })).rejects.toThrow(
      /until must be a valid ISO 8601 timestamp with an explicit offset/,
    );
  });

  it('does NOT emit when both inputs carry a TZ marker (Z, +HH:MM)', async () => {
    const store = new TestStorage();
    const r = await searchMemories(store, {
      since: '2026-05-08T22:00:00.000Z',
      until: '2026-05-08T23:00:00+00:00',
    });
    expect(r.warnings).toEqual([]);
  });
});

describe('search_memories (end-to-end via MCP server)', () => {
  let handle: McpServerHandle | null = null;
  let restoreStdout: () => void;
  let store: TestStorage;

  beforeEach(async () => {
    ({ restore: restoreStdout } = captureStdout());
    store = new TestStorage();
    await seedFixtureEvents(store);
  });

  afterEach(async () => {
    if (handle !== null) {
      await handle.stop();
      handle = null;
    }
    restoreStdout();
  });

  it('lists search_memories via tools/list with the documented description', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const tools = await withClient(handle.url, async (c) => c.listTools());
    const found = tools.tools.find((t) => t.name === 'search_memories');
    expect(found).toBeDefined();
    expect(found?.description).toContain("Search the user's captured ECHO memories");
  });

  it('invokes search_memories and returns filtered, DESC-sorted results', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const result = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { source_prefix: 'cursor-chat:', limit: 2 },
      }),
    )) as CallToolResultLike;

    expect(result.isError).toBeFalsy();
    const text = result.content?.[0]?.text;
    expect(text).toBeDefined();
    const parsed = JSON.parse(text!) as SearchResult;
    expect(parsed.total_returned).toBe(2);
    expect(parsed.limit_applied).toBe(2);
    expect(parsed.matches.every((m) => m.source.startsWith('cursor-chat:'))).toBe(true);
    expect(parsed.matches[0]!.timestamp).toBe('2026-04-27T11:00:00.000Z');
    expect(parsed.matches[1]!.timestamp).toBe('2026-04-26T10:00:00.000Z');
  });

  it('returns a tool error (not a crash) on a malformed `since` timestamp', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const result = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { since: 'yesterday' },
      }),
    )) as CallToolResultLike;
    expect(result.isError).toBe(true);
    const ok = (await withClient(handle.url, async (c) =>
      c.callTool({ name: 'search_memories', arguments: {} }),
    )) as CallToolResultLike;
    expect(ok.isError).toBeFalsy();
  });

  it('returns a tool error on a malformed `until` timestamp', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const result = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { until: 'next-week' },
      }),
    )) as CallToolResultLike;
    expect(result.isError).toBe(true);
  });

  it('combined filter end-to-end produces the spec-shaped JSON envelope', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const result = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: {
          query: 'commit',
          source_prefix: 'git:',
          since: '2026-04-26T00:00:00.000Z',
          until: '2026-04-30T00:00:00.000Z',
          limit: 10,
        },
      }),
    )) as CallToolResultLike;
    const parsed = JSON.parse(result.content![0]!.text) as SearchResult;
    expect(parsed.total_returned).toBe(2);
    expect(parsed.limit_applied).toBe(10);
    expect(parsed.query_echo.query).toBe('commit');
    expect(parsed.query_echo.source_prefix).toBe('git:');
    expect(parsed.query_echo.since).toBe('2026-04-26T00:00:00.000Z');
    expect(parsed.query_echo.until).toBe('2026-04-30T00:00:00.000Z');
    expect(parsed.matches[0]!.id).toBeDefined();
    expect(parsed.matches[0]!.source).toMatch(/^git:/);
  });
});

describe('search_memories item 025 (outputSchema + readOnlyHint + source_app + cursor)', () => {
  let handle: McpServerHandle | null = null;
  let restoreStdout: () => void;
  let store: TestStorage;

  beforeEach(async () => {
    ({ restore: restoreStdout } = captureStdout());
    store = new TestStorage();
    await seedFixtureEvents(store);
  });

  afterEach(async () => {
    if (handle !== null) {
      await handle.stop();
      handle = null;
    }
    restoreStdout();
  });

  interface ToolListEntry {
    name: string;
    description?: string;
    inputSchema?: { properties?: Record<string, unknown> };
    outputSchema?: unknown;
    annotations?: { readOnlyHint?: boolean };
  }

  it('tools/list advertises outputSchema, readOnlyHint, and source_app enum', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const tools = await withClient(handle.url, async (c) => c.listTools());
    const found = tools.tools.find((t) => t.name === 'search_memories') as
      | ToolListEntry
      | undefined;
    expect(found).toBeDefined();
    expect(found?.outputSchema).toBeDefined();
    expect(found?.annotations?.readOnlyHint).toBe(true);
    const props = found?.inputSchema?.properties ?? {};
    expect(props['source_app']).toBeDefined();
    const sourceApp = props['source_app'] as { enum?: string[] };
    expect(new Set(sourceApp.enum)).toEqual(
      new Set(['cursor', 'claude_code', 'codex', 'git', 'granola']),
    );
  });

  it('tools/call returns both content (text JSON) and structuredContent with matching JSON', async () => {
    handle = await startMcpServer(store, { port: 0 });
    interface ResultWithStructured extends CallToolResultLike {
      structuredContent?: Record<string, unknown>;
    }
    const result = (await withClient(handle.url, async (c) =>
      c.callTool({ name: 'search_memories', arguments: { limit: 2 } }),
    )) as ResultWithStructured;
    expect(result.isError).toBeFalsy();
    const text = result.content?.[0]?.text;
    expect(text).toBeDefined();
    const parsed = JSON.parse(text!) as Record<string, unknown>;
    expect(result.structuredContent).toEqual(parsed);
  });

  it('source_app maps to the same matches as the equivalent FS source_prefix', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const fresh = new TestStorage();
    const HOME = (await import('node:os')).homedir();
    const codexPrefix = `fs:${HOME}/.codex/sessions/`;
    await fresh.append({
      source: `${codexPrefix}2026/05/08/rollout-abc.jsonl`,
      timestamp: '2026-05-08T10:00:00.000Z',
      content: 'codex turn 1',
    });
    await fresh.append({
      source: `${codexPrefix}2026/05/08/rollout-def.jsonl`,
      timestamp: '2026-05-08T10:01:00.000Z',
      content: 'codex turn 2',
    });
    await fresh.append({
      source: 'git:repo',
      timestamp: '2026-05-08T10:02:00.000Z',
      content: 'irrelevant git',
    });
    handle = await startMcpServer(fresh, { port: 0 });

    const byApp = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { source_app: 'codex' },
      }),
    )) as CallToolResultLike;
    const parsedByApp = JSON.parse(byApp.content![0]!.text) as SearchResult;

    const byPrefix = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { source_prefix: codexPrefix },
      }),
    )) as CallToolResultLike;
    const parsedByPrefix = JSON.parse(byPrefix.content![0]!.text) as SearchResult;

    expect(parsedByApp.matches.map((m) => m.id).sort()).toEqual(
      parsedByPrefix.matches.map((m) => m.id).sort(),
    );
    expect(parsedByApp.matches).toHaveLength(2);
  });

  it("source_app='granola' maps to api:granola atoms", async () => {
    const fresh = new TestStorage();
    await fresh.append({
      source: 'api:granola',
      timestamp: '2026-06-21T10:00:00.000Z',
      content: 'Customer asked about deployment timeline',
      metadata: { note_id: 'note-1', granola_atom_type: 'summary' },
    });
    await fresh.append({
      source: 'api:granola',
      timestamp: '2026-06-21T10:01:00.000Z',
      content: 'CEO: We should follow up next week',
      metadata: { note_id: 'note-1', granola_atom_type: 'transcript' },
    });
    await fresh.append({
      source: 'git:/repo',
      timestamp: '2026-06-21T10:02:00.000Z',
      content: 'irrelevant commit',
    });
    handle = await startMcpServer(fresh, { port: 0 });

    const byApp = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { source_app: 'granola' },
      }),
    )) as CallToolResultLike;
    const parsed = JSON.parse(byApp.content![0]!.text) as SearchResult;

    expect(parsed.matches).toHaveLength(2);
    expect(parsed.matches.every((m) => m.source === 'api:granola')).toBe(true);
    expect(parsed.query_echo.source_app).toBe('granola');
  });

  it('metadata_match supports scalar equality and array membership for Granola signals', async () => {
    const fresh = new TestStorage();
    const oldDecisionId = await fresh.append({
      source: 'derived:granola-signals',
      timestamp: '2026-06-21T10:00:00.000Z',
      content: 'Old pricing decision',
      metadata: {
        signal_type: 'decision',
        canonical_subject: 'pricing',
        extraction_run_id: 'run-old',
      },
    });
    const newDecisionId = await fresh.append({
      source: 'derived:granola-signals',
      timestamp: '2026-06-21T11:00:00.000Z',
      content: 'New pricing decision',
      metadata: {
        signal_type: 'decision',
        canonical_subject: 'pricing',
        extraction_run_id: 'run-new',
      },
    });
    const newRationaleId = await fresh.append({
      source: 'derived:granola-signals',
      timestamp: '2026-06-21T11:01:00.000Z',
      content: 'Pricing rationale',
      metadata: {
        signal_type: 'rationale',
        canonical_subject: 'pricing',
        extraction_run_id: 'run-new',
      },
    });
    await fresh.append({
      source: 'derived:granola-signals-index',
      timestamp: '2026-06-21T10:01:00.000Z',
      content: '{}',
      metadata: {
        note_id: 'note-1',
        extractor_version: 'v1',
        extraction_run_id: 'run-old',
        completed_at: '2026-06-21T10:01:00.000Z',
        supersedes: null,
        signal_atom_ids: [oldDecisionId],
      },
    });
    await fresh.append({
      source: 'derived:granola-signals-index',
      timestamp: '2026-06-21T11:02:00.000Z',
      content: '{}',
      metadata: {
        note_id: 'note-1',
        extractor_version: 'v2',
        extraction_run_id: 'run-new',
        completed_at: '2026-06-21T11:02:00.000Z',
        supersedes: 'run-old',
        signal_atom_ids: [newDecisionId, newRationaleId],
      },
    });

    const r = await searchMemories(fresh, {
      query: 'pricing',
      metadata_match: {
        source: 'derived:granola-signals',
        signal_type: ['decision', 'rationale'],
        canonical_subject: 'pricing',
      },
    });

    expect(r.matches.map((m) => m.content)).toEqual(['Pricing rationale', 'New pricing decision']);
    expect(r.matches.map((m) => m.id)).not.toContain(oldDecisionId);
    expect(r.query_echo.metadata_match).toEqual({
      source: 'derived:granola-signals',
      signal_type: ['decision', 'rationale'],
      canonical_subject: 'pricing',
    });
  });

  it('metadata_match granola_atom_type keeps the summary-only lane queryable', async () => {
    const fresh = new TestStorage();
    await fresh.append({
      source: 'api:granola',
      timestamp: '2026-06-21T10:00:00.000Z',
      content: 'Deployment summary with customer signal',
      metadata: { note_id: 'note-1', granola_atom_type: 'summary' },
    });
    await fresh.append({
      source: 'api:granola',
      timestamp: '2026-06-21T10:01:00.000Z',
      content: 'Deployment transcript with customer signal',
      metadata: { note_id: 'note-1', granola_atom_type: 'transcript' },
    });

    const r = await searchMemories(fresh, {
      query: 'customer signal',
      metadata_match: { source: 'api:granola', granola_atom_type: 'summary' },
    });

    expect(r.matches.map((m) => m.content)).toEqual(['Deployment summary with customer signal']);
    expect(r.matches[0]!.metadata?.['granola_atom_type']).toBe('summary');
  });

  it('rejects conflicting source selectors through the live server', async () => {
    handle = await startMcpServer(store, { port: 0 });
    const result = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: {
          source_app: 'codex',
          source_prefix: 'cursor-chat:',
        },
      }),
    )) as CallToolResultLike & { isError?: boolean };
    expect(result.isError).toBe(true);
    expect(result.content![0]!.text).toMatch(/pass only one of source/);
  });

  it('paginates a 60-row recency-only result via next_cursor (no query)', async () => {
    const fresh = new TestStorage();
    for (let i = 0; i < 60; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      await fresh.append({
        source: 'git:bulk',
        timestamp: ts,
        content: `event-${i}`,
      });
    }
    handle = await startMcpServer(fresh, { port: 0 });

    const first = (await withClient(handle.url, async (c) =>
      c.callTool({ name: 'search_memories', arguments: { limit: 50 } }),
    )) as CallToolResultLike;
    const p1 = JSON.parse(first.content![0]!.text) as SearchResult;
    expect(p1.total_returned).toBe(50);
    expect(p1.next_cursor).not.toBeNull();

    const second = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { limit: 50, cursor: p1.next_cursor },
      }),
    )) as CallToolResultLike;
    const p2 = JSON.parse(second.content![0]!.text) as SearchResult;
    expect(p2.total_returned).toBe(10);
    expect(p2.next_cursor).toBeNull();
  });

  it('same-millisecond ties paginate stably without skip or duplicate', async () => {
    const fresh = new TestStorage();
    const ts = '2026-05-08T12:00:00.000Z';
    for (const c of ['a', 'b', 'c', 'd', 'e']) {
      await fresh.append({
        source: 'git:bulk',
        timestamp: ts,
        content: c,
        // Storage assigns random UUIDs, so rows are identified by content.
      });
    }
    handle = await startMcpServer(fresh, { port: 0 });

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let p = 0; p < 5; p++) {
      const args: Record<string, unknown> = { limit: 2 };
      if (cursor !== null) args['cursor'] = cursor;
      const r = (await withClient(handle.url, async (c) =>
        c.callTool({ name: 'search_memories', arguments: args }),
      )) as CallToolResultLike;
      const parsed = JSON.parse(r.content![0]!.text) as SearchResult;
      for (const m of parsed.matches) seen.push(m.content);
      cursor = parsed.next_cursor;
      if (cursor === null) break;
    }
    expect(seen).toHaveLength(5);
    expect(new Set(seen)).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));
  });

  it('substring-query path paginates by post-filter slice (preserves item 022 invariant)', async () => {
    // Seed 30 events; 6 contain 'needle' at recency ranks 1, 5, 12, 18, 24, 28.
    const fresh = new TestStorage();
    const NEEDLE_RANKS = new Set([1, 5, 12, 18, 24, 28]);
    for (let i = 0; i < 30; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, 30 - i, 0)).toISOString();
      const isNeedle = NEEDLE_RANKS.has(i);
      await fresh.append({
        source: 'git:repo',
        timestamp: ts,
        content: isNeedle ? `event-${i} needle` : `event-${i}`,
      });
    }
    // Smaller i is later: the timestamp is `30 - i` minutes.
    handle = await startMcpServer(fresh, { port: 0 });

    const first = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { query: 'needle', limit: 4 },
      }),
    )) as CallToolResultLike;
    const p1 = JSON.parse(first.content![0]!.text) as SearchResult;
    expect(p1.total_returned).toBe(4);
    expect(p1.next_cursor).not.toBeNull();
    expect(p1.matches.every((m) => m.content.includes('needle'))).toBe(true);

    const second = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { query: 'needle', limit: 4, cursor: p1.next_cursor },
      }),
    )) as CallToolResultLike;
    const p2 = JSON.parse(second.content![0]!.text) as SearchResult;
    expect(p2.total_returned).toBe(2);
    expect(p2.next_cursor).toBeNull();
    expect(p2.matches.every((m) => m.content.includes('needle'))).toBe(true);

    const allIds = [...p1.matches, ...p2.matches].map((m) => m.id);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it('cursor + until apply both: cursor is inner page boundary, until is outer bound', async () => {
    const fresh = new TestStorage();
    for (let i = 0; i < 10; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
      await fresh.append({
        source: 'git:repo',
        timestamp: ts,
        content: `event-${i}`,
      });
    }
    handle = await startMcpServer(fresh, { port: 0 });

    // Window: until = 0:08 (exclusive). Limit = 3 → page 1: event-7, event-6,
    // event-5; cursor → next page: event-4, event-3, event-2.
    const first = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { until: '2026-01-01T00:08:00.000Z', limit: 3 },
      }),
    )) as CallToolResultLike;
    const p1 = JSON.parse(first.content![0]!.text) as SearchResult;
    expect(p1.matches.map((m) => m.content)).toEqual(['event-7', 'event-6', 'event-5']);
    expect(p1.next_cursor).not.toBeNull();

    const second = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: {
          until: '2026-01-01T00:08:00.000Z',
          limit: 3,
          cursor: p1.next_cursor,
        },
      }),
    )) as CallToolResultLike;
    const p2 = JSON.parse(second.content![0]!.text) as SearchResult;
    expect(p2.matches.map((m) => m.content)).toEqual(['event-4', 'event-3', 'event-2']);
    expect(p2.query_echo.until).toBe('2026-01-01T00:08:00.000Z');
    expect(p2.query_echo.cursor).toBe(p1.next_cursor);
  });

  it('malformed cursor returns isError:true with no structuredContent', async () => {
    handle = await startMcpServer(store, { port: 0 });

    interface ResultWithStructured extends CallToolResultLike {
      structuredContent?: unknown;
    }

    const r1 = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { cursor: 'not-base64-at-all-!@#' },
      }),
    )) as ResultWithStructured;
    expect(r1.isError).toBe(true);
    expect(r1.content?.[0]?.text).toMatch(/cursor|JSON|base64|object|field/i);
    expect(r1.structuredContent).toBeUndefined();

    const r2 = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: { cursor: Buffer.from('{}').toString('base64') },
      }),
    )) as ResultWithStructured;
    expect(r2.isError).toBe(true);
    expect(r2.structuredContent).toBeUndefined();

    const r3 = (await withClient(handle.url, async (c) =>
      c.callTool({
        name: 'search_memories',
        arguments: {
          cursor: Buffer.from(JSON.stringify({ timestamp: '2026-05-08T12:00:00.000Z' })).toString(
            'base64',
          ),
        },
      }),
    )) as ResultWithStructured;
    expect(r3.isError).toBe(true);
    expect(r3.content?.[0]?.text).toMatch(/id/);
    expect(r3.structuredContent).toBeUndefined();
  });

  it('description documents source apps, which are historical, and pagination', async () => {
    const { SEARCH_MEMORIES_DESCRIPTION } =
      await import('../../../src/mcp/tools/search-memories.js');
    expect(SEARCH_MEMORIES_DESCRIPTION).toMatch(/source_app/);
    expect(SEARCH_MEMORIES_DESCRIPTION).toMatch(
      /`claude_code`, `codex`, `cursor`, `git`, `granola`; this runtime captures `claude_code`, `codex`, and the rest are historical records/,
    );
    expect(SEARCH_MEMORIES_DESCRIPTION).toMatch(/next_cursor/);
  });

  it('AC3: repo_path filters results to atoms whose metadata.repo_root matches', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/cursor/a',
      timestamp: '2026-05-10T10:00:00.000Z',
      content: 'in project_echo',
      metadata: { repo_root: '/Users/x/Desktop/Project_echo' },
    });
    await store.append({
      source: 'fs:/cursor/a',
      timestamp: '2026-05-10T11:00:00.000Z',
      content: 'in another repo',
      metadata: { repo_root: '/Users/x/Desktop/Other' },
    });
    await store.append({
      source: 'fs:/cursor/a',
      timestamp: '2026-05-10T12:00:00.000Z',
      content: 'no repo metadata',
    });
    const r = await searchMemories(store, {
      repo_path: '/Users/x/Desktop/Project_echo',
    });
    expect(r.matches.map((m) => m.content)).toEqual(['in project_echo']);
    expect(r.query_echo.repo_path).toBe('/Users/x/Desktop/Project_echo');
  });

  it('AC3: query_echo.repo_path is null when not passed (baseline)', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/cursor/a',
      timestamp: '2026-05-10T10:00:00.000Z',
      content: 'baseline',
    });
    const r = await searchMemories(store, {});
    expect(r.query_echo.repo_path).toBeNull();
  });

  it('AC3: repo_path joins AND with source_app', async () => {
    const store = new TestStorage();
    await store.append({
      source: `fs:${process.env['HOME']}/Library/Application Support/Cursor/sess-A`,
      timestamp: '2026-05-10T10:00:00.000Z',
      content: 'cursor in repo',
      metadata: { repo_root: '/r1' },
    });
    await store.append({
      source: `fs:${process.env['HOME']}/.claude/projects/sess-B`,
      timestamp: '2026-05-10T11:00:00.000Z',
      content: 'claude_code in repo',
      metadata: { repo_root: '/r1' },
    });
    const r = await searchMemories(store, {
      source_app: 'claude_code',
      repo_path: '/r1',
    });
    expect(r.matches.map((m) => m.content)).toEqual(['claude_code in repo']);
  });

  it('AC3: repo_path joins AND with since/until', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/x',
      timestamp: '2026-05-09T10:00:00.000Z',
      content: 'too old',
      metadata: { repo_root: '/r1' },
    });
    await store.append({
      source: 'fs:/x',
      timestamp: '2026-05-10T10:00:00.000Z',
      content: 'in window',
      metadata: { repo_root: '/r1' },
    });
    const r = await searchMemories(store, {
      since: '2026-05-10T00:00:00.000Z',
      until: '2026-05-11T00:00:00.000Z',
      repo_path: '/r1',
    });
    expect(r.matches.map((m) => m.content)).toEqual(['in window']);
  });

  it('AC3: rejects non-absolute repo_path with a clear error', async () => {
    const store = new TestStorage();
    await expect(searchMemories(store, { repo_path: 'relative/path' })).rejects.toThrow(
      /repo_path must be absolute/,
    );
  });

  it('AC3: repo_path with trailing slash normalises before storage lookup', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/x',
      timestamp: '2026-05-10T10:00:00.000Z',
      content: 'in repo',
      metadata: { repo_root: '/Users/x/Project_echo' },
    });
    const r = await searchMemories(store, {
      repo_path: '/Users/x/Project_echo/',
    });
    expect(r.matches.map((m) => m.content)).toEqual(['in repo']);
    expect(r.query_echo.repo_path).toBe('/Users/x/Project_echo');
  });

  it('substring-query path: every storage scan is row-bounded', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const inner = new TestStorage();
    for (let i = 0; i < 30; i++) {
      const ts = new Date(Date.UTC(2026, 0, 1, 0, 30 - i, 0)).toISOString();
      await inner.append({
        source: 'git:repo',
        timestamp: ts,
        content: i % 5 === 1 ? `event-${i} needle` : `event-${i}`,
      });
    }
    const recording = {
      append: inner.append.bind(inner),
      count: inner.count.bind(inner),
      query: async (filter?: Record<string, unknown>) => {
        calls.push({ ...(filter ?? {}) });
        return inner.query(filter as Parameters<typeof inner.query>[0]);
      },
    };
    const { searchMemories } = await import('../../../src/mcp/tools/search-memories.js');
    const r = await searchMemories(recording as unknown as Parameters<typeof searchMemories>[0], {
      query: 'needle',
      limit: 4,
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c['limit'] === SEARCH_SCAN_PAGE_ROWS)).toBe(true);
    expect(r.total_returned).toBeGreaterThan(0);
    expect(r.matches.every((m) => m.content.includes('needle'))).toBe(true);
  });
});

describe('searchMemories — AC0 source (exact) + metadata_match', () => {
  function seedSiblingSources(): Promise<TestStorage> {
    const store = new TestStorage();
    // Two sibling sources sharing a common prefix; an exact-source filter
    // must hit only one of them, while a prefix filter hits both.
    const ts = (i: number): string => new Date(Date.UTC(2026, 4, 11, 10, i, 0)).toISOString();
    return (async (): Promise<TestStorage> => {
      for (let i = 0; i < 4; i++) {
        await store.append({
          source: 'fs:/Users/x/.codex/sessions/rollout-A.jsonl',
          timestamp: ts(i),
          content: `A turn ${i}`,
          metadata: { session_id: 'A', repo_root: '/Users/x/proj-a' },
        });
      }
      for (let i = 0; i < 4; i++) {
        await store.append({
          source: 'fs:/Users/x/.codex/sessions/rollout-B.jsonl',
          timestamp: ts(10 + i),
          content: `B turn ${i}`,
          metadata: { session_id: 'B', repo_root: '/Users/x/proj-b' },
        });
      }
      return store;
    })();
  }

  it('(a) `source` exact filters to a single sibling source (prefix would have caught both)', async () => {
    const store = await seedSiblingSources();
    const r = await searchMemories(store, {
      source: 'fs:/Users/x/.codex/sessions/rollout-A.jsonl',
      limit: 50,
    });
    expect(r.total_returned).toBe(4);
    expect(r.matches.every((m) => m.source === 'fs:/Users/x/.codex/sessions/rollout-A.jsonl')).toBe(
      true,
    );
  });

  it('(b) rejects more than one source selector', async () => {
    const store = await seedSiblingSources();
    const source = 'fs:/Users/x/.codex/sessions/rollout-A.jsonl';
    const source_prefix = 'fs:/Users/x/.codex/sessions/';
    for (const selectors of [
      { source, source_prefix },
      { source, source_app: 'codex' as const },
      { source_prefix, source_app: 'codex' as const },
      { source, source_prefix, source_app: 'codex' as const },
    ]) {
      await expect(searchMemories(store, { ...selectors, limit: 50 })).rejects.toThrow(
        /pass only one of source, source_prefix, or source_app/,
      );
    }
  });

  it('(d) `metadata_match: {composer_id: X}` filters correctly', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/cursor/state.vscdb',
      timestamp: '2026-05-11T10:00:00.000Z',
      content: 'composer A turn 0',
      metadata: { composer_id: 'comp-A' },
    });
    await store.append({
      source: 'fs:/cursor/state.vscdb',
      timestamp: '2026-05-11T10:01:00.000Z',
      content: 'composer B turn 0',
      metadata: { composer_id: 'comp-B' },
    });
    const r = await searchMemories(store, {
      metadata_match: { composer_id: 'comp-A' },
    });
    expect(r.total_returned).toBe(1);
    expect(r.matches[0]!.content).toBe('composer A turn 0');
  });

  it('(e) non-whitelisted metadata_match key → isError with dynamically-interpolated whitelist message', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/anything',
      timestamp: '2026-05-11T10:00:00.000Z',
      content: 'x',
    });
    let caught: Error | null = null;
    try {
      await searchMemories(store, {
        metadata_match: { not_on_whitelist: 'foo' },
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain('search_memories: ');
    expect(caught!.message).toContain('not_on_whitelist');
    expect(caught!.message).toContain('workspace_id');
    expect(caught!.message).toContain('composer_id');
    expect(caught!.message).toContain('session_id');
    expect(caught!.message).toContain('repo_root');
  });

  it('(f) query_echo carries both new fields verbatim', async () => {
    const store = await seedSiblingSources();
    const r = await searchMemories(store, {
      source: 'fs:/Users/x/.codex/sessions/rollout-A.jsonl',
      metadata_match: { session_id: 'A' },
    });
    expect(r.query_echo.source).toBe('fs:/Users/x/.codex/sessions/rollout-A.jsonl');
    expect(r.query_echo.metadata_match).toEqual({ session_id: 'A' });
  });

  it('(g) backward compat: calls without the new params behave identically (query_echo.source + metadata_match are null)', async () => {
    const store = await seedSiblingSources();
    const r = await searchMemories(store, {
      source_prefix: 'fs:/Users/x/.codex/sessions/',
      limit: 50,
    });
    expect(r.total_returned).toBe(8);
    expect(r.query_echo.source).toBeNull();
    expect(r.query_echo.metadata_match).toBeNull();
  });

  it('(h) `repo_path` + conflicting `metadata_match.repo_root` → isError', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/x',
      timestamp: '2026-05-11T10:00:00.000Z',
      content: 'x',
      metadata: { repo_root: '/Users/x/proj-a' },
    });
    let caught: Error | null = null;
    try {
      await searchMemories(store, {
        repo_path: '/Users/x/proj-a',
        metadata_match: { repo_root: '/Users/x/proj-b' },
      });
    } catch (err) {
      caught = err as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toMatch(
      /search_memories: metadata_match\.repo_root conflicts with repo_path/,
    );
  });

  it('(i) `repo_path` + non-conflicting `metadata_match: {composer_id: X}` → merged correctly (both flow to storage)', async () => {
    const store = new TestStorage();
    await store.append({
      source: 'fs:/cursor/state.vscdb',
      timestamp: '2026-05-11T10:00:00.000Z',
      content: 'matching atom',
      metadata: { repo_root: '/Users/x/proj-a', composer_id: 'comp-A' },
    });
    await store.append({
      source: 'fs:/cursor/state.vscdb',
      timestamp: '2026-05-11T10:01:00.000Z',
      content: 'wrong composer',
      metadata: { repo_root: '/Users/x/proj-a', composer_id: 'comp-B' },
    });
    await store.append({
      source: 'fs:/cursor/state.vscdb',
      timestamp: '2026-05-11T10:02:00.000Z',
      content: 'wrong repo',
      metadata: { repo_root: '/Users/x/proj-b', composer_id: 'comp-A' },
    });
    const r = await searchMemories(store, {
      repo_path: '/Users/x/proj-a',
      metadata_match: { composer_id: 'comp-A' },
    });
    expect(r.total_returned).toBe(1);
    expect(r.matches[0]!.content).toBe('matching atom');
  });

  it('(j) next_cursor pagination works with `source` exact filter (source-agnostic)', async () => {
    const store = new TestStorage();
    for (let i = 0; i < 12; i++) {
      await store.append({
        source: 'fs:/x.jsonl',
        timestamp: new Date(Date.UTC(2026, 4, 11, 10, i, 0)).toISOString(),
        content: `turn-${i}`,
      });
    }
    const p1 = await searchMemories(store, {
      source: 'fs:/x.jsonl',
      limit: 5,
    });
    expect(p1.matches).toHaveLength(5);
    expect(p1.next_cursor).not.toBeNull();
    const p2 = await searchMemories(store, {
      source: 'fs:/x.jsonl',
      limit: 5,
      cursor: p1.next_cursor!,
    });
    expect(p2.matches).toHaveLength(5);
    expect(p2.next_cursor).not.toBeNull();
    const p3 = await searchMemories(store, {
      source: 'fs:/x.jsonl',
      limit: 5,
      cursor: p2.next_cursor!,
    });
    expect(p3.matches).toHaveLength(2);
    expect(p3.next_cursor).toBeNull();
    const seen = new Set<string>([
      ...p1.matches.map((m) => m.id),
      ...p2.matches.map((m) => m.id),
      ...p3.matches.map((m) => m.id),
    ]);
    expect(seen.size).toBe(12);
  });
});

describe('item 115 AC2 — search-memories consumes filterToCurrentSignalRuns', () => {
  it('excludes orphan signals from a failed manifest append through the tool path', async () => {
    const fresh = new TestStorage();
    // run-1 appended a signal atom, then the manifest append "failed" — the
    // orphan atom is referenced by no manifest.
    const orphanId = await fresh.append({
      source: 'derived:granola-signals',
      timestamp: '2026-07-04T10:00:00.000Z',
      content: 'orphan pricing decision',
      metadata: {
        signal_type: 'decision',
        canonical_subject: 'pricing',
        extraction_run_id: 'run-1',
      },
    });
    // Retry run: a fresh signal atom plus a manifest referencing only it.
    const retryId = await fresh.append({
      source: 'derived:granola-signals',
      timestamp: '2026-07-04T10:05:00.000Z',
      content: 'retry pricing decision',
      metadata: {
        signal_type: 'decision',
        canonical_subject: 'pricing',
        extraction_run_id: 'run-2',
      },
    });
    await fresh.append({
      source: 'derived:granola-signals-index',
      timestamp: '2026-07-04T10:06:00.000Z',
      content: '{}',
      metadata: {
        note_id: 'note-1',
        extractor_version: 'v1',
        extraction_run_id: 'run-2',
        completed_at: '2026-07-04T10:06:00.000Z',
        supersedes: null,
        signal_atom_ids: [retryId],
      },
    });

    const r = await searchMemories(fresh, {
      metadata_match: { canonical_subject: 'pricing' },
    });
    const ids = r.matches.map((m) => m.id);
    expect(ids).toContain(retryId);
    expect(ids).not.toContain(orphanId);
  });
});
