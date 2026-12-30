// The rows of one time window as `find_clusters` reads them: each stored row
// read once by its provider's reader, and copies of a turn folded onto its
// segments.

import { normalizeEvent } from '../../context-adapters/normalization.js';
import { projectLogicalTurns } from '../../normalize/logical-turns.js';
import type { NormalizedContextEvent } from '../../normalize/types.js';
import { storedBytesOf } from '../../storage/budgets.js';
import type { CaptureEvent, QueryFilter, Storage } from '../../storage/interface.js';
import { readPages } from '../../storage/pages.js';
import { compareTimestampInstants } from '../../util/timestamp.js';
import { withFsExclusion } from '../util/fs-exclusion.js';
import type { ResolvedRepoPath } from '../util/repo-path.js';

export const DEFAULT_LOOKBACK_HOURS = 4;
const WINDOW_PAGE_ROWS = 500;
/** The delayed lane reads what was captured after `until`; without a bound its cost
 *  grows with the whole ledger on every historical call. */
const DELAYED_LANE_MAX_PAGES = 4;
export const WINDOW_MAX_ROWS = 4_000;
export const WINDOW_MAX_STORED_BYTES = 32 * 1024 * 1024;

export interface DiscoveryWindow {
  /** One atom per stored segment of a turn, oldest first. */
  atoms: NormalizedContextEvent[];
  /** A budget stopped the read, so the window may hold more than `atoms`. */
  truncated: boolean;
  warnings: string[];
}

type Stopped = 'rows' | 'bytes' | 'pages';

function budgetOf(stopped: Stopped): string {
  if (stopped === 'bytes') return `${WINDOW_MAX_STORED_BYTES} stored bytes`;
  if (stopped === 'pages') return `${DELAYED_LANE_MAX_PAGES} storage pages`;
  return `${WINDOW_MAX_ROWS} rows`;
}

function compareByOccurredAt(a: NormalizedContextEvent, b: NormalizedContextEvent): number {
  const byInstant = compareTimestampInstants(a.time.occurred_at, b.time.occurred_at);
  return byInstant === 0 ? a.id.localeCompare(b.id) : byInstant;
}

/** Reads two lanes: rows stored inside `[since, until)`, then rows stored at or
 * after `until` whose turn happened inside it. Both share the row and byte
 * budgets; a row outside the window is dropped as it is read. */
export async function readDiscoveryWindow(
  storage: Storage,
  since: string,
  until: string,
  repoPath: ResolvedRepoPath | null,
  signal: AbortSignal | undefined,
): Promise<DiscoveryWindow> {
  const sinceMs = Date.parse(since);
  const untilMs = Date.parse(until);
  const observations: NormalizedContextEvent[] = [];
  // One unreadable kind of row yields one warning.
  const unreadable = new Map<string, number>();
  let retainedBytes = 0;
  const inWindow = (timestamp: string): boolean => {
    const ms = Date.parse(timestamp);
    return !Number.isNaN(ms) && ms >= sinceMs && ms < untilMs;
  };

  const retain = (rows: readonly CaptureEvent[]): Stopped | undefined => {
    for (const event of rows) {
      let atom: NormalizedContextEvent | null;
      try {
        atom = normalizeEvent(event);
      } catch (error) {
        // When its turn happened is not known, so it is in the window by when it was stored.
        if (inWindow(event.timestamp)) {
          const message = error instanceof Error ? error.message : String(error);
          unreadable.set(message, (unreadable.get(message) ?? 0) + 1);
        }
        continue;
      }
      if (atom === null || !inWindow(atom.time.occurred_at)) continue;
      if (observations.length >= WINDOW_MAX_ROWS) return 'rows';
      const storedBytes = storedBytesOf(event);
      if (retainedBytes + storedBytes > WINDOW_MAX_STORED_BYTES) return 'bytes';
      observations.push(atom);
      retainedBytes += storedBytes;
    }
    return undefined;
  };

  const scanLane = async (lane: QueryFilter, maxPages?: number): Promise<Stopped | undefined> => {
    let pages = 0;
    for await (const page of readPages(storage, { ...lane, limit: WINDOW_PAGE_ROWS }, signal)) {
      const stopped = retain(page.events);
      if (stopped !== undefined) return stopped;
      pages += 1;
      if (page.next !== null && pages === maxPages) return 'pages';
    }
    return undefined;
  };

  const scope: QueryFilter = withFsExclusion(
    repoPath === null
      ? {}
      : {
          project_key: repoPath.project_key,
          legacy_project_roots: repoPath.legacy_project_roots,
        },
  );
  const onTime = await scanLane({ ...scope, since, until, order: 'desc' });
  const delayed =
    onTime === undefined
      ? await scanLane({ ...scope, since: until, order: 'asc' }, DELAYED_LANE_MAX_PAGES)
      : undefined;

  const warnings: string[] = [];
  for (const [message, count] of unreadable) {
    warnings.push(count > 1 ? `${message} (${count}× events skipped)` : `${message} (1 event skipped)`);
  }
  if (onTime !== undefined) {
    warnings.push(
      `[STORAGE_INPUT_BUDGET] the window holds more than ${budgetOf(onTime)}; its older rows were not read. Narrow since/until or repo_path and retry.`,
    );
  }
  if (delayed !== undefined) {
    warnings.push(
      `[DELAYED_OBSERVATION_INPUT_BUDGET] the search for rows stored after \`until\` whose turn happened inside the window stopped at ${budgetOf(delayed)}; such rows may be missing. Rows stored inside the window are all present.`,
    );
  }

  return {
    atoms: projectLogicalTurns(observations).atoms.sort(compareByOccurredAt),
    truncated: onTime !== undefined || delayed !== undefined,
    warnings,
  };
}
