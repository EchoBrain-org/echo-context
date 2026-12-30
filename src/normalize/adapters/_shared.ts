import { createHash } from 'node:crypto';
import type { CaptureEvent } from '../../storage/interface.js';
import { NormalizationError } from '../errors.js';
import { isValidLogicalTurnId } from '../logical-turn-id.js';
import type { ConversationRef, ProvenanceRef } from '../types.js';

const TURN_PAIR_RE = /^USER: ([\s\S]*?)\n\nASSISTANT: ([\s\S]*)$/;

export function tryParseTurnPair(content: string): { user: string; assistant: string } | null {
  const m = TURN_PAIR_RE.exec(content);
  if (m === null) return null;
  return { user: m[1] as string, assistant: m[2] as string };
}

export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

/** What a stored row says: its text, tool calls and thinking. A row cut short
 * to fit storage carries the digest of the whole turn instead, so two rows
 * cut short from one turn say the same. */
function saidDigest(event: CaptureEvent): string {
  const meta = event.metadata;
  const whole = meta?.['unshortened_digest'];
  if (typeof whole === 'string') return whole;
  return sha256Hex(
    JSON.stringify([event.content, meta?.['tool_calls'] ?? null, meta?.['thinking'] ?? null]),
  );
}

/** A stored original is identified by where it ends in its source file and
 * what it says there, not by which read of the file stored it: capture stores
 * a second row at one place only when the turn there has changed. The
 * position stays out of the atom; only its hash is carried. */
export function buildProvenance(event: CaptureEvent): ProvenanceRef {
  const meta = event.metadata;
  const position =
    meta?.['observation_kind'] === 'original' && typeof meta['byte_offset'] === 'number'
      ? [event.source, meta['byte_offset'], meta['parts_after'] ?? 0, saidDigest(event)].join(
          '\u0000',
        )
      : undefined;
  return {
    raw_payload_hash: sha256Hex(event.content),
    ...(position !== undefined ? { source_position_hash: sha256Hex(position) } : {}),
  };
}

export function fail(event: CaptureEvent, message: string): never {
  throw new NormalizationError(message, event);
}

export function getString(
  meta: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  if (meta === undefined) return undefined;
  const v = meta[key];
  return typeof v === 'string' ? v : undefined;
}

/** The thread a turn stored. A row marked as a root thread that names no root
 * is its own root. */
export function buildConversation(
  session_id: string,
  provider: string,
  metadata: Record<string, unknown> | undefined,
): ConversationRef {
  const conv: ConversationRef = { provider, session_id };
  const threadId = getString(metadata, 'thread_id');
  if (threadId !== undefined) conv.thread_id = threadId;
  const rootThreadId = getString(metadata, 'root_thread_id');
  if (rootThreadId !== undefined) conv.root_thread_id = rootThreadId;
  else if (getString(metadata, 'thread_kind') === 'root') {
    conv.root_thread_id = threadId ?? session_id;
  }
  const logicalTurnId = getString(metadata, 'logical_turn_id');
  if (isValidLogicalTurnId(logicalTurnId)) conv.logical_turn_id = logicalTurnId;
  const initiator = getString(metadata, 'initiator');
  if (
    initiator === 'human' ||
    initiator === 'agent' ||
    initiator === 'system' ||
    initiator === 'unknown'
  ) {
    conv.initiator = initiator;
  }
  const observationKind = getString(metadata, 'observation_kind');
  if (
    observationKind === 'original' ||
    observationKind === 'inherited' ||
    observationKind === 'unknown'
  ) {
    conv.observation_kind = observationKind;
  }
  return conv;
}
