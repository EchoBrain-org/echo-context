import { describe, expect, it } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';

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

  it('consults no variable outside the ECHO_CONTEXT_ prefix', () => {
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

    resolveContextRuntimeConfig(env);

    expect(consulted.size).toBeGreaterThan(0);
    expect([...consulted].filter((name) => !name.startsWith('ECHO_CONTEXT_'))).toEqual([]);
  });
});
