// V1.6 (item 030) — `get_atoms`: targeted body fetch by atom_id.
//
// Counterpart to `find_clusters` (which returns cluster shape + atom_ids
// without bodies). The pair replaces the compound `get_recent_work_context`
// tool: discovery is one cheap call, body fetch is a second targeted call,
// and the consumer's judgment between them is the actual win.
//
// `atom_ids[]` is the load-bearing input — IDs come from
// `find_clusters.clusters[].atom_ids[]` or `search_memories.matches[].id`.
// Atom IDs are persisted (echo.db row IDs); cluster IDs are
// deterministic-ephemeral hashes (system-architecture.md:140) and would
// be the wrong primitive to base targeted-fetch on.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { StorageBudgetExceededError } from '../../storage/budgets.js';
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
import { RESULT_BYTE_CEILING, WIRE_SHAPE_CAPS } from '../wire-shape/caps.js';
import { compactAtom, type CompactAtom, type ViewMode } from '../wire-shape/compact.js';
import { projectMatchWithin, type ProjectedMatch } from '../wire-shape/match.js';

const SCHEMA_VERSION = 1;

// Hard cap on atom_ids per call. Mirrors search_memories' MAX_LIMIT (50)
// and is the documented contract (spec §2). The cap is the SOFT bound;
// the response budget is the HARD bound — even at 50, a request with
// large projected metadata will deterministic-prefix-drop.
export const GET_ATOMS_MAX_IDS = 50;

export const GET_ATOMS_DESCRIPTION =
  'Fetch bodies for known atom IDs from `find_clusters` or `search_memories`. Send 1–50 IDs per call; chunk larger cluster lists. The default `prefer="as_requested"` preserves input order and duplicates. Use `prefer="newest_first"` for resume flows; it de-duplicates, sorts newest first, and puts missing IDs last.\n\n' +
  '`fields` accepts only `content` and `metadata`; identity fields and `truncations` are always returned. `view="rich"` is the default; `compact` removes low-value metadata. Turns are returned whole, and a single requested ID gets the whole result for its content; a turn still marked `truncations: ["content"]` then is larger than one result, so read its `source`. When a page fills, the tool keeps a deterministic atom prefix and returns `next_cursor`. Repeat the exact same atom_ids, fields, view, and prefer with that cursor until it becomes null. `atoms_missing_ids` do not exist; `atoms_deferred` existing atoms wait behind `next_cursor`. Inspect coded warnings and per-atom `truncations`.';

const preferSchema = z.enum(['as_requested', 'newest_first']);
const viewSchema = z.enum(['compact', 'rich']);

export type GetAtomsPrefer = 'as_requested' | 'newest_first';

export interface GetAtomsParams {
  atom_ids: string[];
  fields?: string[];
  prefer?: GetAtomsPrefer;
  view?: ViewMode;
  /** Request-bound continuation. The original atom_ids and projection options
   * must be repeated exactly. */
  cursor?: string;
}

/** Atom shape on the wire. Mirrors ProjectedMatch but keeps the spec's
 *  spec §2 field set explicitly. `truncations` is always present. */
export interface GetAtomsAtom {
  id: string;
  source: string;
  timestamp: string;
  /** Present unless caller's `fields[]` excluded. */
  content?: string;
  /** Present unless caller's `fields[]` excluded. */
  metadata?: Record<string, unknown>;
  /** Carries `source`, `content`, `fields_omitted`, and any per-key
   *  `metadata.<key>` or `metadata.<key>:projected` entries even when
   *  `metadata` itself is omitted from output. ALWAYS present. */
  truncations: string[];
  /** Set only when one turn could not fit a page by itself and was clipped. */
  content_bytes_elided?: number;
  /** Optional metadata-bytes elided count (sum across cap + projector). */
  metadata_bytes_elided?: number;
  /** Count of metadata keys omitted by the whole-metadata budget. */
  metadata_keys_omitted?: number;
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

const ALWAYS_KEEP_FIELDS = new Set(['id', 'source', 'timestamp', 'truncations']);

function validateView(view: unknown): ViewMode {
  if (view === undefined) return 'rich';
  if (view === 'compact' || view === 'rich') return view;
  throw new Error('get_atoms: view must be one of "compact" or "rich"');
}

/** Project a CaptureEvent through the shared `projectMatch` (so caps +
 *  projector reshapes match search/tail), then optionally narrow to the
 *  caller's `fields[]`. Returns the atom shape AND its serialized byte
 *  cost so the caller can make budget decisions without re-stringifying. */
function projectAtom(
  e: CaptureEvent,
  fields: Set<string> | undefined,
  view: ViewMode,
  contentBudget: number = WIRE_SHAPE_CAPS.match_content,
): { atom: GetAtomsAtom; bytes: number } {
  const projected: ProjectedMatch = projectMatchWithin(e, contentBudget);

  const truncations: string[] = [...projected.truncations];

  // V1.5.6's bytes_elided is on `content`; rename here to disambiguate
  // from `metadata_bytes_elided` per spec §2's response shape.
  const atom: GetAtomsAtom = {
    id: projected.id,
    source: projected.source,
    timestamp: projected.timestamp,
    truncations,
  };
  if (projected.bytes_elided !== undefined) {
    atom.content_bytes_elided = projected.bytes_elided;
  }
  if (projected.metadata_bytes_elided !== undefined) {
    atom.metadata_bytes_elided = projected.metadata_bytes_elided;
  }
  if (projected.metadata_keys_omitted !== undefined) {
    atom.metadata_keys_omitted = projected.metadata_keys_omitted;
  }

  // Populate content / metadata, then narrow by fields[] if present.
  const fullContent = projected.content;
  const fullMetadata = projected.metadata;

  let fieldsOmitted = false;
  if (fields !== undefined) {
    if (fields.has('content') || ALWAYS_KEEP_FIELDS.has('content')) {
      atom.content = fullContent;
    } else {
      fieldsOmitted = true;
    }
    if (fields.has('metadata')) {
      if (fullMetadata !== undefined) atom.metadata = fullMetadata;
    } else if (fullMetadata !== undefined) {
      fieldsOmitted = true;
    }
  } else {
    atom.content = fullContent;
    if (fullMetadata !== undefined) atom.metadata = fullMetadata;
  }

  if (fieldsOmitted) atom.truncations.push('fields_omitted');

  const shaped: GetAtomsAtom =
    view === 'compact' ? applyCompactFields(compactAtom(atom), fields) : atom;
  const bytes = jsonByteLength(shaped);
  return { atom: shaped, bytes };
}

function applyCompactFields(atom: CompactAtom, fields: Set<string> | undefined): GetAtomsAtom {
  if (fields === undefined) return atom;
  const out: CompactAtom = {
    id: atom.id,
    source: atom.source,
    timestamp: atom.timestamp,
    truncations: [...atom.truncations],
  };
  let fieldsOmitted = false;
  if (fields.has('content')) {
    if (atom.content !== undefined) out.content = atom.content;
  } else if (atom.content !== undefined) {
    fieldsOmitted = true;
  }
  if (fields.has('metadata')) {
    if (atom.metadata !== undefined) out.metadata = atom.metadata;
  } else if (atom.metadata !== undefined) {
    fieldsOmitted = true;
  }
  if (fieldsOmitted) out.truncations.push('fields_omitted');
  return out;
}

/** Build the iteration order for the prefix-drop loop, given the caller's
 *  `prefer` choice. The list returned here is the order atoms are processed
 *  AND the order of unreturned IDs when the budget runs out. Item 032 (`prefer="newest_first"`):
 *    - duplicate IDs in input are de-duplicated to first occurrence BEFORE
 *      sorting (NEW behavior — opt-in; preserves the existing duplicates-
 *      returned-as-repeated-entries contract under `as_requested`),
 *    - existing rows are sorted by `CaptureEvent.timestamp` DESCENDING
 *      (newest first; ties resolve to original input order via stable sort),
 *    - missing IDs (not in storage) are appended at the END preserving
 *      their relative request order so the prefix-drop loop drops them
 *      before any existing atom.
 *  Under `as_requested` (default), the iteration order is the input verbatim
 *  — duplicates pass through, missing IDs sit at their original position. */
function buildProcessOrder(
  atom_ids: readonly string[],
  fetchedById: Map<string, CaptureEvent>,
  prefer: GetAtomsPrefer,
): string[] {
  if (prefer === 'as_requested') {
    return [...atom_ids];
  }
  // newest_first: dedupe → split existing vs missing → stable-sort existing
  // by timestamp desc → append missing.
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
  // Stable timestamp-desc sort: decorate with original position, sort,
  // then strip. Date.parse on ISO strings; non-parsable timestamps sort
  // to the end (treated as -Infinity for "newest first" ordering).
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

/** SQLite rejects an exact-fetch batch whose combined stored payload exceeds
 * its fixed query budget even when every individual atom is admissible.
 * Split only that expected aggregate-budget failure; concatenating the two
 * halves preserves the storage contract's requested order and duplicates. */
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
  // Schema-side validation runs at registerTool boundary; defense-in-depth
  // here for in-process callers (tests, future programmatic callers).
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
  const view = validateView(params.view);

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
    view,
  });
  const processDigest = getAtomsProcessDigest(processOrder, fetchedById);
  let startIndex = 0;
  const continuationCall = params.cursor !== undefined;
  if (params.cursor !== undefined) {
    const cursor = decodeGetAtomsCursor(params.cursor);
    if (cursor.request_digest !== requestDigest) {
      throw new GetAtomsCursorError(
        'MISMATCH',
        'atom_ids, fields, prefer, or view differ from the original request',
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
  // Page 1 reports every missing entry in the request exactly once, including
  // missing values positioned after the first byte-budget boundary. Cursors
  // resume only recoverable existing entries; otherwise the same terminal
  // absence would be counted again on every page.
  const missingIds = continuationCall
    ? []
    : processOrder.filter((id) => !fetchedById.has(id));
  // Process-order IDs not returned if the page stops before index `stop`:
  // missing entries ahead of it (first page only) and everything from it on.
  const unreturnedFrom = (stop: number): string[] => [
    ...missingIds.slice(0, missingIds.length - missingAfter(stop)),
    ...processOrder.slice(stop).filter((id) => !continuationCall || fetchedById.has(id)),
  ];
  const missingAfter = (stop: number): number =>
    continuationCall ? 0 : processOrder.slice(stop).filter((id) => !fetchedById.has(id)).length;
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

  // Keep a deterministic PROCESS-ORDER prefix of existing atoms. Each
  // candidate is sized against the worst case if the page stopped right
  // after it: every ID not yet returned is echoed (the service-v1 shape) and
  // 512 bytes are reserved for the cursor and warnings. Both the MCP result
  // and the service projection therefore stay under the ceiling.
  let capIndex: number | undefined;
  for (let i = startIndex; i < processOrder.length; i++) {
    const ev = fetchedById.get(processOrder[i]!);
    if (ev === undefined) continue;
    atoms.push(projectAtom(ev, fieldsSet, view).atom);
    // A single requested turn has the page to itself: give its content the
    // room the other atoms would have used, so it is clipped only when it
    // cannot fit one result at all.
    if (atom_ids.length === 1 && atoms[0]!.truncations.includes('content')) {
      const spare = RESULT_BYTE_CEILING - 512 - jsonByteLength(build(null, 0));
      atoms[0] = projectAtom(ev, fieldsSet, view, WIRE_SHAPE_CAPS.match_content + spare).atom;
    }
    const worstCase = unreturnedFrom(i + 1);
    if (
      jsonByteLength({ ...build(null, worstCase.length), unreturned_ids: worstCase }) >
      RESULT_BYTE_CEILING - 512
    ) {
      atoms.pop();
      capIndex = i;
      break;
    }
  }

  const unreturnedIds = capIndex === undefined ? missingIds : unreturnedFrom(capIndex);
  const deferredCount = unreturnedIds.filter((id) => fetchedById.has(id)).length;
  // No cursor when even the first atom did not fit: it would loop forever.
  const firstAtomOversize = capIndex !== undefined && atoms.length === 0;
  const nextCursor =
    capIndex !== undefined && !firstAtomOversize
      ? encodeGetAtomsCursor({
          version: 1,
          request_digest: requestDigest,
          process_digest: processDigest,
          next_process_index: capIndex,
        })
      : null;

  if (firstAtomOversize) {
    warnings.push(
      '[GET_ATOMS_RESPONSE_CAP] even the first projected atom exceeded the response budget; no looping cursor was emitted. Retry with fields=["content"] or fields=["metadata"]',
    );
  } else if (capIndex !== undefined) {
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
  metadata_keys_omitted: z.number().int().nonnegative().optional(),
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
        view: viewSchema
          .optional()
          .describe('rich (default) or compact to retain only high-signal metadata.'),
        cursor: z
          .string()
          .min(1)
          .max(GET_ATOMS_CURSOR_MAX_CHARS)
          .optional()
          .describe(
            'Opaque byte-budget continuation. Repeat the exact original atom_ids, fields, prefer, and view.',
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
