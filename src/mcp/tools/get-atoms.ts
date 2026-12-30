// `get_atoms`: body fetch by atom id. Ids come from `find_clusters` or `search_memories`.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { STORAGE_GET_BY_IDS_MAX_IDS } from '../../storage/budgets.js';
import type { CaptureEvent, Storage } from '../../storage/interface.js';
import {
  decodeGetAtomsCursor,
  encodeGetAtomsCursor,
  GET_ATOMS_CURSOR_MAX_CHARS,
  GetAtomsCursorError,
  getAtomsProcessDigest,
  getAtomsRequestDigest,
} from '../internal/get-atoms-continuation.js';
import { strictInputSchema } from '../util/strict-input.js';
import { jsonByteLength, largestFitting } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { projectMatch } from '../wire-shape/match.js';

const SCHEMA_VERSION = 1;

// Maximum atom_ids per call: what one storage hydration accepts. The response byte budget
// may still defer some of them.
export const GET_ATOMS_MAX_IDS = STORAGE_GET_BY_IDS_MAX_IDS;

export const GET_ATOMS_DESCRIPTION =
  `Read stored rows whole by ID (1–${GET_ATOMS_MAX_IDS} per call), as returned by \`find_clusters\` or \`search_memories\`: content, and metadata with tool calls and thinking. \`fields\` keeps only \`content\` or \`metadata\`. \`prefer="newest_first"\` de-duplicates and sorts; the default keeps the order sent.\n\n` +
  'When a page fills, repeat the same arguments with `cursor` set to `next_cursor` until it is null. `atoms_missing_ids` are not stored. An atom larger than one result is clipped and its `truncations` says which field; to read it whole, send that ID alone with `offset: 0` and follow `next_offset`: each call returns the next piece of its JSON text.';

const preferSchema = z.enum(['as_requested', 'newest_first']);

export type GetAtomsPrefer = 'as_requested' | 'newest_first';

export interface GetAtomsParams {
  atom_ids: string[];
  fields?: string[];
  prefer?: GetAtomsPrefer;
  /** Request-bound continuation. The original atom_ids and projection options
   * must be repeated exactly. */
  cursor?: string;
  /** With one ID: read that atom's JSON text from this character on. */
  offset?: number;
}

export interface GetAtomsAtom {
  id: string;
  source: string;
  timestamp: string;
  content?: string;
  metadata?: Record<string, unknown>;
  /** Always present. `content` and `metadata` name a clipped field; `fields_omitted` means
   *  `fields` left one out. */
  truncations: string[];
  /** Set only when the atom could not fit a page by itself and was clipped. */
  content_bytes_elided?: number;
  metadata_bytes_elided?: number;
  /** An `offset` read: the JSON text of `{content, metadata}` from `offset` on, and
   *  where the next piece starts. Null when this piece reaches the end. */
  text?: string;
  next_offset?: number | null;
}

export interface GetAtomsResult {
  schema_version: 1;
  tool: 'get_atoms';
  atoms: GetAtomsAtom[];
  /** Requested ID entries absent from storage. Terminal, not cursor work;
   * reported on the first page only. */
  atoms_missing: number;
  atoms_missing_ids: string[];
  /** Existing ID entries deferred solely by the response byte budget. */
  atoms_deferred: number;
  /** Resume at the first deferred process-order entry. Null means there is no
   * recoverable continuation for this request page. */
  next_cursor: string | null;
  warnings: string[];
}

/** `room` clips the requested fields to the bytes a page has for this atom. */
function projectAtom(
  e: CaptureEvent,
  fields: Set<string> | undefined,
  room?: number,
): GetAtomsAtom {
  const wantContent = fields === undefined || fields.has('content');
  const wantMetadata = fields === undefined || fields.has('metadata');
  const { id, source, timestamp } = e;
  const projected = projectMatch(
    {
      id,
      source,
      timestamp,
      content: wantContent ? e.content : '',
      ...(wantMetadata && e.metadata !== undefined ? { metadata: e.metadata } : {}),
    },
    room,
  );

  const atom: GetAtomsAtom = { id, source, timestamp, truncations: projected.truncations };
  if (wantContent) atom.content = projected.content;
  if (projected.metadata !== undefined) atom.metadata = projected.metadata;
  if (projected.bytes_elided !== undefined) atom.content_bytes_elided = projected.bytes_elided;
  if (projected.metadata_bytes_elided !== undefined) {
    atom.metadata_bytes_elided = projected.metadata_bytes_elided;
  }
  if (!wantContent || (!wantMetadata && e.metadata !== undefined)) {
    atom.truncations.push('fields_omitted');
  }
  return atom;
}

/** Order in which atoms are processed, which is also the order of unreturned ids.
 *  `as_requested` is the input verbatim. `newest_first` dedupes, sorts existing rows by
 *  timestamp descending (stable), and appends missing ids last. */
function buildProcessOrder(
  atom_ids: readonly string[],
  fetchedById: Map<string, CaptureEvent>,
  prefer: GetAtomsPrefer,
): string[] {
  if (prefer === 'as_requested') {
    return [...atom_ids];
  }
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const id of atom_ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  const existing: string[] = [];
  const missing: string[] = [];
  for (const id of unique) {
    if (fetchedById.has(id)) existing.push(id);
    else missing.push(id);
  }
  // Unparsable timestamps sort last.
  const decorated = existing.map((id, idx) => {
    const ev = fetchedById.get(id)!;
    const t = Date.parse(ev.timestamp);
    return { id, idx, t: Number.isNaN(t) ? -Infinity : t };
  });
  decorated.sort((a, b) => {
    if (a.t !== b.t) return b.t - a.t;
    return a.idx - b.idx;
  });
  return [...decorated.map((d) => d.id), ...missing];
}

/** One atom's JSON text from `offset` on: as many characters as one result holds. */
function sliceAtom(
  event: CaptureEvent,
  fields: Set<string> | undefined,
  offset: number,
  fits: (atom: GetAtomsAtom) => boolean,
): GetAtomsAtom {
  const { id, source, timestamp } = event;
  const text = JSON.stringify({
    ...(fields === undefined || fields.has('content') ? { content: event.content } : {}),
    ...((fields === undefined || fields.has('metadata')) && event.metadata !== undefined
      ? { metadata: event.metadata }
      : {}),
  });
  if (offset > text.length) {
    throw new Error(`get_atoms: offset ${offset} is past the end of this atom's ${text.length} characters`);
  }
  const piece = (length: number): GetAtomsAtom => {
    // A piece never ends between the two halves of one character.
    const end = offset + length;
    const whole = end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1] ?? '') ? end - 1 : end;
    return {
      id,
      source,
      timestamp,
      truncations: [],
      text: text.slice(offset, whole),
      next_offset: whole < text.length ? whole : null,
    };
  };
  // A character is at least one byte, so no piece longer than a result can fit.
  return piece(
    largestFitting(Math.min(text.length - offset, RESULT_BYTE_CEILING), (n) => fits(piece(n))),
  );
}

export async function getAtoms(storage: Storage, params: GetAtomsParams): Promise<GetAtomsResult> {
  const { atom_ids, fields, prefer: preferIn, offset } = params;
  if (atom_ids === undefined) {
    throw new Error('get_atoms: atom_ids is required');
  }
  if (atom_ids.length === 0) {
    throw new Error('get_atoms: atom_ids must be non-empty');
  }
  if (atom_ids.length > GET_ATOMS_MAX_IDS) {
    throw new Error(`get_atoms: atom_ids exceeds max ${GET_ATOMS_MAX_IDS} per call`);
  }
  if (fields !== undefined) {
    for (const field of fields) {
      if (field !== 'content' && field !== 'metadata') {
        throw new Error('get_atoms: fields entries must be "content" or "metadata"');
      }
    }
  }
  if (offset !== undefined) {
    if (!Number.isSafeInteger(offset) || offset < 0) {
      throw new Error('get_atoms: offset must be a non-negative integer');
    }
    if (atom_ids.length !== 1 || params.cursor !== undefined) {
      throw new Error('get_atoms: offset reads one atom: send a single ID and no cursor');
    }
  }
  const prefer: GetAtomsPrefer = preferIn ?? 'as_requested';
  const fieldsSet = fields !== undefined && fields.length > 0 ? new Set(fields) : undefined;

  // Ordering, the cursor's digest and the missing ids need each requested row's id and
  // timestamp, never its body. Bodies are read one at a time, for this page only.
  const headersById = new Map<string, CaptureEvent>();
  for (const header of (await storage.getByIds(atom_ids, { headers_only: true })).events) {
    headersById.set(header.id, header);
  }

  const processOrder = buildProcessOrder(atom_ids, headersById, prefer);
  const requestDigest = getAtomsRequestDigest({
    atom_ids,
    fields,
    prefer,
  });
  const processDigest = getAtomsProcessDigest(processOrder, headersById);
  let startIndex = 0;
  const continuationCall = params.cursor !== undefined;
  if (params.cursor !== undefined) {
    const cursor = decodeGetAtomsCursor(params.cursor);
    if (cursor.request_digest !== requestDigest) {
      throw new GetAtomsCursorError(
        'MISMATCH',
        'atom_ids, fields, or prefer differ from the original request',
      );
    }
    if (cursor.process_digest !== processDigest) {
      throw new GetAtomsCursorError(
        'STALE',
        'requested IDs or their storage ordering changed',
      );
    }
    if (cursor.next_process_index >= processOrder.length) {
      throw new GetAtomsCursorError(
        'STALE',
        'continuation offset is beyond the current process order',
      );
    }
    startIndex = cursor.next_process_index;
  }

  // Missing ids are terminal, so they are reported on the first page only.
  const missingIds = continuationCall
    ? []
    : processOrder.filter((id) => !headersById.has(id));
  const cursorAt = (index: number): string =>
    encodeGetAtomsCursor({
      version: 1,
      request_digest: requestDigest,
      process_digest: processDigest,
      next_process_index: index,
    });
  const build = (atoms: GetAtomsAtom[], stop: number): GetAtomsResult => {
    const deferred = processOrder.slice(stop).filter((id) => headersById.has(id)).length;
    return {
      schema_version: SCHEMA_VERSION,
      tool: 'get_atoms',
      atoms,
      atoms_missing: missingIds.length,
      atoms_missing_ids: missingIds,
      atoms_deferred: deferred,
      next_cursor: stop < processOrder.length ? cursorAt(stop) : null,
      warnings: [
        ...(deferred > 0
          ? [
              `[GET_ATOMS_RESPONSE_CAP] returned a process-order prefix; ${deferred} existing ID entries are deferred behind next_cursor`,
            ]
          : []),
        ...(missingIds.length > 0
          ? [`[GET_ATOMS_MISSING_IDS] ${missingIds.length} requested ID entries were not found`]
          : []),
      ],
    };
  };
  const readBody = async (id: string): Promise<CaptureEvent | undefined> =>
    (await storage.getByIds([id])).events[0];

  if (offset !== undefined) {
    const event = headersById.has(atom_ids[0]!) ? await readBody(atom_ids[0]!) : undefined;
    if (event === undefined) return build([], processOrder.length);
    return build(
      [
        sliceAtom(
          event,
          fieldsSet,
          offset,
          (atom) => jsonByteLength(build([atom], processOrder.length)) <= RESULT_BYTE_CEILING,
        ),
      ],
      processOrder.length,
    );
  }

  // What the atoms may use: the result less its largest envelope, which is the one that
  // defers every existing entry.
  let room = RESULT_BYTE_CEILING - jsonByteLength(build([], startIndex));
  const atoms: GetAtomsAtom[] = [];
  let stop = processOrder.length;
  for (let i = startIndex; i < processOrder.length; i++) {
    const event = headersById.has(processOrder[i]!) ? await readBody(processOrder[i]!) : undefined;
    if (event === undefined) continue;
    let atom = projectAtom(event, fieldsSet);
    // One byte more for the comma between two atoms.
    let bytes = jsonByteLength(atom) + 1;
    if (bytes > room) {
      if (atoms.length > 0) {
        stop = i;
        break;
      }
      // The first atom of a page cannot be deferred, so it is clipped to the room the page has.
      const bare = projectAtom(event, fieldsSet, 0);
      const clippedBytes =
        jsonByteLength(bare.content ?? '') +
        (bare.metadata === undefined ? 0 : jsonByteLength(bare.metadata));
      atom = projectAtom(event, fieldsSet, room - (jsonByteLength(bare) + 1) + clippedBytes);
      bytes = jsonByteLength(atom) + 1;
    }
    atoms.push(atom);
    room -= bytes;
  }
  return build(atoms, stop);
}

const getAtomsAtomSchema = z.object({
  id: z.string(),
  source: z.string(),
  timestamp: z.string(),
  content: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  truncations: z.array(z.string()),
  content_bytes_elided: z.number().int().nonnegative().optional(),
  metadata_bytes_elided: z.number().int().nonnegative().optional(),
  text: z.string().optional(),
  next_offset: z.number().int().nonnegative().nullable().optional(),
});

const getAtomsOutputSchema = {
  schema_version: z.literal(1),
  tool: z.literal('get_atoms'),
  atoms: z.array(getAtomsAtomSchema),
  atoms_missing: z.number().int().nonnegative(),
  atoms_missing_ids: z.array(z.string()),
  atoms_deferred: z.number().int().nonnegative(),
  next_cursor: z.string().nullable(),
  warnings: z.array(z.string()),
};

export function registerGetAtoms(server: McpServer, storage: Storage): void {
  server.registerTool(
    'get_atoms',
    {
      description: GET_ATOMS_DESCRIPTION,
      inputSchema: strictInputSchema('get_atoms', {
        atom_ids: z.array(z.string().min(1).max(128)).min(1).max(GET_ATOMS_MAX_IDS),
        fields: z.array(z.enum(['content', 'metadata'])).max(2).optional(),
        prefer: preferSchema.optional(),
        cursor: z
          .string()
          .min(1)
          .max(GET_ATOMS_CURSOR_MAX_CHARS)
          .optional()
          .describe('A returned `next_cursor`, with the original atom_ids, fields and prefer.'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('With one ID: read that atom\u2019s JSON text from this character on.'),
      }),
      outputSchema: getAtomsOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      const params = input as GetAtomsParams;
      let result: GetAtomsResult;
      try {
        result = await getAtoms(storage, params);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: (err as Error).message }],
        };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );
}
