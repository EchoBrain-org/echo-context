import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CaptureEvent } from '../../src/storage/interface.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

function eventInput(
  overrides: Partial<Omit<CaptureEvent, 'id'>> = {},
): Omit<CaptureEvent, 'id'> {
  return {
    source: 'fs:test',
    timestamp: '2026-04-30T12:00:00.000Z',
    content: 'hello',
    ...overrides,
  };
}

describe('getByIds', () => {
  let store: SqliteStorage;

  beforeEach(() => {
    store = new SqliteStorage(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('returns empty array for empty input without hitting storage', async () => {
    const out = (await store.getByIds([])).events;
    expect(out).toEqual([]);
  });

  it('returns events in the order requested, regardless of insertion order', async () => {
    const id1 = await store.append(eventInput({ content: 'first' }));
    const id2 = await store.append(eventInput({ content: 'second' }));
    const id3 = await store.append(eventInput({ content: 'third' }));

    // Request in reverse-of-insertion order.
    const out = (await store.getByIds([id3, id1, id2])).events;
    expect(out.map((e) => e.content)).toEqual(['third', 'first', 'second']);
    expect(out.map((e) => e.id)).toEqual([id3, id1, id2]);
  });

  it('silently drops missing ids (caller diffs the input vs output id sets)', async () => {
    const id1 = await store.append(eventInput({ content: 'present' }));
    const fakeId = '00000000-0000-0000-0000-000000000000';

    const out = (await store.getByIds([id1, fakeId])).events;
    expect(out).toHaveLength(1);
    expect(out[0]!.id).toBe(id1);
  });

  it('preserves order even when some requested ids are missing', async () => {
    const id1 = await store.append(eventInput({ content: 'a' }));
    const id2 = await store.append(eventInput({ content: 'b' }));
    const fakeId = '00000000-0000-0000-0000-000000000000';

    const out = (await store.getByIds([fakeId, id2, id1])).events;
    expect(out.map((e) => e.content)).toEqual(['b', 'a']);
  });

  it('preserves all fields on returned events', async () => {
    const id = await store.append(
      eventInput({
        source: 'api:github',
        timestamp: '2026-04-30T10:00:00.000Z',
        content: '{"issue":234}',
        metadata: { repo: 'echo', kind: 'issue' },
      }),
    );

    const out = (await store.getByIds([id])).events;
    expect(out).toHaveLength(1);
    const ev = out[0]!;
    expect(ev.source).toBe('api:github');
    expect(ev.timestamp).toBe('2026-04-30T10:00:00.000Z');
    expect(ev.content).toBe('{"issue":234}');
    expect(ev.metadata).toEqual({ repo: 'echo', kind: 'issue' });
  });

  it('handles duplicates in input by returning the event multiple times', async () => {
    // The same id passed twice yields two copies.
    const id1 = await store.append(eventInput({ content: 'dup' }));
    const out = (await store.getByIds([id1, id1, id1])).events;
    expect(out).toHaveLength(3);
    expect(out.every((e) => e.id === id1)).toBe(true);
  });
});
