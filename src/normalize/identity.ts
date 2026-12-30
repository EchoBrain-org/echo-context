import { projectOfRow } from '../project-identity.js';
import type { CaptureEvent } from '../storage/interface.js';
import { isValidLogicalTurnId } from './logical-turn-id.js';
import type { ConversationRef, NormalizedContextEvent } from './types.js';

// What a reader takes two stored rows to share: a turn, a segment of a turn,
// a thread. Which project a row is in is owned by project-identity.ts.

/** A copy of another session's turn, stored because the provider replayed
 * that history into this file. Only an explicit mark counts. */
export function isInheritedCopy(
  metadata: Record<string, unknown> | undefined,
): boolean {
  return metadata?.['observation_kind'] === 'inherited';
}

/** One logical conversational turn, however many rows hold it. Undefined for
 * a row that carries no trustworthy turn id: that row is its own turn. */
export function turnKey(atom: NormalizedContextEvent): string | undefined {
  const conversation = atom.conversation;
  if (
    conversation === undefined ||
    !isValidLogicalTurnId(conversation.logical_turn_id) ||
    (conversation.observation_kind !== 'original' &&
      conversation.observation_kind !== 'inherited')
  ) {
    return undefined;
  }
  return `${conversation.provider}\u0000${conversation.logical_turn_id}`;
}

/** One stored piece of a turn. An original is told apart by where it ends in
 * its source file, so the same place read twice is one segment and the same
 * words further on are another. A copy sits somewhere else in another file,
 * and an older row has no place: those are told apart by what they say. */
export function segmentKey(atom: NormalizedContextEvent): string | undefined {
  const turn = turnKey(atom);
  if (turn === undefined) return undefined;
  return `${turn}\u0000${
    atom.provenance.source_position_hash ?? atom.provenance.raw_payload_hash
  }`;
}

/** The thread a row belongs to, within its provider: its root thread, else
 * its own thread, else its session. A root thread and a session with the
 * same id are the same thread. */
export function threadOwner(conversation: ConversationRef): string | undefined {
  return [conversation.root_thread_id, conversation.thread_id, conversation.session_id].find(
    (candidate): candidate is string => candidate !== undefined && candidate.length > 0,
  );
}

const PROJECT_FIELDS = ['project_key', 'canonical_root', 'repo_root'] as const;
const THREAD_FIELDS = ['thread_id', 'root_thread_id', 'parent_thread_id'] as const;

function sessionOf(event: CaptureEvent): string | undefined {
  const session = event.metadata?.['session_id'];
  return typeof session === 'string' ? `${event.source}\u0000${session}` : undefined;
}

function hasAny(metadata: Record<string, unknown>, fields: readonly string[]): boolean {
  return fields.some((field) => Object.prototype.hasOwnProperty.call(metadata, field));
}

/** Rows of one session that store no project, or no thread, read as their
 * session's stamped rows do when those rows agree. Earlier releases stored
 * such rows beside stamped ones. A row that stores any identity field of its
 * own, usable or not, keeps it. Nothing stored changes. */
export function withSessionStamps(events: readonly CaptureEvent[]): CaptureEvent[] {
  const projects = new Map<string, Map<string, Record<string, unknown>>>();
  const threads = new Map<string, Map<string, Record<string, unknown>>>();
  const note = (
    sessions: Map<string, Map<string, Record<string, unknown>>>,
    session: string,
    value: string,
    metadata: Record<string, unknown>,
  ): void => {
    const seen = sessions.get(session) ?? new Map<string, Record<string, unknown>>();
    if (!seen.has(value)) seen.set(value, metadata);
    sessions.set(session, seen);
  };
  for (const event of events) {
    const session = sessionOf(event);
    if (session === undefined || event.metadata === undefined) continue;
    const project = projectOfRow(event.metadata);
    if (project !== undefined) note(projects, session, project.key, event.metadata);
    const root = event.metadata['root_thread_id'];
    const thread = event.metadata['thread_id'];
    if (typeof root === 'string' && typeof thread === 'string') {
      note(threads, session, `${root}\u0000${thread}`, event.metadata);
    }
  }
  const agreed = (
    sessions: Map<string, Map<string, Record<string, unknown>>>,
    session: string,
    fields: readonly string[],
  ): Record<string, unknown> => {
    const seen = sessions.get(session);
    if (seen?.size !== 1) return {};
    const [stamped] = seen.values();
    return Object.fromEntries(
      fields.filter((field) => stamped![field] !== undefined).map((field) => [field, stamped![field]]),
    );
  };
  return events.map((event) => {
    const session = sessionOf(event);
    if (session === undefined || event.metadata === undefined) return event;
    const taken = {
      ...(hasAny(event.metadata, PROJECT_FIELDS) ? {} : agreed(projects, session, PROJECT_FIELDS)),
      ...(hasAny(event.metadata, THREAD_FIELDS) ? {} : agreed(threads, session, THREAD_FIELDS)),
    };
    return Object.keys(taken).length === 0
      ? event
      : { ...event, metadata: { ...event.metadata, ...taken } };
  });
}
