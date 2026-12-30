import { getString } from './_shared.js';
import { codingSessionAdapter } from './coding-session.js';

export const adaptClaudeCode = codingSessionAdapter({
  app: 'claude_code',
  label: 'claude-code',
  observedRoot: (meta) => getString(meta, 'repo_root'),
});
