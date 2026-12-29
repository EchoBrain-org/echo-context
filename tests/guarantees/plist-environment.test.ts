import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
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
  // Not configuration: a name the resolver does not know stays out even
  // under the ECHO_CONTEXT_ prefix.
  ECHO_CONTEXT_SYNC_TOKEN: 'shell-secret-prefixed',
};

describe('the launchd plist', () => {
  const shell = process.env;
  afterEach(() => {
    process.env = shell;
  });

  it('is exactly the document below, whatever the installing shell holds', () => {
    // A shell that answers every name it is asked for with a secret, so no
    // credential has to be guessed by name here.
    process.env = new Proxy<NodeJS.ProcessEnv>(
      { ...SHELL_SECRETS },
      {
        get: (held, name) =>
          typeof name === 'string' ? (held[name] ?? `shell-secret-${name}`) : undefined,
        has: () => true,
      },
    );
    const config = resolveContextRuntimeConfig({
      ...process.env,
      ECHO_CONTEXT_HOME: '/tmp/context-home',
      ECHO_CONTEXT_PORT: '39999',
      ECHO_CONTEXT_CODEX_SESSIONS_DIR: '/tmp/codex-sessions',
      ECHO_CONTEXT_CLAUDE_PROJECTS_DIR: '/tmp/claude-projects',
      ECHO_CONTEXT_INSTANCE_NONCE: 'nonce-123',
      ECHO_CONTEXT_ARTIFACT_DIGEST: 'a'.repeat(64),
      ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST: 'b'.repeat(64),
      ECHO_CONTEXT_DATABASE_DIGEST: 'c'.repeat(64),
    });
    const cliPath = fileURLToPath(import.meta.url);

    const plist = renderLaunchdPlist('com.echo.context.candidate', cliPath, config);

    const environment = {
      ECHO_CONTEXT_HOME: '/tmp/context-home',
      ECHO_CONTEXT_DATA_DIR: '/tmp/context-home/data',
      ECHO_CONTEXT_DB_PATH: '/tmp/context-home/data/context.db',
      ECHO_CONTEXT_HOST: '127.0.0.1',
      ECHO_CONTEXT_PORT: '39999',
      ECHO_CONTEXT_CAPTURE_CODEX: 'true',
      ECHO_CONTEXT_CAPTURE_CLAUDE: 'true',
      ECHO_CONTEXT_CODEX_SESSIONS_DIR: '/tmp/codex-sessions',
      ECHO_CONTEXT_CLAUDE_PROJECTS_DIR: '/tmp/claude-projects',
      ECHO_CONTEXT_INSTANCE_NONCE: 'nonce-123',
      ECHO_CONTEXT_ARTIFACT_DIGEST: 'a'.repeat(64),
      ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST: 'b'.repeat(64),
      ECHO_CONTEXT_DATABASE_DIGEST: 'c'.repeat(64),
    };
    // Every key launchd is given. RunAtLoad starts the daemon at login,
    // KeepAlive restarts it after a crash, and both streams go to /dev/null
    // because nothing rotates a file launchd writes.
    expect(plist.replace(/<!--[\s\S]*?-->\n\s*/g, '')).toBe(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key>
    <string>com.echo.context.candidate</string>
    <key>ProgramArguments</key>
    <array>
      <string>${realpathSync(process.execPath)}</string>
      <string>${realpathSync(cliPath)}</string>
      <string>daemon</string>
      <string>run</string>
    </array>
    <key>WorkingDirectory</key>
    <string>/tmp/context-home</string>
    <key>EnvironmentVariables</key>
    <dict>
${Object.entries(environment)
  .map(([key, value]) => `      <key>${key}</key>\n      <string>${value}</string>`)
  .join('\n')}
    </dict>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <dict>
      <key>SuccessfulExit</key>
      <false/>
    </dict>
    <key>ThrottleInterval</key>
    <integer>10</integer>
    <key>ProcessType</key>
    <string>Background</string>
    <key>StandardOutPath</key>
    <string>/dev/null</string>
    <key>StandardErrorPath</key>
    <string>/dev/null</string>
  </dict>
</plist>
`);
  });
});
