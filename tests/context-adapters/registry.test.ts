import { describe, expect, it } from 'vitest';
import { CLAUDE_CODE_APP, CODEX_APP } from '../../src/capture/provider-apps.js';
import {
  captureAdapterStatus,
  createCaptureAdapterRegistrations,
  getNormalizationAdapterRegistry,
  PROVIDERS,
  SOURCE_APP_NAMES,
  SOURCE_APPS_PROSE,
} from '../../src/context-adapters/registry.js';
import type { CaptureRuntimeConfig } from '../../src/runtime/config.js';

const CONFIG: CaptureRuntimeConfig = {
  codex: true,
  claudeCode: false,
  codexSessionsDir: '/tmp/codex-sessions',
  claudeProjectsDir: '/tmp/claude-projects',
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

  it('give the tool descriptions their list of app names', () => {
    expect(SOURCE_APPS_PROSE).toBe(
      '`claude_code`, `codex`, `cursor`, `git`, `granola`; this runtime captures `claude_code`, `codex`, and the rest are historical records',
    );
  });
});
