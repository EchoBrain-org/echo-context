/** Lets cancellation and other requests run between storage pages: storage reads are
 * synchronous, so a scan that never yields cannot be interrupted. */
export async function yieldToEventLoop(signal: AbortSignal | undefined): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (signal?.aborted === true) {
    throw signal.reason instanceof Error ? signal.reason : new Error('request aborted');
  }
}
