/** The metadata field capture writes its provider's app name into. */
export const SOURCE_APP_FIELD = 'source_app';

function lowerAscii(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** The app of a row stored before capture recorded it, told by its source.
 * Migration 0007 holds the same table in SQL for the `source_app` column, so
 * neither changes without the other; a new provider is never added here. */
export function legacySourceApp(source: string): string | undefined {
  if (source.startsWith('git:')) return 'git';
  if (source.startsWith('api:granola')) return 'granola';
  const path = lowerAscii(source.replaceAll('\\', '/'));
  if (!path.startsWith('fs:')) return undefined;
  const directory = `${path}/`;
  if (directory.includes('/.claude/projects/')) return 'claude_code';
  if (directory.includes('/.codex/sessions/')) return 'codex';
  if (
    directory.includes('/library/application support/cursor/') ||
    directory.includes('/cursor/user/globalstorage/state.vscdb/')
  ) {
    return 'cursor';
  }
  return undefined;
}

/** Which app a stored row came from: what capture recorded, else what its
 * source says. Storage's `source_app` column is the same value. */
export function sourceAppOf(event: {
  source: string;
  metadata?: Record<string, unknown>;
}): string | undefined {
  const stamped = event.metadata?.[SOURCE_APP_FIELD];
  return typeof stamped === 'string' ? stamped : legacySourceApp(event.source);
}
