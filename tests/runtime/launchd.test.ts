import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveContextRuntimeConfig } from '../../src/runtime/config.js';
import {
  REQUIRED_AUTHORITY_SAMPLES,
  advanceAuthorityAcceptanceWindow,
  bootstrapAndKickstartLaunchdAgent,
  acquireAuthorityOperationLock,
  renderLaunchdPlist,
} from '../../src/runtime/launchd.js';

describe('launchd package boundary', () => {
  const testCliPath = fileURLToPath(import.meta.url);

  it('requires consecutive acceptance and resets after a flapping sample', () => {
    let consecutive = 0;
    const observed: number[] = [];
    for (const accepted of [true, false, true, true, true]) {
      consecutive = advanceAuthorityAcceptanceWindow(consecutive, accepted);
      observed.push(consecutive);
    }
    expect(observed).toEqual([1, 0, 1, 2, REQUIRED_AUTHORITY_SAMPLES]);
  });

  it('bootstraps then explicitly kickstarts a dormant launchd job without killing it', () => {
    const calls: string[][] = [];
    bootstrapAndKickstartLaunchdAgent(
      'com.echo.context.candidate',
      '/tmp/context.plist',
      (args) => calls.push(args),
    );
    const domain = `gui/${process.getuid?.()}`;
    expect(calls).toEqual([
      ['enable', `${domain}/com.echo.context.candidate`],
      ['bootstrap', domain, '/tmp/context.plist'],
      ['kickstart', `${domain}/com.echo.context.candidate`],
    ]);
    expect(calls.flat()).not.toContain('-k');
  });

  it('does not kickstart after bootstrap fails and propagates kickstart failure', () => {
    const bootstrapCalls: string[][] = [];
    expect(() =>
      bootstrapAndKickstartLaunchdAgent(
        'com.echo.context.candidate',
        '/tmp/context.plist',
        (args) => {
          bootstrapCalls.push(args);
          if (args[0] === 'bootstrap') throw new Error('bootstrap rejected');
        },
      ),
    ).toThrow('bootstrap rejected');
    expect(bootstrapCalls.map((args) => args[0])).toEqual(['enable', 'bootstrap']);

    const kickstartCalls: string[][] = [];
    expect(() =>
      bootstrapAndKickstartLaunchdAgent(
        'com.echo.context.candidate',
        '/tmp/context.plist',
        (args) => {
          kickstartCalls.push(args);
          if (args[0] === 'kickstart') throw new Error('kickstart rejected');
        },
      ),
    ).toThrow('kickstart rejected');
    expect(kickstartCalls.map((args) => args[0])).toEqual([
      'enable',
      'bootstrap',
      'kickstart',
    ]);
  });

  it('renders a lean plist with no Project_echo or product secrets', () => {
    const config = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: '/tmp/context-home',
      ECHO_CONTEXT_DB_PATH: '/tmp/context-home/context.db',
    });
    const plist = renderLaunchdPlist(
      'com.echo.context.candidate',
      testCliPath,
      config,
    );
    expect(plist).toContain('com.echo.context.candidate');
    expect(plist).toContain(realpathSync(testCliPath));
    expect(plist).toContain('ECHO_CONTEXT_DB_PATH');
    expect(plist).not.toMatch(/ECHO_CONTEXT_(?:CAPTURE_)?CURSOR/);
    expect(plist).not.toMatch(/Project_echo|SLACK|ANTHROPIC|OPENAI_API_KEY|coord|backlog/i);
    expect(plist).toContain('<string>/dev/null</string>');
    expect(plist).not.toMatch(/daemon(?:\.error)?\.log/);
  });

  it('renders the per-install acceptance identity into the daemon environment', () => {
    const base = resolveContextRuntimeConfig({
      ECHO_CONTEXT_HOME: '/tmp/context-home',
      ECHO_CONTEXT_DB_PATH: '/tmp/context-home/context.db',
    });
    const config = {
      ...base,
      identity: {
        instanceNonce: 'nonce-123',
        artifactDigest: 'a'.repeat(64),
        promotionReceiptDigest: 'c'.repeat(64),
        databaseId: 'b'.repeat(32),
      },
    };
    const plist = renderLaunchdPlist(
      'com.echo.context',
      testCliPath,
      config,
    );
    expect(plist).toContain('nonce-123');
    expect(plist).toContain('a'.repeat(64));
    expect(plist).toContain('c'.repeat(64));
    expect(plist).toContain('b'.repeat(32));
  });
});

describe('operator commands', () => {
  it('serializes authority operations independently of candidate home', () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-authority-lock-'));
    const first = acquireAuthorityOperationLock(root);
    try {
      expect(() => acquireAuthorityOperationLock(root)).toThrow(/already running/);
    } finally {
      first.release();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
