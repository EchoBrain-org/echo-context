import { describe, expect, it } from 'vitest';
import { largestFitting } from '../../../src/mcp/wire-shape/bytes.js';
import { projectMatch } from '../../../src/mcp/wire-shape/match.js';
import type { CaptureEvent } from '../../../src/storage/interface.js';

function ev(overrides: Partial<CaptureEvent>): CaptureEvent {
  return {
    id: 'fixed-id',
    source: 'fs:/tmp/x.jsonl',
    timestamp: '2026-05-08T22:00:00.000Z',
    content: '',
    ...overrides,
  };
}

const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

describe('projectMatch — as stored', () => {
  it('returns source, content and metadata whole, whatever their size', () => {
    const source = 'fs:/' + '\\"'.repeat(7_000);
    const content = 'a long turn '.repeat(20_000);
    const metadata = {
      session_id: 'abc',
      tool_calls: Array.from({ length: 50 }, (_, i) => ({
        name: 'Bash',
        args: 'a'.repeat(2_000),
        output: 'b'.repeat(4_000),
        call_id: `call_${i}`,
      })),
      ...Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`key_${i}`, 'small'])),
    };

    const m = projectMatch(ev({ source, content, metadata }));

    expect(m.source).toBe(source);
    expect(m.content).toBe(content);
    expect(m.metadata).toEqual(metadata);
    expect(m.truncations).toEqual([]);
    expect(m.bytes_elided).toBeUndefined();
    expect(m.metadata_bytes_elided).toBeUndefined();
  });

  it('omits metadata when the row has none', () => {
    const m = projectMatch(ev({ content: 'small' }));
    expect(m).toEqual({
      id: 'fixed-id',
      source: 'fs:/tmp/x.jsonl',
      timestamp: '2026-05-08T22:00:00.000Z',
      content: 'small',
      truncations: [],
    });
  });
});

describe('projectMatch — fitting one atom to a room', () => {
  it('leaves an atom that fits the room untouched', () => {
    const m = projectMatch(ev({ content: 'x'.repeat(1_000), metadata: { a: 'b' } }), 2_000);
    expect(m.content).toBe('x'.repeat(1_000));
    expect(m.metadata).toEqual({ a: 'b' });
    expect(m.truncations).toEqual([]);
  });

  it('clips content to head + marker + tail and reports the bytes dropped', () => {
    const big = 'HEAD_SENTINEL_' + 'a'.repeat(50_000) + 'b'.repeat(50_000) + '_TAIL_SENTINEL';
    const m = projectMatch(ev({ content: big }), 10_000);
    expect(jsonBytes(m.content)).toBeLessThanOrEqual(10_000);
    expect(m.content.startsWith('HEAD_SENTINEL_')).toBe(true);
    expect(m.content.endsWith('_TAIL_SENTINEL')).toBe(true);
    expect(m.content).toMatch(/\[\d+\s*bytes elided\]/);
    expect(m.bytes_elided).toBeGreaterThan(90_000);
    expect(m.truncations).toEqual(['content']);
  });

  it('uses the whole room for escape-heavy content, not half of it', () => {
    for (const unit of ['a', '\\', '\n', '\u0001']) {
      const cost = jsonBytes(unit) - 2;
      const m = projectMatch(ev({ content: unit.repeat(Math.ceil(11_000 / cost)) }), 10_000);
      expect(jsonBytes(m.content)).toBeLessThanOrEqual(10_000);
      expect(jsonBytes(m.content)).toBeGreaterThan(10_000 - 64);
      expect(m.truncations).toEqual(['content']);
    }
  });

  it('clips multibyte content without splitting a code point', () => {
    const m = projectMatch(ev({ content: '😀'.repeat(5_000) }), 10_000);
    expect(Buffer.byteLength(m.content, 'utf8')).toBeLessThanOrEqual(10_000);
    expect(m.content).not.toContain('�');
    expect(m.content).toMatch(/bytes elided/);
  });

  it('replaces the largest metadata values first and keeps small neighbours', () => {
    const m = projectMatch(
      ev({
        metadata: {
          session_id: 'abc',
          huge: 'x'.repeat(20_000),
          large: { nested: 'y'.repeat(6_000) },
          git_state: { branch: 'main' },
        },
      }),
      10_000,
    );
    expect(m.metadata).toEqual({
      session_id: 'abc',
      huge: { __elided: true, original_size: 20_002 },
      large: { nested: 'y'.repeat(6_000) },
      git_state: { branch: 'main' },
    });
    expect(m.metadata_bytes_elided).toBeGreaterThan(19_000);
    expect(m.truncations).toEqual(['metadata']);
  });

  it('gives content the room metadata leaves', () => {
    const m = projectMatch(
      ev({ content: 'c'.repeat(9_000), metadata: { note: 'n'.repeat(4_000) } }),
      10_000,
    );
    expect(m.metadata).toEqual({ note: 'n'.repeat(4_000) });
    expect(jsonBytes(m.content) + jsonBytes(m.metadata)).toBeLessThanOrEqual(10_000);
    expect(m.truncations).toEqual(['content']);
  });

  it('returns empty metadata when even the placeholders do not fit', () => {
    const metadata = Object.fromEntries(
      Array.from({ length: 500 }, (_, i) => [`key_${i}`, 'v'.repeat(100)]),
    );
    const m = projectMatch(ev({ metadata }), 1_000);
    expect(m.metadata).toEqual({});
    expect(m.metadata_bytes_elided).toBe(jsonBytes(metadata));
    expect(m.truncations).toEqual(['metadata']);
  });
});

describe('largestFitting', () => {
  it('finds the largest count that fits', () => {
    expect(largestFitting(100, (n) => n <= 37)).toBe(37);
    expect(largestFitting(100, () => true)).toBe(100);
    expect(largestFitting(100, (n) => n === 0)).toBe(0);
    expect(largestFitting(0, () => false)).toBe(0);
  });
});
