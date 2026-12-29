import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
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
  /** A tool call the assistant makes before it answers. */
  tool?: { command: string; output: string };
}

interface Provider {
  name: string;
  /** The extractor's capture-checkpoint namespace. */
  namespace: string;
  /** Path of the session file under the provider's root. */
  file: string;
  /** Records that open the file before any exchange. */
  header: (historyMode?: string) => unknown[];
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
  exchange: (n, { question, answer, tool }) => [
    {
      type: "user",
      sessionId: "s1",
      cwd: "/Users/x/proj",
      message: { role: "user", content: question },
      uuid: `u${n}`,
      timestamp: at(n, 1),
    },
    ...(tool === undefined
      ? []
      : [
          {
            type: "assistant",
            sessionId: "s1",
            cwd: "/Users/x/proj",
            message: {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: `t${n}`,
                  name: "Bash",
                  input: { command: tool.command },
                },
              ],
              stop_reason: "tool_use",
            },
            uuid: `c${n}`,
            timestamp: at(n, 1),
          },
          {
            type: "user",
            sessionId: "s1",
            cwd: "/Users/x/proj",
            message: {
              role: "user",
              content: [
                {
                  type: "tool_result",
                  tool_use_id: `t${n}`,
                  content: tool.output,
                },
              ],
            },
            uuid: `r${n}`,
            timestamp: at(n, 1),
          },
        ]),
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
  header: (historyMode) => [
    {
      timestamp: "2026-05-01T10:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "019de2b0-6551-7682-a51b-2affaa0a7bbf",
        cwd: "/Users/x/proj",
        ...(historyMode === undefined ? {} : { history_mode: historyMode }),
      },
    },
  ],
  exchange: (n, { question, answer, tool }) => [
    {
      timestamp: at(n, 1),
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: question }],
      },
    },
    ...(tool === undefined
      ? []
      : [
          {
            timestamp: at(n, 1),
            type: "response_item",
            payload: {
              type: "function_call",
              name: "shell",
              arguments: JSON.stringify({ command: tool.command }),
              call_id: `c${n}`,
            },
          },
          {
            timestamp: at(n, 1),
            type: "response_item",
            payload: {
              type: "function_call_output",
              call_id: `c${n}`,
              output: tool.output,
            },
          },
        ]),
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

    const records = (
      exchanges: Exchange[],
      historyMode?: string,
    ): unknown[] => [
      ...provider.header(historyMode),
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

    it("stores nothing and wakes no waiter when the file is only touched", async () => {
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

    it("stores nothing and wakes no waiter when the device number has changed since the checkpoint", async () => {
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

    it("stores only the changed turn, and wakes no waiter, when an earlier turn is rewritten in place", async () => {
      const since = await firstRead();
      const corrected = { question: "Q2", answer: "B2" };

      writeJsonl(path, records([THREE[0]!, corrected, THREE[2]!]));
      await pass();

      expect((await stored()).sort()).toEqual(
        [...THREE, corrected].map(text).sort(),
      );
      expect(await handedToWaiter(since)).toEqual([]);
    });

    it("stores only the changed turn, and wakes no waiter, when a rewrite changes an earlier turn's length", async () => {
      const since = await firstRead();
      const longer = { question: "Q2", answer: "a longer B2" };

      writeJsonl(path, records([THREE[0]!, longer, THREE[2]!]));
      await pass();

      expect((await stored()).sort()).toEqual(
        [...THREE, longer].map(text).sort(),
      );
      expect(await handedToWaiter(since)).toEqual([]);
    });

    // What Codex did to its old session files: the header changed, the file
    // lost its early turns, and the inode and modification time were kept.
    it("stores nothing and wakes no waiter when the file is rewritten in place without its early turns", async () => {
      writeJsonl(path, records(THREE, "legacy"));
      await pass();
      const before = await storage.query({ order: "asc" });
      expect(before.map((event) => event.content)).toEqual(THREE.map(text));
      const since = (
        await waitForNewTurns(storage, {
          sources: [`fs:${path}`],
          since: "2026-01-01T00:00:00.000Z",
          timeout: 0,
        })
      ).next_since;

      const { atime, mtime } = statSync(path);
      writeJsonl(path, [
        ...provider.header("paginated"),
        ...provider.exchange(2, THREE[1]!),
        ...provider.exchange(3, THREE[2]!),
      ]);
      utimesSync(path, atime, mtime);
      await pass();

      expect(captured.writes.join("")).toContain("jsonl_source_reset");
      expect(
        (await storage.query({ order: "asc" })).map((event) => event.id),
      ).toEqual(before.map((event) => event.id));
      expect(await handedToWaiter(since)).toEqual([]);
    });

    it("stores a turn again when only its tool output changed, at the same length", async () => {
      const withTools = THREE.map((exchange, index) => ({
        ...exchange,
        tool: { command: `ls ${index}`, output: `out${index}` },
      }));
      writeJsonl(path, records(withTools));
      await pass();
      expect(await stored()).toEqual(THREE.map(text));

      const changed = withTools.map((exchange, index) =>
        index === 1
          ? { ...exchange, tool: { command: "ls 1", output: "OUT9" } }
          : exchange,
      );
      const replacement = `${path}.replacement`;
      writeJsonl(replacement, records(changed));
      expect(readFileSync(replacement).length).toBe(readFileSync(path).length);
      renameSync(replacement, path);
      await pass();

      const events = await storage.query({ order: "asc" });
      expect(events.map((event) => event.content).sort()).toEqual(
        [...THREE, THREE[1]!].map(text).sort(),
      );
      expect(
        events.filter((event) =>
          JSON.stringify(event.metadata?.["tool_calls"]).includes("OUT9"),
        ),
      ).toHaveLength(1);
    });

    it("stores and hands over a turn appended after a re-read, even one that repeats an earlier turn's words", async () => {
      await firstRead();
      const copy = `${path}.copy`;
      copyFileSync(path, copy);
      renameSync(copy, path);
      await pass();
      expect(captured.writes.join("")).toContain("jsonl_source_reset");
      expect(await stored()).toEqual(THREE.map(text));
      const since = (
        await waitForNewTurns(storage, {
          sources: [`fs:${path}`],
          since: "2026-01-01T00:00:00.000Z",
          timeout: 0,
        })
      ).next_since;

      appendJsonl(path, provider.exchange(4, THREE[0]!));
      await pass();

      expect(await stored()).toEqual([...THREE, THREE[0]!].map(text));
      expect(await handedToWaiter(since)).toEqual([text(THREE[0]!)]);
    });

    // State written by the installed 0.1.0-beta.11: a file it read, re-read
    // after a replacement, and then saw grow, so its last turn is stored
    // under a re-read key only. tests/fixtures/beta11-reread-state.json is
    // that database's rows and checkpoint with the file's path taken out.
    it("stores nothing when a file that beta.11 re-read and then extended is replaced by an identical copy", async () => {
      const fixture = (
        JSON.parse(
          readFileSync(
            new URL("../../fixtures/beta11-reread-state.json", import.meta.url),
            "utf8",
          ).replaceAll("<SESSION_FILE>", path),
        ) as Record<
          string,
          {
            file: string;
            events: Array<{
              id: string;
              timestamp: string;
              content: string;
              metadata: Record<string, unknown>;
            }>;
            checkpoint: Record<string, unknown> & {
              state: Record<string, unknown>;
            };
          }
        >
      )[provider.namespace]!;
      writeFileSync(path, fixture.file);
      for (const event of fixture.events) {
        await storage.append(
          {
            source: `fs:${path}`,
            timestamp: event.timestamp,
            content: event.content,
            metadata: event.metadata,
          },
          { dedupeKey: `beta11:${event.id}` },
        );
      }
      await storage.upsertCaptureCheckpoint({
        ...fixture.checkpoint,
        extractor: provider.namespace,
        resource: path,
        updated_at: new Date().toISOString(),
      });
      const before = await storage.query({ order: "asc" });
      expect(before).toHaveLength(7);
      const since = before.at(-1)!.timestamp;

      await pass();

      expect(captured.writes.join("")).toContain("jsonl_source_reset");
      expect(
        (await storage.query({ order: "asc" })).map((event) => event.id),
      ).toEqual(before.map((event) => event.id));
      expect(await handedToWaiter(since)).toEqual([]);
    });

    it("still reads a replaced file when one of its stored events is too large to read back", async () => {
      await firstRead();
      const raw = new Database(join(dir, "context.db"));
      raw
        .prepare("UPDATE events SET content = ? WHERE content = ?")
        .run("x".repeat(5 * 1024 * 1024), text(THREE[1]!));
      raw.close();
      const fourth = { question: "Q4", answer: "A4" };

      const copy = `${path}.copy`;
      copyFileSync(path, copy);
      renameSync(copy, path);
      appendJsonl(path, provider.exchange(4, fourth));
      await pass();

      expect(
        (await storage.query({ since: at(4, 0), order: "asc" })).map(
          (event) => event.content,
        ),
      ).toEqual([text(fourth)]);
    });

    it("stores nothing when the file is replaced by an identical copy, one oversized record included", async () => {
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
