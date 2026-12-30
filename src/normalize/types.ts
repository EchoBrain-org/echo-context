import type { RowProject } from '../project-identity.js';
import type { CaptureEvent, EventId } from '../storage/interface.js';

/** What discovery reads of one stored row: when it happened, and the app,
 * project, thread and turn it belongs to. The row itself is read with
 * `get_atoms`. */
export interface NormalizedContextEvent {
  id: EventId;
  time: TimeRef;
  source: SourceRef;
  /** The assistant's text, on a row that holds a turn. */
  assistant_text?: string;
  conversation?: ConversationRef;
  project?: RowProject;
  provenance: ProvenanceRef;
}

export interface TimeRef {
  occurred_at: string;
  observed_at?: string;
  /** The row's stored timestamp, on a row that holds a turn. Capture makes it
   * strictly increase within a file, so it orders rows that share a time. */
  stored_at?: string;
}

export interface SourceRef {
  app: string;
  raw_pointer: string;
}

export interface ConversationRef {
  provider: string;
  session_id: string;
  logical_turn_id?: string;
  thread_id?: string;
  root_thread_id?: string;
  initiator?: 'human' | 'agent' | 'system' | 'unknown';
  observation_kind?: 'original' | 'inherited' | 'unknown';
}

export interface ProvenanceRef {
  raw_payload_hash: string;
  /** Present on a stored original whose place in its source file is known. */
  source_position_hash?: string;
  raw_observation_count?: number;
}

export type Adapter = (event: CaptureEvent) => NormalizedContextEvent | null;

export interface AdapterRegistration {
  /** The app whose rows this adapter reads; see `sourceAppOf`. */
  app: string;
  adapter: Adapter;
}
