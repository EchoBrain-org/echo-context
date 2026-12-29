import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { renderLaunchdPlist } from '../../src/runtime/launchd.js';

// AGENTS.md: "Never put product credentials in this package, its plist, logs,
// or evidence."
const SHELL_SECRETS = {
  ANTHROPIC_API_KEY: 'shell-secret-anthropic',
  OPENAI_API_KEY: 'shell-secret-openai',
  GITHUB_TOKEN: 'shell-secret-github',
  AWS_SECRET_ACCESS_KEY: 'shell-secret-aws',
  SLACK_BOT_TOKEN: 'shell-secret-slack',
  ECHO_API_KEY: 'shell-secret-echo',
};

function environmentKeys(plist: string): string[] {
  const dict = /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(plist)?.[1];
  if (dict === undefined) throw new Error('plist has no EnvironmentVariables dictionary');
  return [...dict.matchAll(/<key>([^<]+)<\/key>/g)].map((match) => match[1]!);
}

describe('the launchd plist', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('carries only ECHO_CONTEXT_* variables and nothing from an installing shell that holds credentials', () => {
    for (const [name, value] of Object.entries(SHELL_SECRETS)) vi.stubEnv(name, value);
    const config = resolveContextRuntimeConfig({
      ...process.env,
      ECHO_CONTEXT_HOME: '/tmp/context-home',
      ECHO_CONTEXT_INSTANCE_NONCE: 'nonce-123',
      ECHO_CONTEXT_ARTIFACT_DIGEST: 'a'.repeat(64),
      ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST: 'b'.repeat(64),
      ECHO_CONTEXT_DATABASE_DIGEST: 'c'.repeat(64),
    });

    const plist = renderLaunchdPlist(
      'com.echo.context.candidate',
      fileURLToPath(import.meta.url),
      config,
    );

    const keys = environmentKeys(plist);
    expect(keys).toContain('ECHO_CONTEXT_DB_PATH');
    expect(keys.filter((key) => !key.startsWith('ECHO_CONTEXT_'))).toEqual([]);
    expect(plist).not.toContain('shell-secret-');
  });
});
