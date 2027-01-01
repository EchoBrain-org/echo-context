// Checks search on a copy of a real history: that it returns exactly the rows
// a plain reading finds, and how long it takes to read everything. Prints
// counts and times, never stored text. Run by `npm run verify:search`.
import Database from 'better-sqlite3';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { loadavg, tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { searchMemories } from '../src/mcp/tools/search-memories.js';
import { SqliteStorage } from '../src/storage/sqlite.js';

const MAX_MEDIAN_SECONDS = 5;
const MAX_PAUSE_MS = 1_000;
const TIMED_RUNS = 5;
/** The delay monitor sees a pause only between two turns of its own timer. */
const MONITOR_SETTLE_MS = 50;
const PHRASES_TRIED = 40;
const PHRASES_COMPARED = 10;
const MOST_MATCHES = 200;

interface Row {
  id: string;
  content: string;
  metadata: string | null;
}

async function copyOf(database: string, destination: string): Promise<void> {
  const source = new Database(database, { readonly: true, fileMustExist: true });
  try {
    await source.backup(destination);
  } finally {
    source.close();
  }
}

/** Short pieces of stored text, taken evenly from the newest row to the oldest. */
function samplePhrases(db: Database.Database): string[] {
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number };
  const nth = db.prepare('SELECT content FROM events ORDER BY timestamp DESC, id DESC LIMIT 1 OFFSET ?');
  const phrases = new Set<string>();
  for (let i = 0; i < PHRASES_TRIED; i += 1) {
    const { content } = nth.get(Math.floor((i * n) / PHRASES_TRIED)) as { content: string };
    const phrase = content.slice(Math.floor(content.length / 2)).trim().slice(0, 24);
    if (phrase.length >= 8) phrases.add(phrase);
  }
  return [...phrases];
}

/** The ids of the rows that have each phrase, newest first, by reading every row.
 * Shares nothing with the search it judges. */
function plainReading(db: Database.Database, phrases: readonly string[]): Map<string, string[]> {
  const found = new Map(phrases.map((phrase) => [phrase, [] as string[]]));
  const rows = db.prepare('SELECT id, content, metadata FROM events ORDER BY timestamp DESC, id DESC');
  for (const row of rows.iterate() as IterableIterator<Row>) {
    const metadata = (row.metadata === null ? {} : JSON.parse(row.metadata)) as Record<string, unknown>;
    if (metadata['surface'] === 'fs' || metadata['surface'] === 'coord') continue;
    if (metadata['capture_fragment'] !== undefined && metadata['capture_fragment'] !== null) continue;
    const texts = [row.content, metadata['canonical_subject']]
      .filter((text) => typeof text === 'string')
      .map((text) => text.toLowerCase());
    for (const [phrase, ids] of found) {
      if (texts.some((text) => text.includes(phrase.toLowerCase()))) ids.push(row.id);
    }
  }
  return found;
}

async function searchAll(storage: SqliteStorage, query: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await searchMemories(storage, {
      query,
      limit: 50,
      ...(cursor === undefined ? {} : { cursor }),
    });
    ids.push(...page.matches.map((match) => match.id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor !== undefined);
  return ids;
}

async function verifySearch(database: string): Promise<boolean> {
  const print = (line: string): void => void process.stdout.write(`${line}\n`);
  const scratch = mkdtempSync(join(tmpdir(), 'echo-verify-search-'));
  try {
    const copy = join(scratch, 'context.db');
    await copyOf(database, copy);
    const storage = new SqliteStorage(copy);
    const db = new Database(copy, { readonly: true });
    try {
      let passed = true;
      print(`rows ${await storage.count()}, load average ${loadavg().map((n) => n.toFixed(0)).join(' ')}`);

      // First, while the copy's pages are least likely to be in memory.
      const absent = 'verify-search: text that is stored nowhere';
      const seconds: number[] = [];
      let pause = 0;
      for (let run = 0; run <= TIMED_RUNS; run += 1) {
        const delay = monitorEventLoopDelay({ resolution: 5 });
        delay.enable();
        await sleep(MONITOR_SETTLE_MS);
        const started = performance.now();
        // One query, so its text is not found in a session that ran this check.
        const result = await searchMemories(storage, { query: `${absent} ${started}` });
        seconds.push((performance.now() - started) / 1_000);
        await sleep(MONITOR_SETTLE_MS);
        delay.disable();
        pause = Math.max(pause, delay.max / 1e6);
        if (result.matches.length > 0 || result.next_cursor !== null) passed = false;
      }
      const [first, ...rest] = seconds as [number, ...number[]];
      rest.sort((a, b) => a - b);
      const median = rest[Math.floor(rest.length / 2)]!;
      print(
        `whole history: first ${first.toFixed(2)} s; then median ${median.toFixed(2)} s of ${rest.length} ` +
          `(${rest[0]!.toFixed(2)} to ${rest.at(-1)!.toFixed(2)}); longest pause ${pause.toFixed(0)} ms`,
      );
      if (median > MAX_MEDIAN_SECONDS || pause > MAX_PAUSE_MS) passed = false;

      const compared = [...plainReading(db, samplePhrases(db))]
        .filter(([, ids]) => ids.length > 0 && ids.length <= MOST_MATCHES)
        .slice(-PHRASES_COMPARED);
      let agreed = 0;
      let matches = 0;
      for (const [phrase, expected] of compared) {
        const found = await searchAll(storage, phrase);
        matches += expected.length;
        if (found.length === expected.length && found.every((id, i) => id === expected[i])) agreed += 1;
      }
      print(`results: ${agreed} of ${compared.length} phrases agree with a plain reading (${matches} matches)`);
      if (agreed !== compared.length || compared.length === 0) passed = false;
      print(passed ? 'verify:search passed' : 'verify:search FAILED');
      return passed;
    } finally {
      db.close();
      storage.close();
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const database = process.argv[2];
if (database === undefined || !existsSync(database)) {
  process.stderr.write('usage: npm run verify:search -- PATH_TO_CONTEXT_DB\n');
  process.exitCode = 2;
} else if (!(await verifySearch(database))) {
  process.exitCode = 1;
}
