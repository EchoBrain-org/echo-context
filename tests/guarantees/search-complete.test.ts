import { afterEach, describe, expect, it } from 'vitest';
import { searchMemories, type SearchMemoriesParams } from '../../src/mcp/tools/search-memories.js';
import { TestStorage } from '../fixtures/storage.js';

/** What the test knows of a row it stored, in the terms a caller would use. */
interface Known {
  id: string;
  timestamp: string;
  text: string;
  repo: string;
  app: string;
  hidden: boolean;
}

const WORDS = ['needle', 'NEEDLE', 'Résumé', 'RÉSUMÉ', '100%_done', "it's", 'noise', 'hay', '針'];
const REPOS = ['/work/one', '/work/two'];

/** The same numbers every run, so a failure repeats. */
function sequence(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0;
    return (state >>> 8) % below;
  };
}

describe('search returns exactly the rows that have the text', () => {
  let storage: TestStorage;
  afterEach(() => storage.close());

  async function seed(rows: number, next: (below: number) => number): Promise<Known[]> {
    const known: Known[] = [];
    for (let i = 0; i < rows; i += 1) {
      const content = Array.from({ length: 1 + next(4) }, () => WORDS[next(WORDS.length)]!).join(' ');
      const repo = REPOS[next(REPOS.length)]!;
      const app = ['codex', 'claude_code'][next(2)]!;
      const derived = next(5) === 0;
      const subject = WORDS[next(WORDS.length)]!;
      const hiddenBy = [{ surface: 'fs' }, { surface: 'coord' }, { capture_fragment: 'part' }][next(20)];
      // Few distinct times, so many rows share one.
      const timestamp = new Date(Date.UTC(2026, 0, 1, 0, next(40))).toISOString();
      const id = await storage.append({
        source: derived ? 'derived:team-decisions' : `fs:/sessions/${i % 7}.jsonl`,
        timestamp,
        content,
        metadata: {
          source_app: app,
          project_key: `local:workspace:${repo}`,
          // Text a search must not match.
          thinking: 'needle Résumé noise 100%_done',
          ...(derived ? { canonical_subject: subject } : {}),
          ...hiddenBy,
        },
      });
      const text = derived ? `${content}\n${subject}` : content;
      known.push({ id, timestamp, text, repo, app, hidden: hiddenBy !== undefined });
    }
    return known;
  }

  async function searchAll(params: SearchMemoriesParams): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await searchMemories(storage, { ...params, ...(cursor === undefined ? {} : { cursor }) });
      ids.push(...page.matches.map((match) => match.id));
      cursor = page.next_cursor ?? undefined;
    } while (cursor !== undefined);
    return ids;
  }

  it('agrees with a plain reading of every row, whatever the text, scope and page size', async () => {
    storage = new TestStorage();
    const next = sequence(20_261_231);
    const known = await seed(600, next);
    known.sort((a, b) =>
      a.timestamp !== b.timestamp ? (a.timestamp < b.timestamp ? 1 : -1) : a.id < b.id ? 1 : -1,
    );
    const since = '2026-01-01T00:10:00.000Z';
    const until = '2026-01-01T00:30:00.000Z';
    let matched = 0;
    for (const query of [...WORDS, 'dle no', 'absent']) {
      for (const scope of [
        {},
        { since, until },
        { repo_path: REPOS[0]! },
        { source_app: 'codex' },
        { repo_path: REPOS[1]!, source_app: 'claude_code', since },
      ] as SearchMemoriesParams[]) {
        const expected = known
          .filter((row) => !row.hidden)
          .filter((row) => row.text.toLowerCase().includes(query.toLowerCase()))
          .filter((row) => scope.since === undefined || row.timestamp >= scope.since)
          .filter((row) => scope.until === undefined || row.timestamp < scope.until)
          .filter((row) => scope.repo_path === undefined || row.repo === scope.repo_path)
          .filter((row) => scope.source_app === undefined || row.app === scope.source_app)
          .map((row) => row.id);
        matched += expected.length;
        const limit = 1 + next(60);
        expect(await searchAll({ query, ...scope, limit }), JSON.stringify({ query, scope, limit })).toEqual(expected);
      }
    }
    expect(matched).toBeGreaterThan(1_000);
  });
});
