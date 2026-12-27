// Discovery recall harness.
//
// Replays real session files through the real capture extractors into a
// scratch in-memory store, then asks grouped discovery for everything it can
// reach (group representatives plus every membership page) and compares that
// with everything capture stored. Prints counts only: no session text.
//
//   tsx tools/discovery-recall.ts --codex <rollout.jsonl> --claude <session.jsonl> ...
//
// Each file is copied into a temporary directory that is removed on exit.
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { startClaudeCodeExtractor } from '../src/capture/extractors/claude-code.js';
import { startCodexExtractor } from '../src/capture/extractors/codex.js';
import { findClusters, type FindClustersResult } from '../src/mcp/tools/find-clusters.js';
import { getAtoms, GET_ATOMS_MAX_IDS } from '../src/mcp/tools/get-atoms.js';
import { searchMemories } from '../src/mcp/tools/search-memories.js';
import type { CaptureEvent } from '../src/storage/interface.js';
import { MemoryStorage } from '../src/storage/memory.js';

type Provider = 'codex' | 'claude';

interface CaseReport {
  provider: Provider;
  file: string;
  events: number;
  turns: number;
  conversational: number;
  raw_fragments: number;
  read_to_end: boolean;
  no_turn_id: number;
  no_project_key: number;
  tool_calls: number;
  tool_calls_with_args: number;
  tool_calls_with_output: number;
  turn_text_bytes: number;
  fragment_bytes: number;
  search_calls: number;
  read_calls: number;
  turns_clipped: number;
  turns_unread: number;
  inherited: number;
  inherited_surfaced: number;
  hidden_same_turn: number;
  hidden_other: number;
  with_logical_turn_id: number;
  with_project_key: number;
  distinct_logical_turns: number;
  groups: number;
  reachable: number;
  repo_scoped_reachable: number | null;
  newest_event_reachable: boolean;
  recall: number;
  repo_scoped_recall: number | null;
  warnings: string[];
}

function meta(event: CaptureEvent, key: string): unknown {
  return event.metadata?.[key];
}

async function reachableIds(
  store: MemoryStorage,
  params: { since: string; until: string; repo_path?: string },
): Promise<{ ids: Set<string>; groups: number; warnings: string[] }> {
  const ids = new Set<string>();
  const warnings = new Set<string>();
  let groups = 0;
  let headerCursor: string | null = null;
  let first = true;
  while (first || headerCursor !== null) {
    const page: FindClustersResult = first
      ? await findClusters(store, { ...params, group_by: 'thread', page_size: 20 })
      : await findClusters(store, { cursor: headerCursor! });
    first = false;
    for (const warning of page.warnings ?? []) warnings.add(warning.slice(0, 60));
    for (const group of page.groups ?? []) {
      groups += 1;
      for (const id of group.representative_atom_ids) ids.add(id);
      let cursor = group.membership_cursor;
      while (cursor !== null) {
        const members = await findClusters(store, { cursor });
        for (const id of members.membership_page?.atom_ids ?? []) ids.add(id);
        cursor = members.next_cursor ?? null;
      }
    }
    headerCursor = page.next_cursor ?? null;
  }
  return { ids, groups, warnings: [...warnings] };
}

/** Every stored event, oldest first. One query returns a bounded page, so
 * walk the keyset until it is empty. */
async function allEvents(store: MemoryStorage): Promise<CaptureEvent[]> {
  const events: CaptureEvent[] = [];
  let before: { timestamp: string; id: string } | undefined;
  for (;;) {
    const page = await store.query(before === undefined ? {} : { before });
    if (page.length === 0) return events.reverse();
    events.push(...page);
    const oldest = page.at(-1)!;
    before = { timestamp: oldest.timestamp, id: oldest.id };
  }
}

/** What it costs an agent to read every reachable turn: batch reads with
 * their continuations, plus one follow-up read per turn whose text came back
 * clipped. */
async function readCost(
  store: MemoryStorage,
  ids: string[],
): Promise<{ calls: number; clipped: number; missing: number }> {
  let calls = 0;
  let clipped = 0;
  let returned = 0;
  for (let offset = 0; offset < ids.length; offset += GET_ATOMS_MAX_IDS) {
    const request = { atom_ids: ids.slice(offset, offset + GET_ATOMS_MAX_IDS), view: 'compact' as const };
    let cursor: string | null | undefined;
    do {
      const page = await getAtoms(store, cursor ? { ...request, cursor } : request);
      calls += 1;
      returned += page.atoms.length;
      clipped += page.atoms.filter((atom) => atom.truncations?.includes('content')).length;
      cursor = page.next_cursor;
    } while (cursor);
  }
  return { calls: calls + clipped, clipped, missing: ids.length - returned };
}

/** Calls a literal search needs before it can say "no match anywhere". */
async function searchCost(store: MemoryStorage): Promise<number> {
  let calls = 0;
  let cursor: string | null | undefined;
  do {
    const page = await searchMemories(store, {
      query: 'no-such-token-7f3a9c',
      ...(cursor ? { cursor } : {}),
    });
    calls += 1;
    cursor = page.next_cursor;
  } while (cursor && calls < 10_000);
  return calls;
}

async function runCase(provider: Provider, fileList: string): Promise<CaseReport> {
  // A comma-separated list loads several files into one store, for example a
  // root session together with a fork that inherits its history.
  const files = fileList.split(',');
  const file = files[0]!;
  const scratch = mkdtempSync(join(tmpdir(), 'discovery-recall-'));
  try {
    // Keep the two directory levels the extractors expect above the file.
    // Discovery recognises a provider by its home directory in the source path.
    const prefix =
      provider === 'codex'
        ? join(scratch, '.codex', 'sessions')
        : join(scratch, '.claude', 'projects');
    const target =
      provider === 'codex'
        ? join(prefix, '2026', '01', '01', basename(file))
        : join(prefix, basename(dirname(file)), basename(file));
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
    for (const extra of files.slice(1)) copyFileSync(extra, join(dirname(target), basename(extra)));

    const store = new MemoryStorage();
    const handle =
      provider === 'codex'
        ? await startCodexExtractor(store, { sessionsPrefix: prefix })
        : await startClaudeCodeExtractor(store, { projectsPrefix: prefix });
    await handle.initialCatchUp;
    // The boot scan reads bounded windows; wait until the store stops growing.
    let previous = -1;
    let stable = 0;
    while (stable < 3) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const count = await store.count();
      stable = count === previous ? stable + 1 : 0;
      previous = count;
    }
    await handle.stop();
    const checkpoint = await store.getCaptureCheckpoint({
      extractor: provider === 'codex' ? 'codex' : 'claude_code',
      resource: target,
    });
    const size = statSync(target).size;

    const events = await allEvents(store);
    const conversational = events.filter((event) => event.content.startsWith('USER:'));
    // Oversized clusters are stored as opaque base64 fragments, not turns.
    const stored = events.filter((event) => meta(event, 'capture_fragment') === undefined);
    // A fork replays its parent's history. Those copies are duplicates, so
    // they are not owed a place in discovery; count how many surface instead.
    const inherited = stored.filter((event) => meta(event, 'observation_kind') === 'inherited');
    const turns = stored.filter((event) => meta(event, 'observation_kind') !== 'inherited');
    // Discovery filters on occurrence time, which can precede the stored
    // timestamp, so bound the window by every time an event carries.
    const times = events
      .flatMap((event) => [event.timestamp, meta(event, 'occurred_at'), meta(event, 'observed_at')])
      .filter((value): value is string => typeof value === 'string')
      .map((value) => Date.parse(value))
      .filter((value) => Number.isFinite(value));
    const since = new Date(Math.min(...times, Date.now()) - 60_000).toISOString();
    const until = new Date(Math.max(...times, 0) + 60_000).toISOString();
    const all = await reachableIds(store, { since, until });
    const repoRoots = new Set(
      events.map((event) => meta(event, 'repo_root')).filter((v): v is string => typeof v === 'string'),
    );
    // Session files record one working directory in the common case; scope to
    // the most frequent one, the way an agent resuming that repository would.
    let repoScoped: Set<string> | null = null;
    if (repoRoots.size > 0) {
      const counts = new Map<string, number>();
      for (const event of events) {
        const root = meta(event, 'repo_root');
        if (typeof root === 'string') counts.set(root, (counts.get(root) ?? 0) + 1);
      }
      const top = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
      repoScoped = (await reachableIds(store, { since, until, repo_path: top })).ids;
    }
    const toolCalls = stored.flatMap((event) => {
      const calls = meta(event, 'tool_calls');
      return Array.isArray(calls) ? (calls as Record<string, unknown>[]) : [];
    });
    const cost = await readCost(
      store,
      turns.filter((event) => all.ids.has(event.id)).map((event) => event.id),
    );
    const newest = turns.at(-1);
    return {
      provider,
      file: basename(file),
      events: events.length,
      conversational: conversational.length,
      raw_fragments: events.length - stored.length,
      // A trailing unanswered prompt legitimately stays unread, so allow one window.
      read_to_end: checkpoint !== null && size - (checkpoint.position ?? 0) < 4 * 1024 * 1024,
      no_turn_id: turns.filter((e) => typeof meta(e, 'logical_turn_id') !== 'string').length,
      no_project_key: turns.filter((e) => typeof meta(e, 'project_key') !== 'string').length,
      tool_calls: toolCalls.length,
      tool_calls_with_args: toolCalls.filter((call) => typeof call['args'] === 'string').length,
      tool_calls_with_output: toolCalls.filter((call) => typeof call['output'] === 'string').length,
      turn_text_bytes: stored.reduce((sum, e) => sum + Buffer.byteLength(e.content), 0),
      fragment_bytes: events
        .filter((e) => meta(e, 'capture_fragment') !== undefined)
        .reduce((sum, e) => sum + Buffer.byteLength(e.content), 0),
      search_calls: await searchCost(store),
      read_calls: cost.calls,
      turns_clipped: cost.clipped,
      turns_unread: cost.missing,
      inherited: inherited.length,
      inherited_surfaced: inherited.filter((e) => all.ids.has(e.id)).length,
      hidden_same_turn: turns.filter((e) => !all.ids.has(e.id) && typeof meta(e, 'logical_turn_id') === 'string').length,
      hidden_other: turns.filter((e) => !all.ids.has(e.id) && typeof meta(e, 'logical_turn_id') !== 'string').length,
      with_logical_turn_id: events.filter((e) => typeof meta(e, 'logical_turn_id') === 'string').length,
      with_project_key: events.filter((e) => typeof meta(e, 'project_key') === 'string').length,
      distinct_logical_turns: new Set(
        events.map((e) => meta(e, 'logical_turn_id')).filter((v) => typeof v === 'string'),
      ).size,
      groups: all.groups,
      turns: turns.length,
      reachable: turns.filter((e) => all.ids.has(e.id)).length,
      repo_scoped_reachable:
        repoScoped === null ? null : events.filter((e) => repoScoped.has(e.id)).length,
      newest_event_reachable: newest !== undefined && all.ids.has(newest.id),
      recall: turns.length === 0 ? 0 : turns.filter((e) => all.ids.has(e.id)).length / turns.length,
      repo_scoped_recall:
        repoScoped === null || turns.length === 0
          ? null
          : turns.filter((e) => repoScoped.has(e.id)).length / turns.length,
      warnings: all.warnings,
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const args = process.argv.slice(2);
const reports: CaseReport[] = [];
let errors = 0;
for (let index = 0; index < args.length; index += 2) {
  const flag = args[index];
  const file = args[index + 1];
  if ((flag !== '--codex' && flag !== '--claude') || file === undefined) {
    throw new Error('usage: discovery-recall.ts (--codex|--claude) <file> ...');
  }
  try {
    reports.push(await runCase(flag === '--codex' ? 'codex' : 'claude', file));
  } catch (error) {
    errors += 1;
    console.error(`case failed: ${basename(file)}: ${(error as Error).message}`);
  }
}
const events = reports.reduce((sum, report) => sum + report.turns, 0);
const fragments = reports.reduce((sum, report) => sum + report.raw_fragments, 0);
const sum = (key: keyof CaseReport): number =>
  reports.reduce((total, report) => total + (report[key] as number), 0);
const inheritedSurfaced = reports.reduce((sum, report) => sum + report.inherited_surfaced, 0);
const reachable = reports.reduce((sum, report) => sum + report.reachable, 0);
console.log(
  JSON.stringify(
    { cases: reports, total: { cases: reports.length, errors, turns: events, reachable, raw_fragments: fragments, inherited_surfaced: inheritedSurfaced, no_turn_id: sum('no_turn_id'), no_project_key: sum('no_project_key'), tool_calls: sum('tool_calls'), tool_calls_with_args: sum('tool_calls_with_args'), tool_calls_with_output: sum('tool_calls_with_output'), turn_text_bytes: sum('turn_text_bytes'), fragment_bytes: sum('fragment_bytes'), search_calls: sum('search_calls'), read_calls: sum('read_calls'), turns_clipped: sum('turns_clipped'), turns_unread: sum('turns_unread'), recall: events === 0 ? 0 : reachable / events } },
    null,
    1,
  ),
);
process.exit(errors === 0 ? 0 : 1);
