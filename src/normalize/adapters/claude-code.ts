import { getRecord, getString } from './_shared.js';
import { codingSessionAdapter, presentStrings } from './coding-session.js';

export const CLAUDE_CODE_VERSION = 'claude-code@2';

export const adaptClaudeCode = codingSessionAdapter({
  app: 'claude_code',
  version: CLAUDE_CODE_VERSION,
  label: 'claude-code',
  read: (meta) => ({
    observedRoot: getString(meta, 'repo_root'),
    originUrl: getString(getRecord(meta, 'git_state'), 'origin_url'),
    model: getString(meta, 'model'),
    modelProvider: 'anthropic',
    ambient: presentStrings(meta, {
      branch: 'branch',
      cli_version: 'cli_version',
      permission_mode: 'permission_mode',
    }),
  }),
});
