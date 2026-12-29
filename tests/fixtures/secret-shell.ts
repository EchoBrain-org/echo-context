/** Variables an installing shell commonly holds. None is a real secret. */
export const SHELL_SECRETS = {
  ANTHROPIC_API_KEY: 'shell-secret-anthropic',
  OPENAI_API_KEY: 'shell-secret-openai',
  GITHUB_TOKEN: 'shell-secret-github',
  AWS_SECRET_ACCESS_KEY: 'shell-secret-aws',
  SLACK_BOT_TOKEN: 'shell-secret-slack',
  ECHO_API_KEY: 'shell-secret-echo',
  // Not configuration: a name the resolver does not know stays out even
  // under the ECHO_CONTEXT_ prefix.
  ECHO_CONTEXT_SYNC_TOKEN: 'shell-secret-prefixed',
};

/** Run `body` in a shell that answers every variable it is asked for with a
 * value starting `shell-secret-`, so no credential has to be guessed by name. */
export function inShellHoldingSecrets<T>(body: () => T): T {
  const shell = process.env;
  process.env = new Proxy<NodeJS.ProcessEnv>(
    { ...SHELL_SECRETS },
    {
      get: (held, name) =>
        typeof name === 'string' ? (held[name] ?? `shell-secret-${name}`) : undefined,
      has: () => true,
    },
  );
  try {
    return body();
  } finally {
    process.env = shell;
  }
}
