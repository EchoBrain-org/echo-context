import type { CaptureEvent, QueryFilter, Storage } from '../../src/storage/interface.js';
import { readPages } from '../../src/storage/pages.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

/** The storage tests run on: the one implementation, on an in-memory database. */
export class TestStorage extends SqliteStorage {
  constructor() {
    super(':memory:');
  }
}

/** Every event a filter matches, in the query's order, read to the end. */
export async function allEvents(
  storage: Storage,
  filter: QueryFilter = {},
): Promise<CaptureEvent[]> {
  const events: CaptureEvent[] = [];
  for await (const page of readPages(storage, filter)) events.push(...page.events);
  return events;
}
