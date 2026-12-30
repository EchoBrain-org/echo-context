// Source-app names and their stored-source prefixes.

import { homedir } from 'node:os';

export const SOURCE_APP_VALUES = ['cursor', 'claude_code', 'codex', 'git', 'granola'] as const;
export type SourceApp = (typeof SOURCE_APP_VALUES)[number];

// `git` maps to the `git:` scheme, not a home-directory path.
export function buildSourceAppMap(): Record<SourceApp, string> {
  const HOME = homedir();
  return {
    cursor: `fs:${HOME}/Library/Application Support/Cursor/`,
    claude_code: `fs:${HOME}/.claude/projects/`,
    codex: `fs:${HOME}/.codex/sessions/`,
    git: 'git:',
    granola: 'api:granola',
  };
}
