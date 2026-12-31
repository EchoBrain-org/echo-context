import { describe, expect, it } from 'vitest';
import { normalizeEvent } from '../../../src/context-adapters/normalization.js';
import type { CaptureEvent } from '../../../src/storage/interface.js';

const note: CaptureEvent = {
  id: 'evt_granola_0001',
  source: 'api:granola',
  timestamp: '2026-06-21T10:00:00.000Z',
  content: '## Customer call\n\n- They need deployment clarity.',
  metadata: { note_id: 'note_123', granola_atom_type: 'summary', title: 'Customer call' },
};

describe('granola adapter', () => {
  it('reads a note as a row of no project and no thread, whatever metadata it stored', () => {
    const expected = {
      id: note.id,
      time: { occurred_at: note.timestamp },
      source: { app: 'granola', raw_pointer: 'api:granola' },
      provenance: { raw_payload_hash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    };
    expect(normalizeEvent(note)).toEqual(expected);
    expect(normalizeEvent({ ...note, metadata: {} })).toEqual(expected);
  });

  it('reads nothing from the app\'s rows that are not notes', () => {
    expect(normalizeEvent({ ...note, source: 'api:granola:signal' })).toBeNull();
    expect(normalizeEvent({ ...note, source: 'api:granola:signal-index' })).toBeNull();
  });
});
