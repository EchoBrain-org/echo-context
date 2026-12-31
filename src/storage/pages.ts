import type { EventPage, QueryFilter, Storage } from './interface.js';

/** Every page of a query in order, until the range is exhausted or the caller
 * stops reading. A storage read is synchronous, so between pages this lets
 * other requests run, and stops if this one was cancelled. */
export async function* readPages(
  storage: Storage,
  filter: QueryFilter,
  signal?: AbortSignal,
): AsyncGenerator<EventPage> {
  let cursor = filter.cursor;
  for (;;) {
    const page = await storage.query(cursor === undefined ? filter : { ...filter, cursor });
    yield page;
    if (page.next === null) return;
    cursor = page.next;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (signal?.aborted === true) {
      throw signal.reason instanceof Error ? signal.reason : new Error('request aborted');
    }
  }
}
