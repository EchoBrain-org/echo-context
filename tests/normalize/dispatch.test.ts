import { describe, expect, it } from 'vitest';
import { normalizeEvent } from '../../src/context-adapters/normalization.js';
import {
  createNormalizer,
  NormalizationError,
  type AdapterRegistration,
} from '../../src/normalize/index.js';
import { legacySourceApp } from '../../src/source-app.js';
import type { CaptureEvent } from '../../src/storage/interface.js';
import { claudeCodeFixture } from './fixtures/claude-code.js';
import { codexFixture } from './fixtures/codex.js';
import { cursorFixture } from './fixtures/cursor.js';
import { gitFixture } from './fixtures/git.js';

/** The app whose adapter reads a row with this source and no stamp. */
const appOf = (source: string): string | undefined => legacySourceApp(source);

describe('normalize dispatch', () => {
  it('uses an immutable registration snapshot supplied by composition', () => {
    const called: string[] = [];
    const supplied: AdapterRegistration[] = [
      {
        app: 'fixture',
        adapter: () => {
          called.push('fixture');
          return null;
        },
      },
    ];
    const isolated = createNormalizer(supplied);
    supplied.push({
      app: 'other',
      adapter: () => {
        called.push('late-mutation');
        return null;
      },
    });

    const stamped = (source_app: string): CaptureEvent => ({
      ...claudeCodeFixture,
      metadata: { ...claudeCodeFixture.metadata, source_app },
    });
    isolated.normalizeEvent(stamped('fixture'));
    isolated.normalizeEvent(stamped('other'));

    expect(called).toEqual(['fixture']);
  });

  it('reads a row stored before the app was recorded by its source', () => {
    expect(appOf(claudeCodeFixture.source)).toBe('claude_code');
    expect(appOf(codexFixture.source)).toBe('codex');
    expect(appOf(cursorFixture.source)).toBe('cursor');
    expect(appOf(gitFixture.source)).toBe('git');
    expect(appOf('api:granola')).toBe('granola');
  });

  it('reads a row by the app capture recorded, wherever its file is', () => {
    const relocated: CaptureEvent = {
      ...codexFixture,
      source: 'fs:/data/codex-logs/2026/05/06/rollout.jsonl',
    };
    expect(normalizeEvent(relocated)).toBeNull();
    expect(
      normalizeEvent({ ...relocated, metadata: { ...relocated.metadata, source_app: 'codex' } })
        ?.source.app,
    ).toBe('codex');
    // The recorded app wins over a path that looks like another app's.
    expect(
      normalizeEvent({
        ...claudeCodeFixture,
        source: codexFixture.source,
        metadata: { ...claudeCodeFixture.metadata, source_app: 'claude_code' },
      })?.source.app,
    ).toBe('claude_code');
  });

  it('matches and normalizes live Windows coding-session sources', () => {
    const claude = {
      ...claudeCodeFixture,
      source: 'fs:C:\\Users\\runner\\.claude\\projects\\portable-project\\session.jsonl',
    };
    const codex = {
      ...codexFixture,
      source: 'fs:C:\\Users\\runner\\.codex\\sessions\\2026\\08\\03\\rollout.jsonl',
    };

    expect(appOf(claude.source)).toBe('claude_code');
    expect(appOf(codex.source)).toBe('codex');
    expect(normalizeEvent(claude)?.source.app).toBe('claude_code');
    expect(normalizeEvent(codex)?.source.app).toBe('codex');
  });

  it('returns null when no adapter matches a historical raw fs notification', () => {
    const evt: CaptureEvent = {
      id: 'evt_unknown',
      source: 'fs:/tmp/foo.txt',
      timestamp: '2026-05-07T00:00:00.000Z',
      content: '{"event_type":"add","path":"/tmp/foo.txt"}',
      metadata: { surface: 'fs' },
    };
    expect(appOf(evt.source)).toBeUndefined();
    expect(normalizeEvent(evt)).toBeNull();
  });

  it('gives a path that names two apps to the first of Claude Code, Codex, Cursor', () => {
    expect(appOf('fs:/Users/dev/.codex/sessions/.claude/projects/x/session.jsonl')).toBe(
      'claude_code',
    );
    expect(
      appOf('fs:/Users/dev/Library/Application Support/Cursor/.codex/sessions/rollout.jsonl'),
    ).toBe('codex');
  });

  it('returns null on a source-matched historical stat event without the adapter envelope', () => {
    // Migrated databases can retain raw stat notifications for the same
    // `~/.claude/projects/.../*.jsonl` path as normalized turn-pair capture.
    // Only turn pairs carry the USER:/ASSISTANT: content envelope.
    const fsWatcherChange: CaptureEvent = {
      ...claudeCodeFixture,
      content: JSON.stringify({
        event_type: 'change',
        path: '/Users/zhenye/.claude/projects/example/abc-123.jsonl',
        mtime: '2026-05-07T00:00:00.000Z',
        size: 12345,
      }),
    };
    expect(normalizeEvent(fsWatcherChange)).toBeNull();

    const plainText: CaptureEvent = {
      ...claudeCodeFixture,
      content: 'this does not contain the USER/ASSISTANT envelope',
    };
    expect(normalizeEvent(plainText)).toBeNull();
  });

  it('throws NormalizationError when a matched adapter is missing required metadata', () => {
    const noSession: CaptureEvent = {
      ...claudeCodeFixture,
      metadata: { ...claudeCodeFixture.metadata, session_id: undefined },
    };
    expect(() => normalizeEvent(noSession)).toThrow(NormalizationError);
  });
});
