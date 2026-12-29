// `echo_resolve_mru`: resolves the most recently used source per requested app and returns
// search-ready descriptors (sources and filters only, no bodies).

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { CaptureEvent, QueryFilter, Storage } from '../../storage/interface.js';
import {
  StorageBudgetExceededError,
  StorageScanBudgetExceededError,
} from '../../storage/budgets.js';
import { withFsExclusion } from '../util/fs-exclusion.js';
import {
  assertAbsoluteRepoPath,
  resolveRepoPath,
  type ResolvedRepoPath,
} from '../util/repo-path.js';
import { buildSourceAppMap, SOURCE_APP_VALUES, type SourceApp } from '../util/source-app.js';
import { strictInputSchema } from '../util/strict-input.js';

export const ECHO_RESOLVE_MRU_MAX_SOURCES = 8;
export const ECHO_RESOLVE_MRU_MAX_SCAN_WINDOWS = 4;
const ECHO_RESOLVE_MRU_CANDIDATES_PER_WINDOW = 8;

export const ECHO_RESOLVE_MRU_DESCRIPTION =
  'Resolve each requested app or exact source to one most-recently-active exact source; no bodies are fetched. App names (`cursor`, `claude_code`, `codex`, `git`, `granola`) search across that app, while other strings are exact-source lookups. Optional `repo_path` restricts eligible activity. Each non-null result is a `search_memories` descriptor: pass its `source` and spread its `filter`. This tool selects one newest source; use `wait_for_new_turns` when you need to watch all sessions for an app.';

/** `filter` holds the scoping predicates callers spread into `search_memories`. */
export interface ResolvedSourceDescriptor {
  source: string;
  filter: {
    metadata_match?: Record<string, string>;
    repo_path?: string;
  };
}

export interface EchoResolveMruResult {
  sources: Record<string, ResolvedSourceDescriptor | null>;
  /** Normalized echo of the input. */
  repo_path?: string;
  warnings: string[];
}

export interface EchoResolveMruParams {
  sources: string[];
  repo_path?: string;
}

const SOURCE_APP_SET = new Set<string>(SOURCE_APP_VALUES);

function isSourceAppName(s: string): s is SourceApp {
  return SOURCE_APP_SET.has(s);
}

interface ScanState {
  truncated: boolean;
}

/** Only rows explicitly marked inherited are ineligible for MRU; missing, `unknown` and
 * malformed markers stay eligible. */
function isMruEligibleObservation(event: CaptureEvent): boolean {
  return event.metadata?.['observation_kind'] !== 'inherited';
}

async function hydrateFirstEligibleMatch(
  storage: Storage,
  ids: readonly string[],
): Promise<CaptureEvent | null> {
  // One id at a time keeps each payload request byte-safe and preserves storage order.
  for (const id of ids) {
    const [row] = await storage.getByIds([id]);
    if (row !== undefined && isMruEligibleObservation(row)) return row;
  }
  return null;
}

interface MruCandidatePage {
  rows: CaptureEvent[];
  rowLimit: number;
}

/** Fetches a small descending page, halving it at the same cursor when the payload
 * exceeds the byte budget. */
async function queryMruCandidatePage(
  storage: Storage,
  filter: QueryFilter,
  before: QueryFilter['before'],
  rowLimit = ECHO_RESOLVE_MRU_CANDIDATES_PER_WINDOW,
): Promise<MruCandidatePage> {
  try {
    return {
      rows: await storage.query({ ...filter, before, limit: rowLimit }),
      rowLimit,
    };
  } catch (error) {
    if (
      error instanceof StorageBudgetExceededError &&
      error.code === 'request_too_large' &&
      error.operation === 'query' &&
      rowLimit > 1
    ) {
      return queryMruCandidatePage(storage, filter, before, Math.max(1, Math.floor(rowLimit / 2)));
    }
    throw error;
  }
}

// Newest non-fs row matching the filter, scanning a finite number of storage windows.
async function newestMatching(
  storage: Storage,
  filter: QueryFilter,
  scanState: ScanState,
): Promise<CaptureEvent | null> {
  let before = filter.before;
  for (let window = 0; window < ECHO_RESOLVE_MRU_MAX_SCAN_WINDOWS; window += 1) {
    try {
      const page = await queryMruCandidatePage(storage, filter, before);
      const eligible = page.rows.find(isMruEligibleObservation);
      if (eligible !== undefined) return eligible;
      if (page.rows.length < page.rowLimit) return null;
      const last = page.rows[page.rows.length - 1];
      if (last === undefined) return null;
      before = { timestamp: last.timestamp, id: last.id };
    } catch (error) {
      if (!(error instanceof StorageScanBudgetExceededError)) throw error;
      const admitted = await hydrateFirstEligibleMatch(storage, error.matched_ids);
      if (admitted !== null) return admitted;
      before = error.resume_cursor;
    }
  }
  scanState.truncated = true;
  return null;
}

async function resolveAppNameEntry(
  storage: Storage,
  app: SourceApp,
  repoPath: ResolvedRepoPath | null,
  scanState: ScanState,
): Promise<ResolvedSourceDescriptor | null> {
  const prefix = buildSourceAppMap()[app];

  if (app === 'git' && repoPath !== null) {
    const exactSources = [
      ...new Set(
        [repoPath.normalized_path, ...repoPath.legacy_project_roots].map(
          (root) => `git:${root}`,
        ),
      ),
    ];
    const [rowA, ...exactRows] = await Promise.all([
      newestMatching(
        storage,
        withFsExclusion({
          source_prefix: prefix,
          project_key: repoPath.project_key,
          legacy_project_roots: repoPath.legacy_project_roots,
        }),
        scanState,
      ),
      ...exactSources.map((source) =>
        newestMatching(
          storage,
          withFsExclusion({
            source,
            project_key: repoPath.project_key,
            legacy_project_roots: repoPath.legacy_project_roots,
          }),
          scanState,
        ),
      ),
    ]);
    const rowB = exactRows.reduce<CaptureEvent | null>((newest, row) => {
      if (row === null) return newest;
      if (newest === null || row.timestamp > newest.timestamp) return row;
      return newest;
    }, null);
    if (rowA === null && rowB === null) return null;
    // Newer row wins; ties go to query A.
    let winnerIsA: boolean;
    if (rowA === null) winnerIsA = false;
    else if (rowB === null) winnerIsA = true;
    else if (rowA.timestamp >= rowB.timestamp) winnerIsA = true;
    else winnerIsA = false;
    if (winnerIsA) {
      return {
        source: rowA!.source,
        filter: { repo_path: repoPath.normalized_path },
      };
    }
    // The exact `git:<repo_path>` source admits metadata-less legacy rows. The descriptor
    // keeps repo_path so a mismatched project identity is still rejected.
    return {
      source: rowB!.source,
      filter: { repo_path: repoPath.normalized_path },
    };
  }

  const filter: QueryFilter = withFsExclusion({ source_prefix: prefix });
  if (repoPath !== null) {
    filter.project_key = repoPath.project_key;
    filter.legacy_project_roots = repoPath.legacy_project_roots;
  }
  const row = await newestMatching(storage, filter, scanState);
  if (row === null) return null;
  return {
    source: row.source,
    filter: repoPath !== null ? { repo_path: repoPath.normalized_path } : {},
  };
}

async function resolveLiteralSourceEntry(
  storage: Storage,
  literal: string,
  repoPath: ResolvedRepoPath | null,
  scanState: ScanState,
): Promise<ResolvedSourceDescriptor | null> {
  const filter: QueryFilter = withFsExclusion({ source: literal });
  if (repoPath !== null) {
    filter.project_key = repoPath.project_key;
    filter.legacy_project_roots = repoPath.legacy_project_roots;
  }
  const row = await newestMatching(storage, filter, scanState);
  if (row === null) return null;
  return {
    source: literal,
    filter: repoPath !== null ? { repo_path: repoPath.normalized_path } : {},
  };
}

export async function echoResolveMru(
  storage: Storage,
  params: EchoResolveMruParams,
): Promise<EchoResolveMruResult> {
  if (!Array.isArray(params.sources) || params.sources.length === 0) {
    throw new Error('echo_resolve_mru: sources must be a non-empty array');
  }
  if (params.sources.length > ECHO_RESOLVE_MRU_MAX_SOURCES) {
    throw new Error(
      `echo_resolve_mru: sources exceeds max ${ECHO_RESOLVE_MRU_MAX_SOURCES} per call`,
    );
  }

  let repoPath: ResolvedRepoPath | null = null;
  if (params.repo_path !== undefined) {
    assertAbsoluteRepoPath('echo_resolve_mru', params.repo_path);
    repoPath = await resolveRepoPath(params.repo_path);
  }

  const result: Record<string, ResolvedSourceDescriptor | null> = {};
  const scanState: ScanState = { truncated: false };
  const uniqueSources = [...new Set(params.sources)];
  await Promise.all(
    uniqueSources.map(async (entry) => {
      if (isSourceAppName(entry)) {
        result[entry] = await resolveAppNameEntry(
          storage,
          entry,
          repoPath,
          scanState,
        );
      } else {
        result[entry] = await resolveLiteralSourceEntry(
          storage,
          entry,
          repoPath,
          scanState,
        );
      }
    }),
  );

  const out: EchoResolveMruResult = {
    sources: result,
    warnings: scanState.truncated
      ? [
          `echo_resolve_mru: bounded storage scan exhausted after ${ECHO_RESOLVE_MRU_MAX_SCAN_WINDOWS} windows; unresolved sources may have older matches — narrow repo/source scope and retry`,
        ]
      : [],
  };
  if (repoPath !== null) {
    out.repo_path = repoPath.normalized_path;
  }
  return out;
}

const descriptorSchema = z.object({
  source: z.string(),
  filter: z.object({
    metadata_match: z.record(z.string(), z.string()).optional(),
    repo_path: z.string().optional(),
  }),
});

const echoResolveMruOutputSchema = {
  sources: z.record(z.string(), descriptorSchema.nullable()),
  repo_path: z.string().optional(),
  warnings: z.array(z.string()),
};

export function registerEchoResolveMru(server: McpServer, storage: Storage): void {
  server.registerTool(
    'echo_resolve_mru',
    {
      description: ECHO_RESOLVE_MRU_DESCRIPTION,
      inputSchema: strictInputSchema('echo_resolve_mru', {
        sources: z
          .array(z.string().min(1).max(4096))
          .min(1)
          .max(ECHO_RESOLVE_MRU_MAX_SOURCES),
        repo_path: z
          .string()
          .max(4096)
          .optional()
          .describe(
            'Absolute project root. Restricts eligible activity by canonical project identity, with bounded legacy path fallback.',
          ),
      }),
      outputSchema: echoResolveMruOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async (input) => {
      const params = input as EchoResolveMruParams;
      let result: EchoResolveMruResult;
      try {
        result = await echoResolveMru(storage, params);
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
