import { afterEach, describe, expect, it, vi } from 'vitest';

const launchd = vi.hoisted(() => ({ recovered: {} as Record<string, unknown> }));
vi.mock('../../src/runtime/launchd.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/runtime/launchd.js')>()),
  recoverLaunchdAuthority: () => Promise.resolve(launchd.recovered),
}));

describe('the exit status of recover', () => {
  const argv = process.argv;

  afterEach(() => {
    process.argv = argv;
    process.exitCode = undefined;
    vi.restoreAllMocks();
    vi.resetModules();
  });

  /** Run `echo-context recover` in this process, with launchd's answer given. */
  async function recover(
    recovered: Record<string, unknown>,
  ): Promise<{ status: number; stdout: string; stderr: string }> {
    launchd.recovered = recovered;
    const written = { stdout: '', stderr: '' };
    for (const stream of ['stdout', 'stderr'] as const) {
      vi.spyOn(process[stream], 'write').mockImplementation((chunk) => {
        written[stream] += String(chunk);
        return true;
      });
    }
    process.argv = [
      argv[0]!,
      'echo-context',
      'recover',
      '--home',
      '/nonexistent/echo-context-home',
      '--expected-artifact-digest',
      'a'.repeat(64),
      '--expected-promotion-receipt-digest',
      'b'.repeat(64),
    ];
    await import('../../src/cli.js');
    await vi.waitFor(() => expect(written.stdout + written.stderr).not.toBe(''));
    // The status is set in the turn that prints the result.
    await new Promise((resolve) => setImmediate(resolve));
    return { status: Number(process.exitCode ?? 0), ...written };
  }

  it('is 0 when recover settled on the service the receipt was heading for', async () => {
    const { status, stdout, stderr } = await recover({
      status: 'rolled_back',
      acceptedAuthority: 'legacy',
      legacyLabel: 'com.echo.legacy',
      nextLabel: 'com.echo.context',
    });
    expect(status).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ status: 'rolled_back' });
    expect(stderr).toBe('');
  }, 60_000);

  it('is 2, with the reason on stderr, when recover went back to the next service instead of finishing a rollback', async () => {
    const { status, stdout, stderr } = await recover({
      status: 'active_next',
      acceptedAuthority: 'next',
      legacyLabel: 'com.echo.legacy',
      nextLabel: 'com.echo.context',
      rollbackNotFinished: 'legacy launch agent com.echo.legacy did not remain running',
    });
    expect(status).toBe(2);
    expect(JSON.parse(stdout)).toMatchObject({ status: 'active_next' });
    expect(stderr).toBe(
      'echo-context: the rollback to com.echo.legacy was not finished; ' +
        'com.echo.context is the running service again: ' +
        'legacy launch agent com.echo.legacy did not remain running\n',
    );
  }, 60_000);
});
