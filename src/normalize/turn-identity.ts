import { isValidLogicalTurnId } from './logical-turn-id.js';
import type { NormalizedContextEvent } from './types.js';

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
