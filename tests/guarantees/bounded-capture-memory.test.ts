import { EventEmitter } from 'node:events';
import { Dirent, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queryObjects } from 'node:v8';
import type { FSWatcher } from 'chokidar';
import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES,
  wireJsonlExtractor,
  type ExtractorHandle,
} from '../../src/capture/extractors/_shared.js';
import { startClaudeCodeExtractor } from '../../src/capture/extractors/claude-code.js';
import { startCodexExtractor } from '../../src/capture/extractors/codex.js';
import { readBranch } from '../../src/capture/git-state.js';
import type { Logger } from '../../src/logging/index.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';
import { captureOutput } from '../fixtures/output.js';
import { seedClaudeSession, seedCodexSession } from '../fixtures/sessions.js';

// AGENTS.md: "Keep query/startup memory bounded regardless of database or
// source-history size."
const silentLog: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

/** How many Maps, Sets and Arrays alive in this process hold at least
 * `entries` entries, read from the summary V8 gives of each. */
function collectionsOfAtLeast(entries: number): Record<'Map' | 'Set' | 'Array', number> {
  const count = (kind: typeof Map | typeof Set | typeof Array): number =>
    (queryObjects(kind, { format: 'summary' }) as string[]).filter((summary) => {
      // `Map(1064) {…`, or for an array `[ …100 items…, ... 964 more items ]`.
      const sized = /^[\w$]+\((\d+)\)/.exec(summary)?.[1];
      const more = /\.\.\. (\d+) more items?\n[\]}]$/.exec(summary)?.[1];
      return Number(sized ?? (more === undefined ? 0 : 100 + Number(more))) >= entries;
    }).length;
  return { Map: count(Map), Set: count(Set), Array: count(Array) };
}

describe('capture memory stays bounded however many session files exist', () => {
  const roots: string[] = [];
  let handle: ExtractorHandle | null = null;
  let output: ReturnType<typeof captureOutput> | null = null;
  const scratch = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-bounded-'));
    roots.push(root);
    return root;
  };

  let storage: SqliteStorage | null = null;
  // On disk, as the daemon's is: a checkpoint for every file is stored, not
  // held in memory.
  const storageIn = (dir: string): SqliteStorage => {
    storage = new SqliteStorage(join(dir, 'context.db'));
    return storage;
  };

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    storage?.close();
    storage = null;
    output?.restore();
    output = null;
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  const sessionCount = MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES + 40;
  const sessionId = (index: number): string =>
    `019f5f43-20f0-7000-8000-${String(index).padStart(12, '0')}`;
  // An open turn: each file is read and checkpointed, and nothing is stored.
  const turns = [{ user: 'question' }];

  it.each([
    {
      provider: 'Codex',
      app: 'codex',
      seed: (dir: string, index: number) => seedCodexSession(dir, { id: sessionId(index), turns }),
      start: (dir: string) =>
        startCodexExtractor(storageIn(dir), { sessionsPrefix: `${dir}/` }),
    },
    {
      provider: 'Claude Code',
      app: 'claude_code',
      seed: (dir: string, index: number) =>
        seedClaudeSession(dir, { id: sessionId(index), project: `p${index % 7}`, turns }),
      start: (dir: string) =>
        startClaudeCodeExtractor(storageIn(dir), { projectsPrefix: `${dir}/` }),
    },
  ])(
    '$provider keeps at most the capped number of session files in memory',
    async ({ app, seed, start }) => {
      const dir = scratch();
      const files: string[] = [];
      for (let index = 0; index < sessionCount; index += 1) files.push(seed(dir, index));
      output = captureOutput();

      const before = collectionsOfAtLeast(sessionCount);

      handle = await start(dir);
      await handle.initialCatchUp;
      const after = collectionsOfAtLeast(sessionCount);

      expect(handle.getHealth().state).toBe('healthy');
      // Every file was read: each has its checkpoint in storage.
      for (const resource of files) {
        expect(await storage!.getCaptureCheckpoint({ extractor: app, resource })).not.toBeNull();
      }
      // Whatever the adapter keeps, nothing has grown to one entry a file.
      for (const kind of ['Map', 'Set', 'Array'] as const) {
        expect([kind, after[kind]]).toEqual([kind, Math.min(after[kind], before[kind])]);
      }
    },
    60_000,
  );

  it('handles the first session file before it has listed the rest of the tree', async () => {
    const prefix = scratch();
    const projects = ['a', 'b', 'c', 'd', 'e'].map((name) => join(prefix, name));
    for (const project of projects) {
      mkdirSync(project);
      writeFileSync(join(project, 'first.jsonl'), '{"turn":1}\n');
    }
    const offsetMap = new Map<string, { offset: number }>();
    const watcher = new EventEmitter() as EventEmitter & { close: () => Promise<void> };
    watcher.close = async () => undefined;
    const handled: string[] = [];

    handle = await wireJsonlExtractor({
      prefix,
      offsetMap,
      log: silentLog,
      // No file events: only the startup scan can find a file.
      watcherFactory: () => watcher as unknown as FSWatcher,
      handle: async (path) => {
        if (handled.length === 0) {
          // A session that starts in another project while the first file is
          // being read. A scan that streams the tree reaches it; a scan that
          // listed every path up front has already missed it.
          for (const project of projects) {
            if (!path.startsWith(`${project}/`)) {
              writeFileSync(join(project, 'late.jsonl'), '{"turn":1}\n');
            }
          }
        }
        handled.push(path);
        offsetMap.set(path, { offset: statSync(path).size });
      },
    });
    watcher.emit('ready');
    await handle.initialCatchUp;

    expect(handled.filter((path) => path.endsWith('first.jsonl'))).toHaveLength(5);
    expect(handled.filter((path) => path.endsWith('late.jsonl'))).toHaveLength(4);
  });

  it('reads a directory of many session files a few entries at a time', async () => {
    const prefix = scratch();
    const files = 3_000;
    for (let index = 0; index < files; index += 1) {
      writeFileSync(join(prefix, `${index}.jsonl`), '{"turn":1}\n');
    }
    const offsetMap = new Map<string, { offset: number }>();
    const watcher = new EventEmitter() as EventEmitter & { close: () => Promise<void> };
    watcher.close = async () => undefined;
    const entriesHeld: number[] = [];
    let handled = 0;

    handle = await wireJsonlExtractor({
      prefix,
      offsetMap,
      log: silentLog,
      watcherFactory: () => watcher as unknown as FSWatcher,
      handle: async (path) => {
        handled += 1;
        // Directory entries alive in this process while one file is handled.
        if (handled === 1 || handled === files / 2) {
          entriesHeld.push(queryObjects(Dirent, { format: 'count' }) as number);
        }
        offsetMap.set(path, { offset: statSync(path).size });
      },
    });
    watcher.emit('ready');
    await handle.initialCatchUp;

    expect(handled).toBe(files);
    expect(entriesHeld).toHaveLength(2);
    for (const held of entriesHeld) expect(held).toBeLessThan(files / 10);
  }, 60_000);
});

describe('the working-directory caches stay bounded however many directories sessions run in', () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('forgets the branch of the oldest directory once a few hundred others have been seen', async () => {
    const root = mkdtempSync(join(tmpdir(), 'echo-context-branches-'));
    roots.push(root);
    const repository = (name: string, branch: string): string => {
      const dir = join(root, name);
      mkdirSync(join(dir, '.git'), { recursive: true });
      writeFileSync(join(dir, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`);
      return dir;
    };
    const first = repository('first', 'before');
    expect(await readBranch(first)).toBe('before');
    // The answer is remembered, so a change on disk is not seen at once.
    repository('first', 'after');
    expect(await readBranch(first)).toBe('before');

    for (let index = 0; index < 300; index += 1) {
      await readBranch(join(root, `session-directory-${index}`));
    }

    // Only a cache that dropped the first directory reads its branch again.
    expect(await readBranch(first)).toBe('after');
  });
});
