import { projectOfRow } from '../../project-identity.js';
import type { CaptureEvent } from '../../storage/interface.js';
import type { Adapter, NormalizedContextEvent } from '../types.js';
import { buildConversation, buildProvenance, fail, getString, tryParseTurnPair } from './_shared.js';

export interface CodingSessionReader {
  /** The provider's app name, which is also its conversation provider. */
  app: string;
  /** The provider's name in an error about one of its rows. */
  label: string;
  /** The directory the turn ran in, where this provider's rows keep it. */
  observedRoot(metadata: Record<string, unknown> | undefined): string | undefined;
}

/** Reads one stored coding-session turn. A provider differs only in where its
 * rows keep the directory, which its reader knows. */
export function codingSessionAdapter(reader: CodingSessionReader): Adapter {
  return (event: CaptureEvent): NormalizedContextEvent | null => {
    // The app also stores rows that are not turns: raw file notifications and
    // fragments of oversized records.
    const pair = tryParseTurnPair(event.content);
    if (pair === null) return null;

    const meta = event.metadata;
    const session_id = getString(meta, 'session_id');
    if (session_id === undefined) {
      fail(event, `${reader.label}: missing metadata.session_id`);
    }
    const observedAt = getString(meta, 'observed_at');
    const out: NormalizedContextEvent = {
      id: event.id,
      time: {
        occurred_at: getString(meta, 'occurred_at') ?? event.timestamp,
        ...(observedAt !== undefined ? { observed_at: observedAt } : {}),
        stored_at: event.timestamp,
      },
      source: { app: reader.app, raw_pointer: event.source },
      assistant_text: pair.assistant,
      provenance: buildProvenance(event),
      conversation: buildConversation(session_id, reader.app, meta),
    };
    const project = projectOfRow(meta, reader.observedRoot(meta));
    if (project !== undefined) out.project = project;
    return out;
  };
}
