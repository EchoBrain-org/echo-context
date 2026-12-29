import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAPTURED_SOURCES } from "../../../src/capture/sources.js";
import { startClaudeCodeExtractor } from "../../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../../src/capture/extractors/codex.js";
import {
  MAX_JSONL_READ_BYTES,
  type ExtractorHandle,
} from "../../../src/capture/extractors/_shared.js";
import { waitForNewTurns } from "../../../src/mcp/tools/wait-for-new-turns.js";
import { SqliteStorage } from "../../../src/storage/sqlite.js";
import {
  resetAllowlist,
  restoreFsPaths,
  snapshotFsPaths,
} from "../../fixtures/allowlist.js";
import { appendJsonl, tmpDir, writeJsonl } from "../../fixtures/jsonl.js";
import { captureStdout } from "../../fixtures/stdout.js";

interface Exchange {
  question: string;
  answer: string;
}

interface Provider {
  name: string;
  /** The extractor's capture-checkpoint namespace. */
  namespace: string;
  /** Path of the session file under the provider's root. */
  file: string;
  /** Records that open the file before any exchange. */
  header: () => unknown[];
  /** Records of the n-th closed exchange (1-based). */
  exchange: (n: number, exchange: Exchange) => unknown[];
  start: (storage: SqliteStorage, root: string) => Promise<ExtractorHandle>;
}

const at = (n: number, second: number): string =>
  `2026-05-01T10:0${n}:0${second}.000Z`;

const claudeCode: Provider = {
  name: "Claude Code",
  namespace: "claude_code",
  file: "my-proj/sess.jsonl",
  header: () => [],
  exchange: (n, { question, answer }) => [
    {
      type: "user",
      sessionId: "s1",
      cwd: "/Users/x/proj",
      message: { role: "user", content: question },
      uuid: `u${n}`,
      timestamp: at(n, 1),
    },
    {
      type: "assistant",
      sessionId: "s1",
      cwd: "/Users/x/proj",
      message: {
        role: "assistant",
        content: [{ type: "text", text: answer }],
        stop_reason: "end_turn",
      },
      uuid: `a${n}`,
      timestamp: at(n, 2),
    },
  ],
  start: (storage, root) =>
    startClaudeCodeExtractor(storage, { projectsPrefix: root }),
};

const codex: Provider = {
  name: "Codex",
  namespace: "codex",
  file: "2026/05/01/rollout-2026-05-01T10-00-00-019de2b0-6551-7682-a51b-2affaa0a7bbf.jsonl",
  header: () => [
    {
      timestamp: "2026-05-01T10:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "019de2b0-6551-7682-a51b-2affaa0a7bbf",
        cwd: "/Users/x/proj",
      },
    },
  ],
  exchange: (n, { question, answer }) => [
    {
      timestamp: at(n, 1),
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: question }],
      },
    },
    {
      timestamp: at(n, 2),
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: answer }],
      },
    },
    {
      timestamp: at(n, 3),
      type: "event_msg",
      payload: { type: "task_complete", last_agent_message: "done" },
    },
  ],
  start: (storage, root) =>
    startCodexExtractor(storage, { sessionsPrefix: root }),
};

const THREE: Exchange[] = [
  { question: "Q1", answer: "A1" },
  { question: "Q2", answer: "A2" },
  { question: "Q3", answer: "A3" },
];

const text = ({ question, answer }: Exchange): string =>
  `USER: ${question}\n\nASSISTANT: ${answer}`;

describe.each([claudeCode, codex])(
  "$name: a fully read session file is found changed",
  (provider) => {
    let dir: string;
    let root: string;
    let path: string;
    let storage: SqliteStorage;
    let handle: ExtractorHandle | null = null;
    let originalFsPaths: string[];
    let captured: ReturnType<typeof captureStdout>;

    const records = (exchanges: Exchange[]): unknown[] => [
      ...provider.header(),
      ...exchanges.flatMap((exchange, index) =>
        provider.exchange(index + 1, exchange),
      ),
    ];

    /** One whole pass over the file by a freshly started daemon. */
    async function pass(): Promise<void> {
      handle = await provider.start(storage, root);
      await handle.initialCatchUp;
      expect(handle.getHealth().state).toBe("healthy");
      await handle.stop();
      handle = null;
    }

    async function stored(): Promise<string[]> {
      return (await storage.query({ order: "asc" })).map(
        (event) => event.content,
      );
    }

    /** The first read, and the cursor of a waiter that has seen all of it. */
    async function firstRead(): Promise<string> {
      writeJsonl(path, records(THREE));
      await pass();
      expect(await stored()).toEqual(THREE.map(text));
      const seen = await waitForNewTurns(storage, {
        sources: [`fs:${path}`],
        since: "2026-01-01T00:00:00.000Z",
        timeout: 0,
      });
      expect(seen.turn_ids).toHaveLength(3);
      return seen.next_since;
    }

    async function handedToWaiter(since: string): Promise<string[]> {
      const woken = await waitForNewTurns(storage, {
        sources: [`fs:${path}`],
        since,
        timeout: 0,
      });
      const events = await storage.query({ order: "asc" });
      return woken.turn_ids.map(
        (id) => events.find((event) => event.id === id)!.content,
      );
    }

    beforeEach(() => {
      originalFsPaths = snapshotFsPaths();
      dir = tmpDir("echo-reread-");
      root = `${dir}/sessions/`;
      path = join(root, provider.file);
      mkdirSync(join(path, ".."), { recursive: true });
      storage = new SqliteStorage(join(dir, "context.db"));
      captured = captureStdout();
      (CAPTURED_SOURCES.fs_paths as unknown as string[]).push(`${dir}/`);
    });

    afterEach(async () => {
      if (handle !== null) await handle.stop();
      handle = null;
      storage.close();
      captured.restore();
      resetAllowlist();
      restoreFsPaths(originalFsPaths);
      rmSync(dir, { recursive: true, force: true });
    });

    it.fails("stores nothing and wakes no waiter when the file is only touched", async () => {
      const since = await firstRead();

      // A time before the file was created also moves its birth time back.
      const day = 24 * 60 * 60 * 1000;
      for (const offset of [60_000, -day, -2 * day, 120_000]) {
        const time = new Date(Date.now() + offset);
        utimesSync(path, time, time);
        await pass();
      }

      expect(await stored()).toEqual(THREE.map(text));
      expect(await handedToWaiter(since)).toEqual([]);
    });

    it.fails("stores nothing and wakes no waiter when the device number has changed since the checkpoint", async () => {
      const since = await firstRead();

      // What a reboot that renumbers the disk leaves behind: a checkpoint
      // whose file identity names another device.
      const checkpoint = (await storage.getCaptureCheckpoint({
        extractor: provider.namespace,
        resource: path,
      }))!;
      const source = checkpoint.state["jsonl_source"] as { identity: string };
      const [device, ...rest] = source.identity.split(":");
      await storage.upsertCaptureCheckpoint({
        ...checkpoint,
        state: {
          ...checkpoint.state,
          jsonl_source: {
            ...source,
            identity: [Number(device) + 4, ...rest].join(":"),
          },
        },
      });
      await pass();

      expect(await stored()).toEqual(THREE.map(text));
      expect(await handedToWaiter(since)).toEqual([]);
    });

    it("stores and hands over only the appended turn when the file is touched and grows", async () => {
      const since = await firstRead();
      const fourth = { question: "Q4", answer: "A4" };

      appendJsonl(path, provider.exchange(4, fourth));
      const later = new Date(Date.now() + 60_000);
      utimesSync(path, later, later);
      await pass();

      expect(await stored()).toEqual([...THREE, fourth].map(text));
      expect(await handedToWaiter(since)).toEqual([text(fourth)]);
    });

    it.fails("stores only the changed turn, and wakes no waiter, when an earlier turn is rewritten in place", async () => {
      const since = await firstRead();
      const corrected = { question: "Q2", answer: "B2" };

      writeJsonl(path, records([THREE[0]!, corrected, THREE[2]!]));
      await pass();

      expect((await stored()).sort()).toEqual(
        [...THREE, corrected].map(text).sort(),
      );
      expect(await handedToWaiter(since)).toEqual([]);
    });

    // A turn is known by where it ends. A rewrite that changes an earlier
    // turn's length moves the end of every later turn, so those are stored
    // once more; nothing tells them from new turns without reading the text
    // of everything stored for the file.
    it.fails("stores the changed turn and the turns moved by it, and wakes no waiter, when a rewrite changes an earlier turn's length", async () => {
      const since = await firstRead();
      const longer = { question: "Q2", answer: "a longer B2" };

      writeJsonl(path, records([THREE[0]!, longer, THREE[2]!]));
      await pass();

      expect((await stored()).sort()).toEqual(
        [...THREE, longer, THREE[2]!].map(text).sort(),
      );
      expect(await handedToWaiter(since)).toEqual([]);
    });

    it.fails("stores nothing when the file is replaced by an identical copy, one oversized record included", async () => {
      writeJsonl(
        path,
        records([
          THREE[0]!,
          { question: "Q2", answer: "z".repeat(MAX_JSONL_READ_BYTES + 1024) },
          THREE[2]!,
        ]),
      );
      await pass();
      const before = await storage.query({ order: "asc", limit: 500 });
      expect(
        before.some(
          (event) => event.metadata?.["capture_fragment"] !== undefined,
        ),
      ).toBe(true);

      const copy = `${path}.copy`;
      copyFileSync(path, copy);
      renameSync(copy, path);
      await pass();

      expect(captured.writes.join("")).toContain("jsonl_source_reset");
      expect(
        (await storage.query({ order: "asc", limit: 500 })).map(
          (event) => event.id,
        ),
      ).toEqual(before.map((event) => event.id));
    }, 20_000);

    it("stores every turn of an equal-size replacement with different content, and wakes no waiter", async () => {
      const since = await firstRead();
      const others: Exchange[] = [
        { question: "X1", answer: "Y1" },
        { question: "X2", answer: "Y2" },
        { question: "X3", answer: "Y3" },
      ];
      const replacement = `${path}.replacement`;
      writeJsonl(replacement, records(others));
      expect(readFileSync(replacement).length).toBe(readFileSync(path).length);
      renameSync(replacement, path);
      await pass();

      expect((await stored()).sort()).toEqual(
        [...THREE, ...others].map(text).sort(),
      );
      expect(await handedToWaiter(since)).toEqual([]);
    });
  },
);
