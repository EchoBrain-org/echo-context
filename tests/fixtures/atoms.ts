import type { RowProject } from '../../src/project-identity.js';
import type { ConversationRef, NormalizedContextEvent } from '../../src/normalize/types.js';

export interface AtomSpec {
  id: string;
  app: string;
  occurred_at: string;
  observed_at?: string;
  conversation?: ConversationRef;
  project?: RowProject;
}

export function makeAtom(spec: AtomSpec): NormalizedContextEvent {
  const out: NormalizedContextEvent = {
    id: spec.id,
    time: {
      occurred_at: spec.occurred_at,
      ...(spec.observed_at !== undefined ? { observed_at: spec.observed_at } : {}),
    },
    source: { app: spec.app, raw_pointer: `fs:fixture/${spec.id}` },
    provenance: { raw_payload_hash: 'fixture' },
  };
  if (spec.conversation !== undefined) out.conversation = spec.conversation;
  if (spec.project !== undefined) out.project = spec.project;
  return out;
}
