import { getRecord, getString } from './_shared.js';
import { codingSessionAdapter, presentStrings } from './coding-session.js';

export const CODEX_VERSION = 'codex@2';

export const adaptCodex = codingSessionAdapter({
  app: 'codex',
  version: CODEX_VERSION,
  label: 'codex',
  read: (meta) => {
    const codex = getRecord(meta, 'codex');
    const git = getRecord(meta, 'git');
    return {
      observedRoot: getString(meta, 'repo_root') ?? getString(meta, 'cwd'),
      originUrl: getString(git, 'origin_url'),
      model: getString(codex, 'model'),
      modelProvider: getString(codex, 'model_provider') ?? 'openai',
      ambient: {
        ...presentStrings(codex, {
          cli_version: 'cli_version',
          codex_source: 'source',
          reasoning_effort: 'reasoning_effort',
          approval_policy: 'approval_policy',
          sandbox_policy_type: 'sandbox_policy_type',
        }),
        ...presentStrings(git, { branch: 'branch' }),
      },
    };
  },
});
