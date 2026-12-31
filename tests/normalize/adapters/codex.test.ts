import { describe, expect, it } from 'vitest';
import { normalizeEvent } from '../../../src/context-adapters/normalization.js';
import { codexFixture } from '../fixtures/codex.js';

describe('codex adapter', () => {
  const out = normalizeEvent(codexFixture);
  if (out === null) throw new Error('expected adapter to match');

  it('reads the app, the session and the assistant text, blank lines included', () => {
    expect(out.source).toEqual({ app: 'codex', raw_pointer: codexFixture.source });
    expect(out.conversation).toEqual({
      provider: 'codex',
      session_id: '019dff39-1891-74a1-aaaa-bbbbccccdddd',
    });
    expect(out.assistant_text).toBe(
      'Here is the refactor — I switched the reader to a streaming implementation.\n\nLet me know if you want me to add tests.',
    );
  });

  it('takes the directory a turn ran in as its workspace when the row names no repository', () => {
    const { repo_root: _repoRoot, ...metadata } = codexFixture.metadata!;
    void _repoRoot;
    expect(normalizeEvent({ ...codexFixture, metadata })?.project).toEqual({
      key: 'local:workspace:/Users/dev/Desktop/demo-repo',
      observed_root: '/Users/dev/Desktop/demo-repo',
      fallback: true,
    });
  });

  it('normalizes fork lineage, initiator, clocks, and canonical project identity', () => {
    const event = {
      ...codexFixture,
      id: 'evt_codex_lineage',
      metadata: {
        ...codexFixture.metadata,
        logical_turn_id: 'turn-a1',
        parent_logical_turn_id: 'turn-u1',
        thread_id: 'child-thread',
        root_thread_id: 'root-thread',
        parent_thread_id: 'parent-thread',
        thread_kind: 'subagent',
        agent_path: 'reviewer/child',
        agent_depth: 2,
        initiator: 'agent',
        observation_kind: 'original',
        occurred_at: '2026-05-07T05:40:00.000Z',
        observed_at: '2026-05-07T05:42:03.649Z',
        canonical_root: '/Users/dev/Desktop/demo-repo',
        project_key: 'local:workspace:/Users/dev/Desktop/demo-repo',
      },
    };
    const normalized = normalizeEvent(event);
    if (normalized === null) throw new Error('expected adapter to match');

    expect(normalized.time).toEqual({
      occurred_at: '2026-05-07T05:40:00.000Z',
      observed_at: '2026-05-07T05:42:03.649Z',
      stored_at: event.timestamp,
    });
    expect(normalized.conversation).toMatchObject({
      logical_turn_id: 'turn-a1',
      thread_id: 'child-thread',
      root_thread_id: 'root-thread',
      initiator: 'agent',
      observation_kind: 'original',
    });
    expect(normalized.project).toEqual({
      key: 'local:workspace:/Users/dev/Desktop/demo-repo',
      canonical_root: '/Users/dev/Desktop/demo-repo',
      observed_root: '/Users/dev/Desktop/demo-repo',
    });
  });

  it('ignores malformed lineage values instead of inventing a thread', () => {
    const event = {
      ...codexFixture,
      id: 'evt_codex_malformed_lineage',
      metadata: {
        ...codexFixture.metadata,
        thread_kind: 'forked-ish',
        initiator: 'robot',
        observation_kind: 'copied-ish',
        agent_depth: -1.5,
      },
    };
    const normalized = normalizeEvent(event);
    if (normalized === null) throw new Error('expected adapter to match');

    expect(normalized.conversation).not.toHaveProperty('root_thread_id');
    expect(normalized.conversation).not.toHaveProperty('initiator');
    expect(normalized.conversation).not.toHaveProperty('observation_kind');
  });

  it('drops malformed logical ids instead of admitting them into projection keys', () => {
    const event = {
      ...codexFixture,
      id: 'evt_codex_malformed_logical_ids',
      metadata: {
        ...codexFixture.metadata,
        logical_turn_id: '   ',
        parent_logical_turn_id: 'bad parent',
        observation_kind: 'original',
      },
    };
    const normalized = normalizeEvent(event);
    if (normalized === null) throw new Error('expected adapter to match');

    expect(normalized.conversation).not.toHaveProperty('logical_turn_id');
  });

  it('does not fall through malformed authoritative project fields', () => {
    const malformedProjectKey = normalizeEvent({
      ...codexFixture,
      id: 'evt_codex_malformed_project_key',
      metadata: {
        ...codexFixture.metadata,
        project_key: null,
        canonical_root: '/Users/dev/Desktop/demo-repo',
      },
    });
    const malformedCanonicalRoot = normalizeEvent({
      ...codexFixture,
      id: 'evt_codex_malformed_canonical_root',
      metadata: {
        ...codexFixture.metadata,
        canonical_root: '',
      },
    });
    if (malformedProjectKey === null || malformedCanonicalRoot === null) {
      throw new Error('expected adapter to match');
    }

    expect(malformedProjectKey.project).toBeUndefined();
    expect(malformedCanonicalRoot.project).toBeUndefined();
  });

  it('takes the directory of a row that stored nothing stronger as its workspace, and says so', () => {
    const normalized = normalizeEvent({
      ...codexFixture,
      id: 'evt_codex_legacy_project',
      metadata: { ...codexFixture.metadata },
    });
    if (normalized === null) throw new Error('expected adapter to match');

    expect(normalized.project).toEqual({
      key: 'local:workspace:/Users/dev/Desktop/demo-repo',
      observed_root: '/Users/dev/Desktop/demo-repo',
      fallback: true,
    });
  });
});
