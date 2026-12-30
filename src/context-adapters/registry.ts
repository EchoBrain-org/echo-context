import { CLAUDE_CODE_APP, CODEX_APP } from '../capture/provider-apps.js';
import { adaptClaudeCode } from '../normalize/adapters/claude-code.js';
import { adaptCodex } from '../normalize/adapters/codex.js';
import { adaptCursor } from '../normalize/adapters/cursor.js';
import { adaptGit } from '../normalize/adapters/git.js';
import { adaptGranola } from '../normalize/adapters/granola.js';
import type { AdapterRegistration } from '../normalize/types.js';
import type { CaptureRuntimeConfig } from '../runtime/config.js';
import type { CaptureAdapterRegistration, ProviderDefinition } from './contracts.js';

function withTrailingSlash(path: string): string {
  return path.endsWith('/') ? path : `${path}/`;
}

/** The providers, one definition each. Cursor, Git and Granola rows were
 * stored by earlier releases and are only read. */
export const PROVIDERS: readonly ProviderDefinition<CaptureRuntimeConfig>[] = Object.freeze([
  {
    app: CLAUDE_CODE_APP,
    normalize: adaptClaudeCode,
    capture: {
      startup_priority: 20,
      configure: (config) => ({
        enabled: config.claudeCode,
        start: async (storage) => {
          const { startClaudeCodeExtractor } = await import('../capture/extractors/claude-code.js');
          return startClaudeCodeExtractor(storage, {
            projectsPrefix: withTrailingSlash(config.claudeProjectsDir),
          });
        },
      }),
    },
  },
  {
    app: CODEX_APP,
    normalize: adaptCodex,
    capture: {
      startup_priority: 10,
      configure: (config) => ({
        enabled: config.codex,
        start: async (storage) => {
          const { startCodexExtractor } = await import('../capture/extractors/codex.js');
          return startCodexExtractor(storage, {
            sessionsPrefix: withTrailingSlash(config.codexSessionsDir),
          });
        },
      }),
    },
  },
  { app: 'cursor', normalize: adaptCursor },
  { app: 'git', normalize: adaptGit },
  { app: 'granola', normalize: adaptGranola },
]);

/** Every app name a caller may filter by. */
export const SOURCE_APP_NAMES = PROVIDERS.map((provider) => provider.app) as [string, ...string[]];

const quoted = (apps: readonly ProviderDefinition<CaptureRuntimeConfig>[]): string =>
  apps.map((provider) => `\`${provider.app}\``).join(', ');

/** The app names, for a description that only needs to name them. */
export const SOURCE_APPS_LIST = quoted(PROVIDERS);

/** The app names as a tool description lists them. */
export const SOURCE_APPS_PROSE = `${SOURCE_APPS_LIST}; this runtime captures ${quoted(
  PROVIDERS.filter((provider) => provider.capture !== undefined),
)}, and the rest are historical records`;

export function getNormalizationAdapterRegistry(): readonly AdapterRegistration[] {
  return PROVIDERS.map((provider) => ({ app: provider.app, adapter: provider.normalize }));
}

export function createCaptureAdapterRegistrations(
  config: CaptureRuntimeConfig,
): readonly CaptureAdapterRegistration[] {
  return PROVIDERS.flatMap((provider) =>
    provider.capture === undefined ? [] : [{ app: provider.app, capture: provider.capture }],
  )
    .sort((left, right) => left.capture.startup_priority - right.capture.startup_priority)
    .map(({ app, capture }) => ({ app, ...capture.configure(config) }));
}

export function captureAdapterStatus(
  registrations: readonly CaptureAdapterRegistration[],
): Readonly<Record<string, boolean>> {
  return Object.freeze(
    Object.fromEntries(registrations.map((registration) => [registration.app, registration.enabled])),
  );
}
