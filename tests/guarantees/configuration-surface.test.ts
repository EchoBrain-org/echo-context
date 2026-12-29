import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveEchoStatePaths } from '../../src/echo-home/state-paths.js';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';

const SRC = fileURLToPath(new URL('../../src', import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

/** The functions that take the whole environment and pick names from it. Each
 * is driven below with an environment that records every name it is asked for. */
const RESOLVERS: Record<string, RegExp> = {
  'src/runtime/config.ts': /^env: NodeJS\.ProcessEnv = process\.env,$/,
  'src/echo-home/state-paths.ts': /^env: NodeJS\.ProcessEnv = process\.env,$/,
  // The CLI overlays its flags on a copy and hands it to the resolver.
  'src/cli.ts': /^const env: NodeJS\.ProcessEnv = \{ \.\.\.process\.env \};$/,
};

function recordingEnvironment(): { env: NodeJS.ProcessEnv; consulted: Set<string> } {
  const consulted = new Set<string>();
  const env = new Proxy<NodeJS.ProcessEnv>(
    {},
    {
      get: (_target, name) => {
        if (typeof name === 'string') consulted.add(name);
        return undefined;
      },
      has: (_target, name) => {
        if (typeof name === 'string') consulted.add(name);
        return false;
      },
    },
  );
  return { env, consulted };
}

// AGENTS.md: "The runtime ... reads only `ECHO_CONTEXT_*` configuration."
describe('daemon configuration', () => {
  it('ignores look-alike variables from Project_echo and the providers', () => {
    const foreign = {
      ECHO_HOME: '/foreign/home',
      ECHO_DATA_DIR: '/foreign/data',
      ECHO_DB_PATH: '/foreign/echo.db',
      ECHO_HOST: '0.0.0.0',
      ECHO_PORT: '1234',
      HOST: '0.0.0.0',
      PORT: '4321',
      CODEX_HOME: '/foreign/codex',
      CLAUDE_CONFIG_DIR: '/foreign/claude',
    };

    expect(resolveContextRuntimeConfig(foreign)).toEqual(resolveContextRuntimeConfig({}));
  });

  it.each([
    ['the runtime configuration', (env: NodeJS.ProcessEnv) => resolveContextRuntimeConfig(env)],
    ['the state paths', (env: NodeJS.ProcessEnv) => resolveEchoStatePaths(undefined, env)],
  ])('%s consults no variable outside the ECHO_CONTEXT_ prefix', (_name, resolve) => {
    const { env, consulted } = recordingEnvironment();

    resolve(env);

    expect(consulted.size).toBeGreaterThan(0);
    expect([...consulted].filter((name) => !name.startsWith('ECHO_CONTEXT_'))).toEqual([]);
  });

  it('reads the process environment nowhere else, except by an ECHO_CONTEXT_ name', () => {
    const offending: string[] = [];
    for (const path of sourceFiles(SRC)) {
      const file = relative(join(SRC, '..'), path);
      readFileSync(path, 'utf8')
        .split('\n')
        .forEach((text, index) => {
          // Code only: a comment may name a variable, and may share a line with code.
          const line = text
            .replace(/\/\*.*?\*\//g, '')
            .replace(/^\s*(\/\/|\/\*|\*).*$/, '')
            .trim();
          const reads = (text: string): boolean =>
            // `process.env`, `process['env']`, or `env` taken out of `process`.
            /\bprocess\s*(\??\.|\[\s*['"`])\s*env\b/.test(text) ||
            /\benv\b[^=]*=\s*process\b(?!\s*\.)/.test(text);
          if (!reads(line)) return;
          if (!reads(line.replace(/\bprocess\.env(\.|\[')ECHO_CONTEXT_[A-Z_]+/g, ''))) return;
          if (RESOLVERS[file]?.test(line) === true) return;
          offending.push(`${file}:${index + 1}: ${line}`);
        });
    }

    expect(offending).toEqual([]);
  });
});
