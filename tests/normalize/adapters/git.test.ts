import { describe, expect, it } from 'vitest';
import { normalizeEvent } from '../../../src/context-adapters/normalization.js';
import { gitFixture } from '../fixtures/git.js';

describe('git adapter', () => {
  it('reads a commit as a row of its repository, in no thread', () => {
    expect(normalizeEvent(gitFixture)).toEqual({
      id: gitFixture.id,
      time: { occurred_at: gitFixture.timestamp },
      source: { app: 'git', raw_pointer: gitFixture.source },
      provenance: { raw_payload_hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
      project: {
        key: 'local:workspace:/Users/dev/Desktop/demo-repo',
        observed_root: '/Users/dev/Desktop/demo-repo',
        fallback: true,
      },
    });
  });

  it('takes the repository from the source of a row that stored no metadata', () => {
    const { metadata: _metadata, ...bare } = gitFixture;
    void _metadata;
    expect(normalizeEvent(bare)?.project?.key).toBe('local:workspace:/Users/dev/Desktop/demo-repo');
  });

  it('keeps the project a commit stored over the directory in its source', () => {
    const stamped = normalizeEvent({
      ...gitFixture,
      metadata: {
        ...gitFixture.metadata,
        canonical_root: '/Users/dev/Desktop/demo',
        project_key: 'local:workspace:/Users/dev/Desktop/demo',
      },
    });
    expect(stamped?.project).toEqual({
      key: 'local:workspace:/Users/dev/Desktop/demo',
      canonical_root: '/Users/dev/Desktop/demo',
      observed_root: '/Users/dev/Desktop/demo-repo',
    });
  });
});
