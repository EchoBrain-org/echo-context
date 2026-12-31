import type { CaptureEvent } from '../../storage/interface.js';
import type { Adapter, NormalizedContextEvent } from '../types.js';
import { buildProvenance } from './_shared.js';

/** A meeting note stores no project and no thread. */
export const adaptGranola: Adapter = (event: CaptureEvent): NormalizedContextEvent | null => {
  // The app also stores rows that are not notes, under longer source names.
  if (event.source !== 'api:granola') return null;
  return {
    id: event.id,
    time: { occurred_at: event.timestamp },
    source: { app: 'granola', raw_pointer: event.source },
    provenance: buildProvenance(event),
  };
};
