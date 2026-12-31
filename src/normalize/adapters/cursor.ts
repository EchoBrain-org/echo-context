import { projectOfRow } from '../../project-identity.js';
import type { CaptureEvent } from '../../storage/interface.js';
import type { Adapter, NormalizedContextEvent } from '../types.js';
import { buildConversation, buildProvenance, fail, getString, tryParseTurnPair } from './_shared.js';

/** A Cursor turn belongs to its composer, which is its own root thread. */
export const adaptCursor: Adapter = (event: CaptureEvent): NormalizedContextEvent | null => {
  const pair = tryParseTurnPair(event.content);
  if (pair === null) return null;

  const meta = event.metadata;
  const composer_id = getString(meta, 'composer_id') ?? getString(meta, 'session_id');
  if (composer_id === undefined) {
    fail(event, 'cursor: missing metadata.composer_id');
  }
  const out: NormalizedContextEvent = {
    id: event.id,
    time: { occurred_at: event.timestamp },
    source: { app: 'cursor', raw_pointer: event.source },
    assistant_text: pair.assistant,
    provenance: buildProvenance(event),
    conversation: buildConversation(composer_id, 'cursor', {
      ...meta,
      thread_id: getString(meta, 'thread_id') ?? composer_id,
      root_thread_id: getString(meta, 'root_thread_id') ?? composer_id,
    }),
  };
  const project = projectOfRow(meta);
  if (project !== undefined) out.project = project;
  return out;
};
