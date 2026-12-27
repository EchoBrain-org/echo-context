import type { NormalizedContextEvent } from './types.js';
import { compareTimestampInstants } from '../util/timestamp.js';
import { isValidLogicalTurnId } from './logical-turn-id.js';

export interface LogicalTurnProjection {
  atoms: NormalizedContextEvent[];
  raw_observation_count: number;
  logical_turn_count: number;
  collapsed_observation_count: number;
  inherited_only_count: number;
}

/** The identity under which observations collapse, or undefined when the
 * observation carries no trustworthy identity and stays a physical row. */
export function logicalTurnKey(atom: NormalizedContextEvent): string | undefined {
  const conversation = atom.conversation;
  if (
    conversation === undefined ||
    !isValidLogicalTurnId(conversation.logical_turn_id) ||
    (conversation.observation_kind !== 'original' &&
      conversation.observation_kind !== 'inherited')
  ) {
    return undefined;
  }
  // One turn is stored as several segments. Originals are told apart by
  // where they sit in their source, so only a re-read of the same bytes
  // collapses. Copies in different fork files sit in different places, and
  // rows older than positions have none: those collapse by content.
  return `${conversation.provider}\u0000${conversation.logical_turn_id}\u0000${
    atom.provenance.source_position_hash ?? atom.provenance.raw_payload_hash
  }`;
}

function observationPriority(atom: NormalizedContextEvent): number {
  switch (atom.conversation?.observation_kind) {
    case 'original':
      return 0;
    case 'unknown':
      return 1;
    case 'inherited':
      return 2;
    default:
      return 1;
  }
}

function observedAt(atom: NormalizedContextEvent): string {
  return atom.time.observed_at ?? atom.time.occurred_at;
}

function chooseRepresentative(
  observations: readonly NormalizedContextEvent[],
): NormalizedContextEvent {
  return [...observations].sort((left, right) => {
    const priority = observationPriority(left) - observationPriority(right);
    if (priority !== 0) return priority;
    const leftObserved = observedAt(left);
    const rightObserved = observedAt(right);
    const observedOrder = compareTimestampInstants(leftObserved, rightObserved);
    if (observedOrder !== 0) return observedOrder;
    return left.id.localeCompare(right.id);
  })[0]!;
}

/** Collapse physical observations onto provider-stable logical turns.
 *
 * Raw event ids remain the only ids exposed: the representative is always one
 * stored observation, so callers can hydrate it through get_atoms. The trace
 * layer filters by canonical occurrence time before this projection, so an
 * inherited-only group that reaches here is retained: its original may simply
 * be absent from this ledger.
 */
export function projectLogicalTurns(
  observations: readonly NormalizedContextEvent[],
): LogicalTurnProjection {
  const groups = new Map<string, NormalizedContextEvent[]>();
  const unkeyed: NormalizedContextEvent[] = [];
  for (const atom of observations) {
    const key = logicalTurnKey(atom);
    if (key === undefined) {
      unkeyed.push(atom);
      continue;
    }
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [atom]);
    else group.push(atom);
  }

  // A fork or a resumed session replays another file's turn in one piece,
  // while that file may have stored it as several segments. So a copy never
  // adds a turn when an original of that turn is present in another source,
  // whatever its content. An original in the copy's own file is the turn
  // carrying on there: it holds none of what the copy says.
  const turnOf = (atom: NormalizedContextEvent): string =>
    `${atom.conversation?.provider}\u0000${atom.conversation?.logical_turn_id}`;
  const originalSources = new Map<string, Set<string>>();
  for (const group of groups.values()) {
    for (const atom of group) {
      if (atom.conversation?.observation_kind !== 'original') continue;
      const sources = originalSources.get(turnOf(atom)) ?? new Set();
      originalSources.set(turnOf(atom), sources.add(atom.source.raw_pointer));
    }
  }
  const hasOriginalElsewhere = (copy: NormalizedContextEvent): boolean =>
    [...(originalSources.get(turnOf(copy)) ?? [])].some(
      (source) => source !== copy.source.raw_pointer,
    );

  // Suppressed copies are still observations: the first retained segment of
  // their turn carries their count.
  const isCopy = (group: NormalizedContextEvent[]): boolean =>
    group.every((atom) => atom.conversation?.observation_kind === 'inherited');
  const suppressedCopies = new Map<string, number>();
  for (const group of groups.values()) {
    const turn = turnOf(group[0]!);
    if (isCopy(group) && hasOriginalElsewhere(group[0]!)) {
      suppressedCopies.set(turn, (suppressedCopies.get(turn) ?? 0) + group.length);
    }
  }

  const projected: NormalizedContextEvent[] = [...unkeyed];
  let inheritedOnlyCount = 0;
  for (const group of groups.values()) {
    const turn = turnOf(group[0]!);
    if (isCopy(group)) {
      if (hasOriginalElsewhere(group[0]!)) continue;
      inheritedOnlyCount += group.length;
    }
    const copies = suppressedCopies.get(turn) ?? 0;
    suppressedCopies.delete(turn);
    const representative = chooseRepresentative(group);
    let latestObserved = observedAt(representative);
    for (const atom of group) {
      const candidate = observedAt(atom);
      if (compareTimestampInstants(candidate, latestObserved) > 0) {
        latestObserved = candidate;
      }
    }
    projected.push({
      ...representative,
      time: {
        ...representative.time,
        observed_at: latestObserved,
      },
      provenance: {
        ...representative.provenance,
        raw_observation_count: group.length + copies,
      },
    });
  }

  return {
    atoms: projected,
    raw_observation_count: observations.length,
    logical_turn_count: projected.length,
    collapsed_observation_count: observations.length - projected.length,
    inherited_only_count: inheritedOnlyCount,
  };
}
