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
 * its source file and what it says there: the same place read twice is one
 * segment, the same words further on are another, and a turn that changed in
 * place is a segment for each version. A copy sits somewhere else in another
 * file, and an older row has no place: those are told apart by their text. */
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
