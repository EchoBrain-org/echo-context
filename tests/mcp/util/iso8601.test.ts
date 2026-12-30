import { describe, expect, it } from 'vitest';
import { MemoryStorage } from '../../../src/storage/memory.js';
import { searchMemories } from '../../../src/mcp/tools/search-memories.js';
import { assertIsoWithOffset, isoStringWithOffset } from '../../../src/mcp/util/iso8601.js';
import { canonicalizeTimestamp } from '../../../src/util/timestamp.js';

const ACCEPTED = [
  '2026-04-30T12:00:00Z',
  '2026-04-30T12:00:00.000Z',
  '2026-04-30T05:00:00-07:00',
  '2026-04-30T05:00:00-0700',
  '2026-04-30T17:30:00.123456+05:30',
];
const REFUSED = [
  '2026-04-30T12:00:00',
  '2026-04-30',
  '2026-04-30T05:00:00-07',
  '2026-04-30T25:00:00Z',
  '2026-04-30T05:00:00+24:00',
  'yesterday',
];

describe('timestamps a tool accepts', () => {
  it('are exactly those the query can read', () => {
    for (const value of ACCEPTED) {
      expect(isoStringWithOffset.safeParse(value).success, value).toBe(true);
      expect(() => assertIsoWithOffset('tool', 'since', value), value).not.toThrow();
      expect(() => canonicalizeTimestamp(value), value).not.toThrow();
    }
    for (const value of REFUSED) {
      expect(isoStringWithOffset.safeParse(value).success, value).toBe(false);
      expect(() => assertIsoWithOffset('tool', 'since', value), value).toThrow(
        /tool: since must be a valid ISO 8601 timestamp with an explicit offset/,
      );
    }
  });

  it('refuses an hours-only offset by name, before the search runs', async () => {
    await expect(
      searchMemories(new MemoryStorage(), { since: '2026-04-30T05:00:00-07' }),
    ).rejects.toThrow(/search_memories: since must be a valid ISO 8601 timestamp/);
  });
});
