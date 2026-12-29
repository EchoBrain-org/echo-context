import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import {
  startContextRuntime,
  type ContextRuntimeHandle,
} from '../../src/runtime/context-runtime.js';

export interface ScratchHome {
  root: string;
  home: string;
  dbPath: string;
  codexSessionsDir: string;
  claudeProjectsDir: string;
  /** The ECHO_CONTEXT_* environment that points a daemon at this home. */
  env: Record<string, string>;
  remove: () => void;
}

/** A throwaway home with empty session directories for both providers. */
export function createScratchHome(): ScratchHome {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'echo-context-scratch-')));
  const home = join(root, 'home');
  const codexSessionsDir = join(root, 'codex-sessions');
  const claudeProjectsDir = join(root, 'claude-projects');
  mkdirSync(codexSessionsDir, { recursive: true });
  mkdirSync(claudeProjectsDir, { recursive: true });
  return {
    root,
    home,
    dbPath: join(home, 'data', 'context.db'),
    codexSessionsDir,
    claudeProjectsDir,
    env: {
      ECHO_CONTEXT_HOME: home,
      ECHO_CONTEXT_CODEX_SESSIONS_DIR: codexSessionsDir,
      ECHO_CONTEXT_CLAUDE_PROJECTS_DIR: claudeProjectsDir,
    },
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

export interface ScratchRuntime {
  runtime: ContextRuntimeHandle;
  /** Base URL without a path, for /healthz and /mcp/recent-calls. */
  baseUrl: string;
  callTool: (name: string, args: Record<string, unknown>) => Promise<ToolCallResult>;
  /** The roster as a client sees it: each tool's name and argument schema. */
  listTools: () => Promise<ListedTool[]>;
  /** The stored turns whose text contains `query`, as `search_memories` returns them. */
  search: (query: string) => Promise<SearchMatch[]>;
  stop: () => Promise<void>;
}

export interface SearchMatch {
  id: string;
  source: string;
  content: string;
  metadata: Record<string, unknown>;
}

export interface ListedTool {
  name: string;
  inputSchema: {
    properties?: Record<string, { type?: string }>;
    required?: string[];
  };
}

export interface ToolCallResult {
  isError: boolean;
  /** The text the tool returned, as a client reads it. */
  text: string;
}

/** Start the real daemon runtime on a spare loopback port: SQLite storage,
 * the MCP server, and both capture adapters reading the scratch directories. */
export async function startScratchRuntime(scratch: ScratchHome): Promise<ScratchRuntime> {
  const runtime = await startContextRuntime({
    ...resolveContextRuntimeConfig(scratch.env),
    port: 0,
  });
  return {
    runtime,
    baseUrl: runtime.mcp.url.replace(/\/mcp$/, ''),
    callTool: (name, args) => callTool(runtime.mcp.url, name, args),
    listTools: async () => {
      const client = new Client({ name: 'echo-test', version: '0.0.0' });
      await client.connect(new StreamableHTTPClientTransport(new URL(runtime.mcp.url)));
      try {
        return (await client.listTools()).tools as ListedTool[];
      } finally {
        await client.close();
      }
    },
    search: async (query) => {
      const result = await callTool(runtime.mcp.url, 'search_memories', { query, limit: 10 });
      return (JSON.parse(result.text) as { matches: SearchMatch[] }).matches;
    },
    stop: () => runtime.stop(),
  };
}

export async function callTool(
  url: string,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  const client = new Client({ name: 'echo-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  try {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
    return {
      isError: result.isError === true,
      text: (result.content ?? []).map((part) => part.text ?? '').join('\n'),
    };
  } finally {
    await client.close();
  }
}
