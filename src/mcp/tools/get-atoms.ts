// `get_atoms`: body fetch by atom id. Ids come from `find_clusters` or `search_memories`.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  STORAGE_GET_BY_IDS_MAX_IDS,
  StorageBudgetExceededError,
} from '../../storage/budgets.js';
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
import { jsonByteLength } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { projectMatch } from '../wire-shape/match.js';

const SCHEMA_VERSION = 1;

// Maximum atom_ids per call: what one storage hydration accepts. The response byte budget
// may still defer some of them.
export const GET_ATOMS_MAX_IDS = STORAGE_GET_BY_IDS_MAX_IDS;

export const GET_ATOMS_DESCRIPTION =
  `Fetch bodies for known atom IDs from \`find_clusters\` or \`search_memories\`. Send 1–${GET_ATOMS_MAX_IDS} IDs per call; chunk larger lists. The default \`prefer="as_requested"\` preserves input order and duplicates. Use \`prefer="newest_first"\` for resume flows; it de-duplicates, sorts newest first, and puts missing IDs last.\n\n` +
  '`fields` accepts only `content` and `metadata`; identity fields and `truncations` are always returned. Content and metadata are returned as stored. When a page fills, the tool keeps a deterministic atom prefix and returns `next_cursor`. Repeat the exact same atom_ids, fields, and prefer with that cursor until it becomes null. Only an atom that is larger than one result by itself is clipped, and its `truncations` then names `content` and/or `metadata`; request that ID alone with `fields: ["content"]` or `fields: ["metadata"]` to give one field the whole result, or read its `source`. `atoms_missing_ids` do not exist; `atoms_deferred` existing atoms wait behind `next_cursor`.';

const preferSchema = z.enum(['as_requested', 'newest_first']);

export type GetAtomsPrefer = 'as_requested' | 'newest_first';

export interface GetAtomsParams {
  atom_ids: string[];
  fields?: string[];
  prefer?: GetAtomsPrefer;
  /** Request-bound continuation. The original atom_ids and projection options
   * must be repeated exactly. */
  cursor?: string;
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

/** `getAtoms` plus the process-order IDs it did not return (missing and
 *  deferred). Only the frozen service-v1 projection reads that list. */
export interface GetAtomsPage {
  result: GetAtomsResult;
  unreturned_ids: string[];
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

/** Splits a batch when SQLite rejects its combined payload size. Concatenating the halves
 * preserves requested order and duplicates. */
async function getByIdsByteAdaptive(
  storage: Storage,
  ids: readonly string[],
): Promise<CaptureEvent[]> {
  if (ids.length === 0) return [];
  try {
    return await storage.getByIds(ids);
  } catch (error) {
    if (
      !(error instanceof StorageBudgetExceededError) ||
      error.code !== 'request_too_large' ||
      error.operation !== 'getByIds' ||
      ids.length <= 1
    ) {
      throw error;
    }
    const middle = Math.floor(ids.length / 2);
    return [
      ...(await getByIdsByteAdaptive(storage, ids.slice(0, middle))),
      ...(await getByIdsByteAdaptive(storage, ids.slice(middle))),
    ];
  }
}

export async function getAtoms(storage: Storage, params: GetAtomsParams): Promise<GetAtomsResult> {
  return (await getAtomsPage(storage, params)).result;
}

export async function getAtomsPage(storage: Storage, params: GetAtomsParams): Promise<GetAtomsPage> {
  const { atom_ids, fields, prefer: preferIn } = params;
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
  const prefer: GetAtomsPrefer = preferIn ?? 'as_requested';

  const fieldsSet = fields !== undefined && fields.length > 0 ? new Set(fields) : undefined;

  const fetched = await getByIdsByteAdaptive(storage, atom_ids);
  const fetchedById = new Map<string, CaptureEvent>();
  for (const e of fetched) {
    fetchedById.set(e.id, e);
  }

  const processOrder = buildProcessOrder(atom_ids, fetchedById, prefer);
  const requestDigest = getAtomsRequestDigest({
    atom_ids,
    fields,
    prefer,
  });
  const processDigest = getAtomsProcessDigest(processOrder, fetchedById);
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

  const atoms: GetAtomsAtom[] = [];
  const warnings: string[] = [];
  // Missing ids are terminal, so they are reported on the first page only.
  const missingIds = continuationCall
    ? []
    : processOrder.filter((id) => !fetchedById.has(id));
  // Process-order IDs not returned if the page stops before index `stop`:
  // existing entries from it on, and (first page only) every missing entry.
  const unreturnedFrom = (stop: number): string[] =>
    processOrder.filter((id, i) => (fetchedById.has(id) ? i >= stop : !continuationCall));
  const build = (nextCursor: string | null, deferred: number): GetAtomsResult => ({
    schema_version: SCHEMA_VERSION,
    tool: 'get_atoms',
    atoms,
    atoms_missing: missingIds.length,
    atoms_missing_ids: missingIds,
    atoms_deferred: deferred,
    next_cursor: nextCursor,
    warnings,
  });

  // A page keeps a process-order prefix and is sized for its worst case: every unreturned
  // id echoed, plus 512 bytes for the cursor and warnings.
  const PAGE_BYTES = RESULT_BYTE_CEILING - 512;
  const pageBytes = (stop: number): number => {
    const worstCase = unreturnedFrom(stop);
    return jsonByteLength({ ...build(null, worstCase.length), unreturned_ids: worstCase });
  };
  let capIndex: number | undefined;
  for (let i = startIndex; i < processOrder.length; i++) {
    const ev = fetchedById.get(processOrder[i]!);
    if (ev === undefined) continue;
    atoms.push(projectAtom(ev, fieldsSet));
    if (pageBytes(i + 1) <= PAGE_BYTES) continue;
    if (atoms.length > 1) {
      atoms.pop();
      capIndex = i;
      break;
    }
    // The first atom of a page cannot be deferred, so it is clipped to the room the page has.
    atoms[0] = projectAtom(ev, fieldsSet, 0);
    const clippedBytes =
      jsonByteLength(atoms[0].content ?? '') +
      (atoms[0].metadata === undefined ? 0 : jsonByteLength(atoms[0].metadata));
    atoms[0] = projectAtom(ev, fieldsSet, PAGE_BYTES - pageBytes(i + 1) + clippedBytes);
  }

  const unreturnedIds = unreturnedFrom(capIndex ?? processOrder.length);
  const deferredCount = unreturnedIds.filter((id) => fetchedById.has(id)).length;
  // A page that stopped early always holds its first atom, so the cursor
  // always advances.
  const nextCursor =
    capIndex !== undefined
      ? encodeGetAtomsCursor({
          version: 1,
          request_digest: requestDigest,
          process_digest: processDigest,
          next_process_index: capIndex,
        })
      : null;

  if (capIndex !== undefined) {
    warnings.push(
      `[GET_ATOMS_RESPONSE_CAP] returned a process-order prefix; ${deferredCount} existing ID entries are deferred behind next_cursor`,
    );
  }
  if (missingIds.length > 0) {
    warnings.push(
      `[GET_ATOMS_MISSING_IDS] ${missingIds.length} requested ID entries were not found`,
    );
  }

  return { result: build(nextCursor, deferredCount), unreturned_ids: unreturnedIds };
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
        prefer: preferSchema
          .optional()
          .describe('as_requested (default) or newest_first for resume-style hydration.'),
        cursor: z
          .string()
          .min(1)
          .max(GET_ATOMS_CURSOR_MAX_CHARS)
          .optional()
          .describe(
            'Opaque byte-budget continuation. Repeat the exact original atom_ids, fields, and prefer.',
          ),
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
