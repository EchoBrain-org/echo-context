import { getString } from './_shared.js';
import { codingSessionAdapter } from './coding-session.js';

export const adaptCodex = codingSessionAdapter({
  app: 'codex',
  label: 'codex',
  observedRoot: (meta) => getString(meta, 'repo_root') ?? getString(meta, 'cwd'),
});
