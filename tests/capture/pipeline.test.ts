import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  canonicalizeTimestamp,
  createExtractorFilesystemPolicy,
  processExtractorCandidate,
  type PipelineResult,
} from '../../src/capture/pipeline.js';
import type { Storage } from '../../src/storage/interface.js';
import { allEvents, TestStorage } from '../fixtures/storage.js';
import { captureStdout } from '../fixtures/stdout.js';

let restoreStdout: () => void;

const CAPTURED = 'fs:/captured/session.jsonl';
const policy = createExtractorFilesystemPolicy({ roots: ['/captured'] });
const processCandidate = (event: unknown, storage: Storage): Promise<PipelineResult> =>
  processExtractorCandidate(event, storage, policy);

function validEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source: CAPTURED,
    timestamp: '2026-04-30T12:00:00.000Z',
    content: 'hello',
    ...overrides,
  };
}

describe('processExtractorCandidate', () => {
  let storage: TestStorage;

  beforeEach(() => {
    storage = new TestStorage();
    ({ restore: restoreStdout } = captureStdout());
  });

  afterEach(() => {
    restoreStdout();
  });

  describe('accept path', () => {
    it('appends to storage and returns the id when the source is under a root', async () => {
      const before = await storage.count();
      const result = await processCandidate(
        validEvent({ content: '{"issue":234}' }),
        storage,
      );

      expect(result.accepted).toBe(true);
      if (!result.accepted) throw new Error('unreachable');
      expect(typeof result.id).toBe('string');
      expect(result.id.length).toBeGreaterThan(0);

      const after = await storage.count();
      expect(after).toBe(before + 1);

      const all = await allEvents(storage, { order: 'asc' });
      expect(all).toHaveLength(1);
      expect(all[0]!.id).toBe(result.id);
      expect(all[0]!.source).toBe(CAPTURED);
      expect(all[0]!.content).toBe('{"issue":234}');
    });

    it('preserves metadata through the pipeline', async () => {
      const result = await processCandidate(
        validEvent({
          metadata: { repo: 'echo', kind: 'issue' },
        }),
        storage,
      );

      expect(result.accepted).toBe(true);
      const [evt] = await allEvents(storage, { order: 'asc' });
      expect(evt!.metadata).toEqual({ repo: 'echo', kind: 'issue' });
    });

    it('drops any caller-supplied id; storage assigns its own', async () => {
      const result = await processCandidate(
        validEvent({ id: 'caller-supplied-id' }),
        storage,
      );

      expect(result.accepted).toBe(true);
      if (!result.accepted) throw new Error('unreachable');
      expect(result.id).not.toBe('caller-supplied-id');
      const [evt] = await allEvents(storage, { order: 'asc' });
      expect(evt!.id).toBe(result.id);
    });
  });

  describe('reject path — a source outside the extractor roots', () => {
    it('does not touch storage and names the reason', async () => {
      for (const source of ['fs:/etc/passwd', 'fs:/captured-elsewhere/x.jsonl', 'api:granola', 'fs:']) {
        expect(await processCandidate(validEvent({ source }), storage)).toEqual({
          accepted: false,
          reason: 'unknown_path',
        });
      }
      expect(await storage.count()).toBe(0);
    });
  });

  describe('reject path — malformed event', () => {
    const cases: { name: string; input: unknown }[] = [
      { name: 'null', input: null },
      { name: 'empty object', input: {} },
      { name: 'missing source', input: { timestamp: '2026-04-30T12:00:00Z', content: 'x' } },
      { name: 'content that is not text', input: { source: CAPTURED, timestamp: 't', content: 7 } },
    ];

    for (const c of cases) {
      it(`returns malformed_event without touching storage (${c.name})`, async () => {
        const before = await storage.count();
        const r = await processCandidate(c.input, storage);
        expect(r).toEqual({ accepted: false, reason: 'malformed_event' });
        const after = await storage.count();
        expect(after).toBe(before);
        expect(after).toBe(0);
      });
    }
  });

  describe('storage is dependency-injected', () => {
    it('two distinct storage instances do not share state', async () => {
      const a = new TestStorage();
      const b = new TestStorage();

      await processCandidate(validEvent(), a);
      expect(await a.count()).toBe(1);
      expect(await b.count()).toBe(0);
    });
  });

  describe('timestamp canonicalization at the chokepoint (item 022 Bug A)', () => {

    it('Z-suffixed input is stored unchanged', async () => {
      await processCandidate(
        validEvent({ timestamp: '2026-05-08T07:00:00.000Z' }),
        storage,
      );
      const [evt] = await allEvents(storage);
      expect(evt!.timestamp).toBe('2026-05-08T07:00:00.000Z');
    });

    it('+07:00 offset input is converted to canonical Z form', async () => {
      await processCandidate(
        validEvent({ timestamp: '2026-05-08T14:00:00.000+07:00' }),
        storage,
      );
      const [evt] = await allEvents(storage);
      expect(evt!.timestamp).toBe('2026-05-08T07:00:00.000Z');
    });

    it('-07:00 offset input is converted to canonical Z form (the git-watcher case)', async () => {
      await processCandidate(
        validEvent({ timestamp: '2026-05-08T00:00:00.000-07:00' }),
        storage,
      );
      const [evt] = await allEvents(storage);
      expect(evt!.timestamp).toBe('2026-05-08T07:00:00.000Z');
    });

    it('preserves millisecond precision through canonicalization', async () => {
      await processCandidate(
        validEvent({ timestamp: '2026-05-08T00:18:26.123-07:00' }),
        storage,
      );
      const [evt] = await allEvents(storage);
      expect(evt!.timestamp).toBe('2026-05-08T07:18:26.123Z');
    });

    it('naive (TZ-less) input is canonicalized assuming UTC (N1 policy)', async () => {
      await processCandidate(
        validEvent({ timestamp: '2026-05-08T07:00:00' }),
        storage,
      );
      const [evt] = await allEvents(storage);
      expect(evt!.timestamp).toBe('2026-05-08T07:00:00.000Z');
    });
  });

  describe('reject path — unparseable timestamp (Bug B)', () => {

    it('rejects with invalid_timestamp instead of throwing; storage untouched', async () => {
      const result = await processCandidate(
        validEvent({ timestamp: 'n/a' }),
        storage,
      );

      expect(result).toEqual({ accepted: false, reason: 'invalid_timestamp' });
      expect(await storage.count()).toBe(0);
    });

    it('logs a warn line naming the rejection reason and the kind of source', async () => {
      const captured = captureStdout();
      try {
        await processCandidate(validEvent({ timestamp: 'n/a' }), storage);
      } finally {
        captured.restore();
      }
      const out = captured.writes.join('');
      expect(out).toContain('invalid_timestamp');
      expect(out).toContain('"kind":"fs"');
      expect(out).not.toContain('/captured');
    });
  });
});

describe('canonicalizeTimestamp (pure helper)', () => {
  it('returns Z-form unchanged', () => {
    expect(canonicalizeTimestamp('2026-05-08T07:00:00.000Z')).toBe('2026-05-08T07:00:00.000Z');
  });

  it('converts +HH:MM offset to Z', () => {
    expect(canonicalizeTimestamp('2026-05-08T14:00:00.000+07:00')).toBe(
      '2026-05-08T07:00:00.000Z',
    );
  });

  it('converts -HH:MM offset to Z', () => {
    expect(canonicalizeTimestamp('2026-05-08T00:00:00.000-07:00')).toBe(
      '2026-05-08T07:00:00.000Z',
    );
  });

  it('preserves millisecond precision', () => {
    expect(canonicalizeTimestamp('2026-05-08T00:18:26.123-07:00')).toBe(
      '2026-05-08T07:18:26.123Z',
    );
  });

  it('treats naive (TZ-less) input as UTC', () => {
    expect(canonicalizeTimestamp('2026-05-08T07:00:00')).toBe('2026-05-08T07:00:00.000Z');
  });
});
