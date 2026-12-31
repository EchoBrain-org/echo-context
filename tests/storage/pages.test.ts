import { describe, expect, it } from 'vitest';
import type { EventPage, QueryFilter, Storage } from '../../src/storage/interface.js';
import { readPages } from '../../src/storage/pages.js';

/** Three pages of one event, answered at once: only the reader decides when
 * the next is asked for. */
function threePages(asked: QueryFilter[]): Storage {
  return {
    query: async (filter: QueryFilter = {}): Promise<EventPage> => {
      asked.push(filter);
      const n = asked.length;
      const timestamp = `2026-01-01T00:00:0${n}.000Z`;
      return {
        events: [{ id: `e${n}`, source: 'git:repo', timestamp, content: '' }],
        next: n < 3 ? { timestamp, id: `e${n}` } : null,
      };
    },
  } as unknown as Storage;
}

describe('readPages', () => {
  it('follows each page\'s cursor to the end of the range', async () => {
    const asked: QueryFilter[] = [];
    const ids: string[] = [];
    for await (const page of readPages(threePages(asked), { source: 'git:repo', limit: 1 })) {
      ids.push(...page.events.map((event) => event.id));
    }
    expect(ids).toEqual(['e1', 'e2', 'e3']);
    expect(asked.map((filter) => filter.cursor?.id)).toEqual([undefined, 'e1', 'e2']);
    expect(asked.every((filter) => filter.source === 'git:repo' && filter.limit === 1)).toBe(true);
  });

  it('lets other work run between two pages', async () => {
    const asked: QueryFilter[] = [];
    const order: string[] = [];
    // Queued behind whatever the event loop already holds: it runs only if
    // the reader gives the loop a turn.
    setImmediate(() => order.push('other work'));
    for await (const page of readPages(threePages(asked), {})) {
      order.push(page.events[0]!.id);
    }
    expect(order.slice(0, 3)).toEqual(['e1', 'other work', 'e2']);
  });

  it('stops before the next page when the request is cancelled', async () => {
    const asked: QueryFilter[] = [];
    const cancel = new AbortController();
    const read = async (): Promise<void> => {
      for await (const page of readPages(threePages(asked), {}, cancel.signal)) {
        void page;
        cancel.abort(new Error('cancelled by client'));
      }
    };
    await expect(read()).rejects.toThrow('cancelled by client');
    expect(asked).toHaveLength(1);
  });
});
