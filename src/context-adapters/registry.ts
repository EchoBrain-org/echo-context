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
export const PROVIDERS: readonly ProviderDefinition[] = Object.freeze([
  {
    app: CLAUDE_CODE_APP,
    normalize: adaptClaudeCode,
    capture: {
      startup_priority: 20,
      toggle: 'claude',
      directory: 'claude-projects-dir',
      default_directory: ['.claude', 'projects'],
      start: async (storage, directory) => {
        const { startClaudeCodeExtractor } = await import('../capture/extractors/claude-code.js');
        return startClaudeCodeExtractor(storage, { projectsPrefix: withTrailingSlash(directory) });
      },
    },
  },
  {
    app: CODEX_APP,
    normalize: adaptCodex,
    capture: {
      startup_priority: 10,
      toggle: 'codex',
      directory: 'codex-sessions-dir',
      default_directory: ['.codex', 'sessions'],
      start: async (storage, directory) => {
        const { startCodexExtractor } = await import('../capture/extractors/codex.js');
        return startCodexExtractor(storage, { sessionsPrefix: withTrailingSlash(directory) });
      },
    },
  },
  { app: 'cursor', normalize: adaptCursor },
  { app: 'git', normalize: adaptGit },
  { app: 'granola', normalize: adaptGranola },
]);

/** Every app name a caller may filter by. */
export const SOURCE_APP_NAMES = PROVIDERS.map((provider) => provider.app) as [string, ...string[]];

const quoted = (apps: readonly ProviderDefinition[]): string =>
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

const environmentName = (words: string): string =>
  `ECHO_CONTEXT_${words.toUpperCase().replaceAll('-', '_')}`;

/** Every capturing provider's configuration, in catch-up order: the flags,
 * the environment names and the default each is given. Configuration, the
 * command line and the plist are all spelled from this list. */
export const CAPTURE_OPTIONS = PROVIDERS.flatMap((provider) =>
  provider.capture === undefined ? [] : [{ app: provider.app, capture: provider.capture }],
)
  .sort((left, right) => left.capture.startup_priority - right.capture.startup_priority)
  .map(({ app, capture }) => ({
    app,
    start: capture.start,
    enableFlag: `--capture-${capture.toggle}`,
    disableFlag: `--no-capture-${capture.toggle}`,
    toggleEnv: environmentName(`capture-${capture.toggle}`),
    directoryFlag: `--${capture.directory}`,
    directoryEnv: environmentName(capture.directory),
    defaultDirectory: capture.default_directory,
  }));

export function createCaptureAdapterRegistrations(
  config: CaptureRuntimeConfig,
): readonly CaptureAdapterRegistration[] {
  return CAPTURE_OPTIONS.map(({ app, start }) => {
    const settings = config[app];
    if (settings === undefined) throw new Error(`no capture configuration for ${app}`);
    return {
      app,
      enabled: settings.enabled,
      start: (storage) => start(storage, settings.directory),
    };
  });
}

export function captureAdapterStatus(
  registrations: readonly CaptureAdapterRegistration[],
): Readonly<Record<string, boolean>> {
  return Object.freeze(
    Object.fromEntries(registrations.map((registration) => [registration.app, registration.enabled])),
  );
}
