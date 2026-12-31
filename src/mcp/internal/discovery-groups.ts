import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { threadOwner, turnKey } from '../../normalize/identity.js';
import type { NormalizedContextEvent } from '../../normalize/types.js';
import { projectKeyForCanonicalRoot } from '../../project-identity.js';
import { compareTimestampInstants } from '../../util/timestamp.js';
import { normaliseRepoPath } from '../util/repo-path.js';

export type DiscoveryGroupBy = 'project' | 'thread';
export type DiscoveryIdentityQuality = 'canonical' | 'fallback';

export const FIND_CLUSTERS_REPRESENTATIVE_DEFAULT = 3;
export const FIND_CLUSTERS_CURSOR_MAX_CHARS = 16_384;

export interface DiscoveryGroup {
  group_id: string;
  identity_quality: DiscoveryIdentityQuality;
  project_key: string | null;
  canonical_root: string | null;
  /** Canonical value to pass back as `repo_path`; null when no truthful route
   * can be derived from the retained logical atoms. */
  repo_path: string | null;
  provider?: string;
  root_thread_id?: string;
  /** Logical turns. A turn stored as several segments counts once. */
  unique_turn_count: number;
  /** Hydratable atoms: one per stored segment of those turns. */
  segment_count: number;
  /** Stored rows, including re-reads and inherited copies. */
  raw_observation_count: number;
  representative_atom_ids: string[];
  source_breakdown: Record<string, number>;
  time_range: { from: string; to: string };
  /** Project groups: the thread groups its rows form. */
  thread_count?: number;
  /** Thread groups: the newest turn a person is known to have started, when
   * the assistant's last text in it ends with a question mark. Nothing in the
   * group answers it; an answer outside the window or project is not seen. */
  unanswered_question_atom_id?: string;
  /** Starts immediately after representative_atom_ids. Concatenating the
   * representatives with every member page yields complete membership once. */
  membership_cursor: string | null;
}

export interface DiscoveryGroupModel {
  wire: Omit<DiscoveryGroup, 'membership_cursor'>;
  member_order: string[];
  snapshot_digest: string;
}

/** The query a cursor continues: the resolved window and scope. */
export interface DiscoveryQuery {
  since: string;
  until: string;
  repo_path: string | null;
  group_by: DiscoveryGroupBy;
  representative_limit: number;
}

export interface DiscoveryCursor {
  kind: 'groups' | 'members';
  group_by: DiscoveryGroupBy;
  since: string;
  until: string;
  repo_path: string | null;
  offset: number;
  representative_limit: number;
  snapshot_digest: string;
  group_id?: string;
}

interface CompactDiscoveryCursorBody {
  v: 2;
  k: 'g' | 'm';
  b: 'p' | 't';
  s: string;
  u: string;
  r: string | null;
  o: number;
  l: number;
  d: string;
  g?: string;
}

interface CompactDiscoveryCursor extends CompactDiscoveryCursorBody {
  c: string;
}

interface GroupIdentity {
  key: string;
  quality: DiscoveryIdentityQuality;
  projectKey: string | null;
  provider?: string;
  rootThreadId?: string;
}

interface MutableGroup {
  identity: GroupIdentity;
  atoms: NormalizedContextEvent[];
  threadKeys: Set<string>;
}

export class DiscoveryCursorError extends Error {
  constructor(code: 'INVALID' | 'STALE', detail: string) {
    const recovery = code === 'STALE'
      ? 'restart the original discovery query without a cursor'
      : 'pass back the returned cursor verbatim';
    super(`[FIND_CLUSTERS_CURSOR_${code}] ${detail}. ${recovery}`);
    this.name = 'DiscoveryCursorError';
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function groupId(groupBy: DiscoveryGroupBy, identityKey: string): string {
  return `grp_${groupBy}_${digest(identityKey).slice(0, 16)}`;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

function rawObservationCount(atom: NormalizedContextEvent): number {
  const count = atom.provenance.raw_observation_count;
  return Number.isInteger(count) && (count ?? 0) > 0 ? count! : 1;
}

function compareNewest(
  left: NormalizedContextEvent,
  right: NormalizedContextEvent,
): number {
  const byTime = compareTimestampInstants(
    right.time.occurred_at,
    left.time.occurred_at,
  );
  if (byTime !== 0) return byTime;
  const byStored = compareTimestampInstants(
    right.time.stored_at ?? right.time.occurred_at,
    left.time.stored_at ?? left.time.occurred_at,
  );
  return byStored === 0 ? left.id.localeCompare(right.id) : byStored;
}

function representatives(
  atoms: readonly NormalizedContextEvent[],
  limit: number,
): NormalizedContextEvent[] {
  const newest = [...atoms].sort(compareNewest);
  const newestPerSource = new Map<string, NormalizedContextEvent>();
  for (const atom of newest) {
    if (!newestPerSource.has(atom.source.app)) {
      newestPerSource.set(atom.source.app, atom);
    }
  }

  const selected: NormalizedContextEvent[] = [];
  const selectedIds = new Set<string>();
  for (const atom of [...newestPerSource.values()].sort(compareNewest)) {
    if (selected.length >= limit) break;
    selected.push(atom);
    selectedIds.add(atom.id);
  }
  for (const atom of newest) {
    if (selected.length >= limit) break;
    if (selectedIds.has(atom.id)) continue;
    selected.push(atom);
    selectedIds.add(atom.id);
  }
  return selected;
}

function canonicalRouteFor(atoms: readonly NormalizedContextEvent[]): string | null {
  const roots = atoms
    .map((atom) => atom.project?.canonical_root)
    .filter((root): root is string => root !== undefined && root.length > 0);
  if (roots.length === 0 || roots.some((root) => !isAbsolute(root))) return null;
  const normalizedRoots = new Set(roots.map(normaliseRepoPath));
  if (normalizedRoots.size !== 1) return null;
  const normalizedRoot = [...normalizedRoots][0]!;
  const routeKey = projectKeyForCanonicalRoot(normalizedRoot);
  return atoms.every((atom) => atom.project?.key === routeKey)
    ? normalizedRoot
    : null;
}

/** The project a row is in. Rows that store no project are listed together. */
function projectIdentity(atom: NormalizedContextEvent): GroupIdentity {
  const projectKey = nonEmpty(atom.project?.key);
  return projectKey !== undefined
    ? {
        key: `project\u0000${projectKey}`,
        quality: atom.project?.fallback === true ? 'fallback' : 'canonical',
        projectKey,
      }
    : { key: 'no-project', quality: 'fallback', projectKey: null };
}

/** The thread a row is in, within its project and provider. A row that names
 * a thread but no project is in that thread's group of such rows. A row that
 * names no thread (a commit, a meeting note) is listed with the other such
 * rows of its app in its project. */
function threadIdentity(atom: NormalizedContextEvent): GroupIdentity {
  const projectKey = nonEmpty(atom.project?.key);
  const conversation = atom.conversation;
  const provider = nonEmpty(conversation?.provider);
  const owner = conversation === undefined ? undefined : threadOwner(conversation);
  if (conversation === undefined || provider === undefined || owner === undefined) {
    return {
      key: `unthreaded\u0000${projectKey ?? ''}\u0000${atom.source.app}`,
      quality: 'fallback',
      projectKey: projectKey ?? null,
    };
  }
  const rootThreadId = nonEmpty(conversation.root_thread_id);
  return {
    key: `thread\u0000${projectKey ?? ''}\u0000${provider}\u0000root\u0000${owner}`,
    quality:
      rootThreadId === undefined || projectKey === undefined || atom.project?.fallback === true
        ? 'fallback'
        : 'canonical',
    projectKey: projectKey ?? null,
    provider,
    ...(rootThreadId !== undefined ? { rootThreadId } : {}),
  };
}

function compareOldest(left: NormalizedContextEvent, right: NormalizedContextEvent): number {
  return compareNewest(right, left);
}

/** A fact about the rows, not a judgement of them: the last turn in this
 * thread, sub-agents aside, if a person is known to have started it and the
 * last text the assistant wrote in it ends with a question mark. A later turn
 * by that person would be the last one instead. */
function unansweredQuestion(oldestFirst: readonly NormalizedContextEvent[]): string | undefined {
  const newestFirst = [...oldestFirst].reverse();
  const last = newestFirst.find((atom) => {
    const initiator = atom.conversation?.initiator;
    return initiator !== 'agent' && initiator !== 'system';
  });
  if (last?.conversation?.initiator !== 'human') return undefined;
  const turn = turnKey(last);
  const said = newestFirst.find(
    (atom) =>
      (turn === undefined ? atom === last : turnKey(atom) === turn) &&
      (atom.assistant_text ?? '').trim().length > 0,
  );
  return said?.assistant_text?.trimEnd().endsWith('?') === true ? said.id : undefined;
}

/** Every atom is in exactly one group: the one its own stored identity names.
 * Groups are ordered by their newest row, never by what the rows say. */
export function buildDiscoveryGroups(
  atoms: readonly NormalizedContextEvent[],
  groupBy: DiscoveryGroupBy,
  representativeLimit: number,
): DiscoveryGroupModel[] {
  const mutable = new Map<string, MutableGroup>();
  for (const atom of atoms) {
    const thread = threadIdentity(atom);
    const identity = groupBy === 'project' ? projectIdentity(atom) : thread;
    let group = mutable.get(identity.key);
    if (group === undefined) {
      group = { identity, atoms: [], threadKeys: new Set<string>() };
      mutable.set(identity.key, group);
    }
    // One canonically identified member makes the group's identity canonical.
    if (identity.quality === 'canonical') group.identity = identity;
    group.atoms.push(atom);
    group.threadKeys.add(thread.key);
  }

  const models: DiscoveryGroupModel[] = [];
  for (const group of mutable.values()) {
    const oldestFirst = [...group.atoms].sort(compareOldest);
    const representativeIds = representatives(oldestFirst, representativeLimit).map(
      (atom) => atom.id,
    );
    const representativeSet = new Set(representativeIds);
    const memberOrder = [
      ...representativeIds,
      ...oldestFirst
        .filter((atom) => !representativeSet.has(atom.id))
        .reverse()
        .map((atom) => atom.id),
    ];

    const sourceBreakdown: Record<string, number> = {};
    let rawCount = 0;
    for (const atom of oldestFirst) {
      sourceBreakdown[atom.source.app] = (sourceBreakdown[atom.source.app] ?? 0) + 1;
      rawCount += rawObservationCount(atom);
    }
    // A route is emitted only when every atom that carries a root agrees on it.
    const canonicalRoot = canonicalRouteFor(oldestFirst);
    const wire: Omit<DiscoveryGroup, 'membership_cursor'> = {
      group_id: groupId(groupBy, group.identity.key),
      identity_quality: group.identity.quality,
      project_key: group.identity.projectKey,
      canonical_root: canonicalRoot,
      repo_path: canonicalRoot,
      unique_turn_count: new Set(oldestFirst.map((atom) => turnKey(atom) ?? atom.id)).size,
      segment_count: oldestFirst.length,
      raw_observation_count: rawCount,
      representative_atom_ids: representativeIds,
      source_breakdown: Object.fromEntries(
        Object.entries(sourceBreakdown).sort(([left], [right]) => left.localeCompare(right)),
      ),
      time_range: {
        from: oldestFirst[0]!.time.occurred_at,
        to: oldestFirst[oldestFirst.length - 1]!.time.occurred_at,
      },
    };
    if (group.identity.provider !== undefined) wire.provider = group.identity.provider;
    if (group.identity.rootThreadId !== undefined) {
      wire.root_thread_id = group.identity.rootThreadId;
    }
    if (groupBy === 'project') {
      wire.thread_count = group.threadKeys.size;
    } else if (group.identity.provider !== undefined) {
      const unanswered = unansweredQuestion(oldestFirst);
      if (unanswered !== undefined) wire.unanswered_question_atom_id = unanswered;
    }

    models.push({
      wire,
      member_order: memberOrder,
      snapshot_digest: digest({
        group_id: wire.group_id,
        member_order: memberOrder,
        raw_observation_count: rawCount,
      }),
    });
  }

  models.sort((left, right) => {
    const byTime = compareTimestampInstants(right.wire.time_range.to, left.wire.time_range.to);
    return byTime === 0 ? left.wire.group_id.localeCompare(right.wire.group_id) : byTime;
  });
  return models;
}

export function discoveryGroupSetDigest(
  groups: readonly DiscoveryGroupModel[],
): string {
  return digest(groups.map((group) => [group.wire.group_id, group.snapshot_digest]));
}

function compactCursor(cursor: DiscoveryCursor): CompactDiscoveryCursorBody {
  return {
    v: 2,
    k: cursor.kind === 'groups' ? 'g' : 'm',
    b: cursor.group_by === 'project' ? 'p' : 't',
    s: cursor.since,
    u: cursor.until,
    r: cursor.repo_path,
    o: cursor.offset,
    l: cursor.representative_limit,
    d: cursor.snapshot_digest,
    ...(cursor.group_id !== undefined ? { g: cursor.group_id } : {}),
  };
}

export function encodeDiscoveryCursor(cursor: DiscoveryCursor): string {
  const body = compactCursor(cursor);
  const compact: CompactDiscoveryCursor = { ...body, c: digest(body) };
  const encoded = Buffer.from(JSON.stringify(compact), 'utf8').toString('base64url');
  if (encoded.length > FIND_CLUSTERS_CURSOR_MAX_CHARS) {
    throw new DiscoveryCursorError('INVALID', 'cursor exceeds its bounded wire size');
  }
  return encoded;
}

function cursorInteger(value: unknown, field: string, min: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < min) {
    throw new DiscoveryCursorError('INVALID', `invalid ${field}`);
  }
  return value as number;
}

export function decodeDiscoveryCursor(raw: string): DiscoveryCursor {
  if (
    raw.length === 0 ||
    raw.length > FIND_CLUSTERS_CURSOR_MAX_CHARS ||
    !/^[A-Za-z0-9_-]+$/.test(raw)
  ) {
    throw new DiscoveryCursorError('INVALID', 'cursor is not bounded base64url');
  }

  let parsed: unknown;
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    if (Buffer.from(decoded, 'utf8').toString('base64url') !== raw) {
      throw new Error('non-canonical base64url');
    }
    parsed = JSON.parse(decoded) as unknown;
  } catch {
    throw new DiscoveryCursorError('INVALID', 'cursor does not decode to canonical JSON');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new DiscoveryCursorError('INVALID', 'cursor JSON is not an object');
  }

  const obj = parsed as Partial<CompactDiscoveryCursor>;
  if (obj.v !== 2) {
    throw new DiscoveryCursorError('STALE', 'cursor is from another version');
  }
  if (obj.k !== 'g' && obj.k !== 'm') {
    throw new DiscoveryCursorError('INVALID', 'unsupported cursor kind');
  }
  const allowedKeys = new Set([
    'v',
    'k',
    'b',
    's',
    'u',
    'r',
    'o',
    'l',
    'd',
    'c',
    ...(obj.k === 'm' ? ['g'] : []),
  ]);
  if (Object.keys(obj).some((key) => !allowedKeys.has(key))) {
    throw new DiscoveryCursorError('INVALID', 'cursor contains unexpected fields');
  }
  if (typeof obj.c !== 'string' || !/^[0-9a-f]{64}$/.test(obj.c)) {
    throw new DiscoveryCursorError('INVALID', 'cursor integrity tag is invalid');
  }
  const { c: integrityTag, ...integrityBody } = obj;
  if (integrityTag !== digest(integrityBody)) {
    throw new DiscoveryCursorError('INVALID', 'cursor integrity check failed');
  }
  if (obj.b !== 'p' && obj.b !== 't') {
    throw new DiscoveryCursorError('INVALID', 'invalid grouping mode');
  }
  if (
    typeof obj.s !== 'string' ||
    typeof obj.u !== 'string' ||
    !Number.isFinite(Date.parse(obj.s)) ||
    !Number.isFinite(Date.parse(obj.u)) ||
    Date.parse(obj.s) >= Date.parse(obj.u)
  ) {
    throw new DiscoveryCursorError('INVALID', 'invalid frozen time window');
  }
  if (obj.r !== null && (typeof obj.r !== 'string' || obj.r.length > 4096)) {
    throw new DiscoveryCursorError('INVALID', 'invalid repo_path');
  }
  if (typeof obj.d !== 'string' || !/^[0-9a-f]{64}$/.test(obj.d)) {
    throw new DiscoveryCursorError('INVALID', 'invalid result-set digest');
  }
  if (obj.k === 'm' && (typeof obj.g !== 'string' || obj.g.length === 0)) {
    throw new DiscoveryCursorError('INVALID', 'member cursor is missing group_id');
  }
  if (obj.k === 'g' && obj.g !== undefined) {
    throw new DiscoveryCursorError('INVALID', 'group cursor has an unexpected group_id');
  }

  const offset = cursorInteger(obj.o, 'offset', obj.k === 'g' ? 1 : 0);
  const representativeLimit = cursorInteger(obj.l, 'representative_limit', 1);
  if (obj.k === 'm' && offset < representativeLimit) {
    throw new DiscoveryCursorError(
      'INVALID',
      'member cursor offset precedes the representative prefix',
    );
  }

  return {
    kind: obj.k === 'g' ? 'groups' : 'members',
    group_by: obj.b === 'p' ? 'project' : 'thread',
    since: obj.s,
    until: obj.u,
    repo_path: obj.r,
    offset,
    representative_limit: representativeLimit,
    snapshot_digest: obj.d,
    ...(obj.g !== undefined ? { group_id: obj.g } : {}),
  };
}

export function cursorForGroupPage(
  query: DiscoveryQuery,
  offset: number,
  snapshotDigest: string,
): string {
  return encodeDiscoveryCursor({ kind: 'groups', ...query, offset, snapshot_digest: snapshotDigest });
}

export function cursorForMemberPage(
  query: DiscoveryQuery,
  group: DiscoveryGroupModel,
  offset: number,
): string {
  return encodeDiscoveryCursor({
    kind: 'members',
    ...query,
    offset,
    snapshot_digest: group.snapshot_digest,
    group_id: group.wire.group_id,
  });
}
