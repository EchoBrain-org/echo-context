import { describe, expect, it } from 'vitest';
import { CLAUDE_CODE_APP, CODEX_APP } from '../../src/capture/provider-apps.js';
import {
  CAPTURE_OPTIONS,
  captureAdapterStatus,
  createCaptureAdapterRegistrations,
  getNormalizationAdapterRegistry,
  PROVIDERS,
  SOURCE_APP_NAMES,
  SOURCE_APPS_PROSE,
} from '../../src/context-adapters/registry.js';
import type { CaptureRuntimeConfig } from '../../src/runtime/config.js';

const CONFIG: CaptureRuntimeConfig = {
  codex: { enabled: true, directory: '/tmp/codex-sessions' },
  claude_code: { enabled: false, directory: '/tmp/claude-projects' },
};

describe('the provider definitions', () => {
  it('name each provider once, and a reader for each', () => {
    expect(SOURCE_APP_NAMES).toEqual(['claude_code', 'codex', 'cursor', 'git', 'granola']);
    expect(new Set(SOURCE_APP_NAMES).size).toBe(SOURCE_APP_NAMES.length);
    expect(getNormalizationAdapterRegistry().map((entry) => entry.app)).toEqual(SOURCE_APP_NAMES);
  });

  it('capture only Codex and Claude Code, Codex first, under the name their rows carry', () => {
    const captures = createCaptureAdapterRegistrations(CONFIG);
    expect(captures.map((entry) => [entry.app, entry.enabled])).toEqual([
      [CODEX_APP, true],
      [CLAUDE_CODE_APP, false],
    ]);
    expect(captureAdapterStatus(captures)).toEqual({ codex: true, claude_code: false });
    const priorities = PROVIDERS.flatMap((provider) => provider.capture?.startup_priority ?? []);
    expect(new Set(priorities).size).toBe(priorities.length);
  });

  it('spell each capturing provider\'s flags, environment names and default folder', () => {
    expect(
      CAPTURE_OPTIONS.map((option) => ({ ...option, start: undefined })),
    ).toEqual([
      {
        app: 'codex',
        start: undefined,
        enableFlag: '--capture-codex',
        disableFlag: '--no-capture-codex',
        toggleEnv: 'ECHO_CONTEXT_CAPTURE_CODEX',
        directoryFlag: '--codex-sessions-dir',
        directoryEnv: 'ECHO_CONTEXT_CODEX_SESSIONS_DIR',
        defaultDirectory: ['.codex', 'sessions'],
      },
      {
        app: 'claude_code',
        start: undefined,
        enableFlag: '--capture-claude',
        disableFlag: '--no-capture-claude',
        toggleEnv: 'ECHO_CONTEXT_CAPTURE_CLAUDE',
        directoryFlag: '--claude-projects-dir',
        directoryEnv: 'ECHO_CONTEXT_CLAUDE_PROJECTS_DIR',
        defaultDirectory: ['.claude', 'projects'],
      },
    ]);
  });

  it('give the tool descriptions their list of app names', () => {
    expect(SOURCE_APPS_PROSE).toBe(
      '`claude_code`, `codex`, `cursor`, `git`, `granola`; this runtime captures `claude_code`, `codex`, and the rest are historical records',
    );
  });
});
