import { describe, expect, it } from 'vitest';
import { normalizeEvent } from '../../../src/context-adapters/normalization.js';
import { cursorFixture, cursorFixtureNoContext } from '../fixtures/cursor.js';

describe('cursor adapter', () => {
  it('reads a composer turn as a turn of its own root thread', () => {
    expect(normalizeEvent(cursorFixture)).toEqual({
      id: cursorFixture.id,
      time: { occurred_at: cursorFixture.timestamp },
      source: { app: 'cursor', raw_pointer: cursorFixture.source },
      assistant_text: 'Done — added the null check and a regression test.',
      provenance: { raw_payload_hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      conversation: {
        provider: 'cursor',
        session_id: '3ce99c8c-aaaa-bbbb-cccc-ddddeeeeffff',
        thread_id: '3ce99c8c-aaaa-bbbb-cccc-ddddeeeeffff',
        root_thread_id: '3ce99c8c-aaaa-bbbb-cccc-ddddeeeeffff',
      },
    });
  });

  it('takes the composer id when the row stored no session id, and a project only when it stored one', () => {
    const bare = normalizeEvent(cursorFixtureNoContext);
    expect(bare?.conversation?.session_id).toBe('4ce99c8c-aaaa-bbbb-cccc-ddddeeeeffff');
    expect(bare).not.toHaveProperty('project');
    const inRepo = normalizeEvent({
      ...cursorFixtureNoContext,
      metadata: { ...cursorFixtureNoContext.metadata, repo_root: '/Users/dev/Desktop/demo-repo' },
    });
    expect(inRepo?.project).toEqual({
      key: 'local:workspace:/Users/dev/Desktop/demo-repo',
      observed_root: '/Users/dev/Desktop/demo-repo',
      fallback: true,
    });
  });

  it('reads no turn from a row that is not one, and refuses a turn with no composer', () => {
    expect(normalizeEvent({ ...cursorFixture, content: '{"event_type":"change"}' })).toBeNull();
    expect(() => normalizeEvent({ ...cursorFixture, metadata: {} })).toThrow(
      'cursor: missing metadata.composer_id',
    );
  });
});
