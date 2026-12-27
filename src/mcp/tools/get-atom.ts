// `get_atom`: one atom with verbatim content, for the rare turn that
// `get_atoms` / `search_memories` had to clip because it could not fit a
// page by itself. Source and metadata stay projected through `projectMatch`
// (raw `tool_calls` metadata can be far larger than any result), and
// `"content"` is dropped from the carried-over truncations because content
// is verbatim here.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Storage } from '../../storage/interface.js';
import { strictInputSchema } from '../util/strict-input.js';
import { jsonByteLength } from '../wire-shape/bytes.js';
import { RESULT_BYTE_CEILING } from '../wire-shape/caps.js';
import { projectMatch } from '../wire-shape/match.js';

const SCHEMA_VERSION = 1;

export const GET_ATOM_DESCRIPTION =
  'Fetch one known atom with verbatim content. Use this only when `search_memories` or `get_atoms` reports `truncations: ["content"]`; routine hydration belongs in `get_atoms`. Source descriptors and metadata remain bounded/projected, and embeddings are omitted. If the atom cannot fit one result, `error_code="atom_too_large_for_wire"` returns a bounded source pointer. `atom_not_found` means the ID is stale or invalid.';

export interface GetAtomParams {
  id: string;
}

/** Atom shape on the wire — content verbatim, source and metadata projected,
 *  embedding excluded. `truncations` reflects source/metadata shaping that
 *  fired on this atom (any `"content"` carry-over from `projectMatch` is
 *  filtered, since content is unclipped here). */
export interface GetAtomAtom {
  id: string;
  source: string;
  timestamp: string;
  content: string;
  metadata?: Record<string, unknown>;
  truncations: string[];
}

export interface GetAtomSuccessResult {
  schema_version: 1;
  tool: 'get_atom';
  atom: GetAtomAtom;
  atom_size_bytes: number;
  warnings: string[];
}

export interface GetAtomErrorResult {
  schema_version: 1;
  tool: 'get_atom';
  atom: null;
  atom_size_bytes: number;
  error_code: 'atom_too_large_for_wire' | 'atom_not_found';
  source: string | null;
  warnings: string[];
}

export type GetAtomResult = GetAtomSuccessResult | GetAtomErrorResult;

const NOT_FOUND_WARNING = (id: string): string =>
  `No atom with id=${id} exists in storage. ` +
  'Verify the id was obtained from a current find_clusters / search_memories / get_atoms response — ' +
  'atom IDs are storage row IDs and cannot be guessed.';

const TOO_LARGE_WARNING =
  `Atom JSON exceeds ${RESULT_BYTE_CEILING}-byte MCP envelope ceiling ` +
  'even with metadata projection; cannot transmit over MCP. ' +
  'Read source path directly to recover full content.';
const SOURCE_CAP_WARNING =
  '[GET_ATOM_SOURCE_CAP] source pointer was clipped by serialized JSON cost; use the atom ID or local storage for exact recovery';

export async function getAtom(storage: Storage, params: GetAtomParams): Promise<GetAtomResult> {
  const { id } = params;
  if (id === undefined || id === null || typeof id !== 'string' || id.length === 0) {
    throw new Error('get_atom: id is required and must be a non-empty string');
  }

  const fetched = await storage.getByIds([id]);
  if (fetched.length === 0) {
    // atom_not_found: short-circuit before projection / size check. The
    // ID is wrong or stale; do NOT project a synthetic shape.
    const err: GetAtomErrorResult = {
      schema_version: SCHEMA_VERSION,
      tool: 'get_atom',
      atom: null,
      atom_size_bytes: 0,
      error_code: 'atom_not_found',
      source: null,
      warnings: [NOT_FOUND_WARNING(id)],
    };
    return err;
  }

  const ev = fetched[0]!;

  // Project for metadata + embedding-strip. Then override content with
  // verbatim and filter "content" out of truncations because the
  // verbatim-content override invalidates that carry-over (R2 Finding 1).
  const projected = projectMatch(ev);
  const truncations = projected.truncations.filter((t) => t !== 'content');

  const atom: GetAtomAtom = {
    id: projected.id,
    source: projected.source,
    timestamp: projected.timestamp,
    content: ev.content,
    truncations,
  };
  if (projected.metadata !== undefined) {
    atom.metadata = projected.metadata;
  }

  const atomBytes = jsonByteLength(atom);

  const envelope: GetAtomSuccessResult = {
    schema_version: SCHEMA_VERSION,
    tool: 'get_atom',
    atom,
    atom_size_bytes: atomBytes,
    warnings: [],
  };
  const envBytes = jsonByteLength(envelope);

  if (envBytes > RESULT_BYTE_CEILING) {
    // Content (alone) is too large to fit even with projected metadata.
    // Surface the source path so the consumer knows where to read the
    // JSONL/SQLite fallback. atom_size_bytes carries the would-be size
    // for diagnostic purposes.
    const err: GetAtomErrorResult = {
      schema_version: SCHEMA_VERSION,
      tool: 'get_atom',
      atom: null,
      atom_size_bytes: atomBytes,
      error_code: 'atom_too_large_for_wire',
      source: projected.source,
      warnings: [
        TOO_LARGE_WARNING,
        ...(projected.truncations.includes('source') ? [SOURCE_CAP_WARNING] : []),
      ],
    };
    return err;
  }

  return envelope;
}

const getAtomAtomSchema = z.object({
  id: z.string(),
  source: z.string(),
  timestamp: z.string(),
  content: z.string(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  truncations: z.array(z.string()),
});

const getAtomOutputSchema = {
  schema_version: z.literal(1),
  tool: z.literal('get_atom'),
  atom: getAtomAtomSchema.nullable(),
  atom_size_bytes: z.number().int().nonnegative(),
  error_code: z.enum(['atom_too_large_for_wire', 'atom_not_found']).optional(),
  source: z.string().nullable().optional(),
  warnings: z.array(z.string()),
};

export function registerGetAtom(server: McpServer, storage: Storage): void {
  server.registerTool(
    'get_atom',
    {
      description: GET_ATOM_DESCRIPTION,
      inputSchema: strictInputSchema('get_atom', {
        id: z.string().min(1).max(128),
      }),
      outputSchema: getAtomOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      const params = input as GetAtomParams;
      let result: GetAtomResult;
      try {
        result = await getAtom(storage, params);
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
