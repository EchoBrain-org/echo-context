import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import { renderLaunchdPlist } from '../../src/runtime/launchd.js';
import { inShellHoldingSecrets } from '../fixtures/secret-shell.js';

// AGENTS.md: "Never put product credentials in this package, its plist, logs,
// or evidence."
describe('the launchd plist', () => {
  it('is exactly the document below, whatever the installing shell holds', () => {
    const cliPath = fileURLToPath(import.meta.url);

    const plist = inShellHoldingSecrets(() =>
      renderLaunchdPlist(
        'com.echo.context.candidate',
        cliPath,
        resolveContextRuntimeConfig({
          ...process.env,
          ECHO_CONTEXT_HOME: '/tmp/context-home',
          ECHO_CONTEXT_PORT: '39999',
          ECHO_CONTEXT_CODEX_SESSIONS_DIR: '/tmp/codex-sessions',
          ECHO_CONTEXT_CLAUDE_PROJECTS_DIR: '/tmp/claude-projects',
          ECHO_CONTEXT_INSTANCE_NONCE: 'nonce-123',
          ECHO_CONTEXT_ARTIFACT_DIGEST: 'a'.repeat(64),
          ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST: 'b'.repeat(64),
          ECHO_CONTEXT_DATABASE_DIGEST: 'c'.repeat(64),
        }),
      ),
    );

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
