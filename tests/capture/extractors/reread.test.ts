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
import { startClaudeCodeExtractor } from "../../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../../src/capture/extractors/codex.js";
import {
  JSONL_QUIET_MS,
  MAX_JSONL_READ_BYTES,
  type ExtractorHandle,
} from "../../../src/capture/extractors/_shared.js";
import { waitForNewTurns } from "../../../src/mcp/tools/wait-for-new-turns.js";
import { SqliteStorage } from "../../../src/storage/sqlite.js";
import { appendJsonl, tmpDir, writeJsonl } from "../../fixtures/jsonl.js";
import { captureStdout } from "../../fixtures/stdout.js";
import { allEvents } from "../../fixtures/storage.js";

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
      return (await allEvents(storage, { order: "asc" })).map(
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
      const events = await allEvents(storage, { order: "asc" });
      return woken.turn_ids.map(
        (id) => events.find((event) => event.id === id)!.content,
      );
    }

    beforeEach(() => {
      dir = tmpDir("echo-reread-");
      root = `${dir}/sessions/`;
      path = join(root, provider.file);
      mkdirSync(join(path, ".."), { recursive: true });
      storage = new SqliteStorage(join(dir, "context.db"));
      captured = captureStdout();
    });

    afterEach(async () => {
      if (handle !== null) await handle.stop();
      handle = null;
      storage.close();
      captured.restore();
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
      const before = await allEvents(storage, { order: "asc" });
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
        (await allEvents(storage, { order: "asc" })).map((event) => event.id),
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

      const events = await allEvents(storage, { order: "asc" });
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

    // An event keeps every tool call of its turn and the files they name.
    it.runIf(provider === claudeCode)(
      "stores a running turn again, and wakes a waiter, when tool calls past its fiftieth were added before the file was replaced",
      async () => {
        const edit = (n: number): unknown => ({
          type: "assistant",
          sessionId: "s1",
          cwd: "/Users/x/proj",
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: `t${n}`,
                name: "Edit",
                input: { file_path: `/p/f${n}.ts`, old_string: "a", new_string: "b" },
              },
            ],
            stop_reason: "tool_use",
          },
          uuid: `e${n}`,
          timestamp: new Date(Date.parse(at(1, 2)) + n * 1_000).toISOString(),
        });
        const running = (edits: number): unknown[] => [
          provider.exchange(1, THREE[0]!)[0],
          ...Array.from({ length: edits }, (_, n) => edit(n)),
        ];
        const quiet = new Date(Date.now() - 2 * JSONL_QUIET_MS);
        writeJsonl(path, running(60));
        utimesSync(path, quiet, quiet);
        await pass();
        const toolCalls = (event: { metadata?: Record<string, unknown> }) =>
          (event.metadata?.["tool_calls"] as unknown[]).length;
        const first = await allEvents(storage, { order: "asc" });
        expect(first.map(toolCalls)).toEqual([60]);
        const since = first[0]!.timestamp;

        const replacement = `${path}.replacement`;
        writeJsonl(replacement, running(80));
        utimesSync(replacement, quiet, quiet);
        renameSync(replacement, path);
        await pass();

        const events = await allEvents(storage, { order: "asc" });
        expect(events.map(toolCalls).sort()).toEqual([60, 80]);
        expect(
          new Set(
            events.flatMap(
              (event) => event.metadata?.["files_referenced"] as string[],
            ),
          ).size,
        ).toBe(80);
        expect(await handedToWaiter(since)).toHaveLength(1);
      },
    );

    // Two quick identical prompts with identical replies. Claude Code gives
    // each turn its own id; these Codex records carry none.
    it("stores and hands over a turn appended after a re-read that repeats the last turn's words within a second", async () => {
      await firstRead();
      const copy = `${path}.copy`;
      copyFileSync(path, copy);
      renameSync(copy, path);
      await pass();
      expect(await stored()).toEqual(THREE.map(text));
      const since = (
        await waitForNewTurns(storage, {
          sources: [`fs:${path}`],
          since: "2026-01-01T00:00:00.000Z",
          timeout: 0,
        })
      ).next_since;

      const again = (
        provider.exchange(3, THREE[2]!) as Array<{
          timestamp: string;
          uuid?: string;
        }>
      ).map((record) => ({
        ...record,
        timestamp: new Date(Date.parse(record.timestamp) + 700).toISOString(),
        ...(record.uuid === undefined ? {} : { uuid: `${record.uuid}-again` }),
      }));
      appendJsonl(path, again);
      await pass();

      expect(await stored()).toEqual([...THREE, THREE[2]!].map(text));
      expect(await handedToWaiter(since)).toEqual([text(THREE[2]!)]);

      copyFileSync(path, copy);
      renameSync(copy, path);
      await pass();
      expect(await stored()).toHaveLength(4);
    });

    // A process killed after the checkpoint that starts a re-read: from then
    // on nothing it writes reaches the database.
    async function killedAfterCheckpoint(nth: number): Promise<void> {
      const upsert = storage.upsertCaptureCheckpoint.bind(storage);
      const append = storage.append.bind(storage);
      let checkpoints = 0;
      const dead = (): never => {
        throw new Error("killed");
      };
      storage.upsertCaptureCheckpoint = async (checkpoint) => {
        if (checkpoints >= nth) dead();
        checkpoints += 1;
        return upsert(checkpoint);
      };
      storage.append = async (event, options) => {
        if (checkpoints >= nth) dead();
        return append(event, options);
      };
      handle = await provider.start(storage, root);
      await handle.initialCatchUp.catch(() => undefined);
      await handle.stop();
      handle = null;
      storage.upsertCaptureCheckpoint = upsert;
      storage.append = append;
      expect(checkpoints).toBe(nth);
    }

    it.each([1, 2, 3])(
      "stores nothing when a re-read of turns without ids at one timestamp is killed after checkpoint %i",
      async (nth) => {
        const flat = (
          records(THREE) as Array<{ timestamp: string; uuid?: string }>
        ).map((record) => ({
          ...Object.fromEntries(
            Object.entries(record).filter(([key]) => key !== "uuid"),
          ),
          timestamp: "2026-05-01T10:01:00.000Z",
        }));
        writeJsonl(path, flat);
        await pass();
        const before = await allEvents(storage, { order: "asc" });
        expect(before).toHaveLength(3);
        const since = before.at(-1)!.timestamp;

        const copy = `${path}.copy`;
        copyFileSync(path, copy);
        renameSync(copy, path);
        await killedAfterCheckpoint(nth);
        await pass();

        expect(
          (await allEvents(storage, { order: "asc" })).map((event) => event.id),
        ).toEqual(before.map((event) => event.id));
        expect(await handedToWaiter(since)).toEqual([]);
      },
    );

    it("stores a changed early turn at its own time, and wakes no waiter, when the re-read is killed after its first checkpoint", async () => {
      const since = await firstRead();
      const corrected = { question: "Q2", answer: "a longer B2" };

      writeJsonl(path, records([THREE[0]!, corrected, THREE[2]!]));
      await killedAfterCheckpoint(1);
      await pass();

      expect((await stored()).sort()).toEqual(
        [...THREE, corrected].map(text).sort(),
      );
      expect(await handedToWaiter(since)).toEqual([]);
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
      const before = await allEvents(storage, { order: "asc" });
      expect(before).toHaveLength(7);
      const since = before.at(-1)!.timestamp;

      await pass();

      expect(captured.writes.join("")).toContain("jsonl_source_reset");
      expect(
        (await allEvents(storage, { order: "asc" })).map((event) => event.id),
      ).toEqual(before.map((event) => event.id));
      expect(await handedToWaiter(since)).toEqual([]);
    });

    // The whole turn does not say what either stored segment says, and
    // nothing short of re-deriving the segments would tell that it is theirs.
    it.runIf(provider === claudeCode)(
      "stores a turn once more, whole, when it was first stored in two segments split by a quiet minute",
      async () => {
      const turn = provider.exchange(1, {
        question: "Q1",
        answer: "A1",
        tool: { command: "sleep 90", output: "slept" },
      });
      const opening = provider.header().length + 2;
      const all = [...provider.header(), ...turn];
      writeJsonl(path, all.slice(0, opening));
      const quiet = new Date(Date.now() - 2 * JSONL_QUIET_MS);
      utimesSync(path, quiet, quiet);
      await pass();
      appendJsonl(path, all.slice(opening));
      await pass();
      expect(await stored()).toHaveLength(2);
      const since = (await storage.query({ order: "desc", limit: 1 })).events[0]!
        .timestamp;

      for (let copies = 0; copies < 2; copies += 1) {
        const copy = `${path}.copy`;
        copyFileSync(path, copy);
        renameSync(copy, path);
        await pass();
        expect(await stored()).toHaveLength(3);
      }
      expect(await handedToWaiter(since)).toEqual([]);
      },
    );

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
        (await allEvents(storage, { since: at(4, 0), order: "asc" })).map(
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
      const before = await allEvents(storage, { order: "asc", limit: 500 });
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
        (await allEvents(storage, { order: "asc", limit: 500 })).map(
          (event) => event.id,
        ),
      ).toEqual(before.map((event) => event.id));
    }, 20_000);

    // Builds before this one stored a tool output as its first 4,000
    // characters. The whole output is more complete evidence of the turn.
    it("stores a turn once more, whole, when an older build stored its tool output cut short", async () => {
      const output = "o".repeat(6_000);
      const withTool = THREE.map((exchange, index) =>
        index === 1 ? { ...exchange, tool: { command: "ls", output } } : exchange,
      );
      writeJsonl(path, records(withTool));
      await pass();
      const first = await allEvents(storage, { order: "asc" });
      expect(first.map((event) => event.content)).toEqual(THREE.map(text));
      const metadata = first[1]!.metadata!;
      const [call] = metadata["tool_calls"] as Array<Record<string, unknown>>;
      expect(call!["output"]).toBe(output);
      const raw = new Database(join(dir, "context.db"));
      raw.prepare("UPDATE events SET metadata = ? WHERE id = ?").run(
        JSON.stringify({
          ...metadata,
          tool_calls: [
            {
              ...call,
              output: `${output.slice(0, 4_000)}\n[…truncated; 2000 chars dropped]`,
              output_truncated: true,
            },
          ],
        }),
        first[1]!.id,
      );
      raw.close();
      const since = first.at(-1)!.timestamp;

      const later = new Date(Date.now() + 60_000);
      utimesSync(path, later, later);
      await pass();
      expect(await stored()).toHaveLength(3);

      for (let copies = 0; copies < 2; copies += 1) {
        const copy = `${path}.copy`;
        copyFileSync(path, copy);
        renameSync(copy, path);
        await pass();
        const events = await allEvents(storage, { order: "asc" });
        expect(events.map((event) => event.content).sort()).toEqual(
          [...THREE, THREE[1]!].map(text).sort(),
        );
        expect(
          events
            .filter((event) => event.content === text(THREE[1]!))
            .map(
              (event) =>
                (event.metadata!["tool_calls"] as Array<{ output: string }>)[0]!
                  .output.length,
            )
            .sort(),
        ).toEqual([4_000 + "\n[…truncated; 2000 chars dropped]".length, 6_000].sort());
      }
      expect(await handedToWaiter(since)).toEqual([]);
    });

    // A quote takes two bytes in the session file and four in a stored
    // event, so these records fit the read window and their event does not
    // fit storage. How much is cut depends on the event's other metadata,
    // which differs between the first read and a re-read. Codex stores tool
    // arguments as its file holds them, so only Claude Code's grow.
    it.runIf(provider === claudeCode)("stores a turn shortened to fit storage once, however often the file is read again", async () => {
      const heavy = {
        ...THREE[1]!,
        tool: { command: '"'.repeat(1_500_000), output: "o".repeat(700_000) },
      };
      writeJsonl(path, records([THREE[0]!, heavy, THREE[2]!]));
      await pass();
      const before = await allEvents(storage, { order: "asc" });
      expect(before.map((event) => event.content)).toEqual(THREE.map(text));
      const shortened = before[1]!.metadata!;
      const [call] = shortened["tool_calls"] as Array<{
        args: string;
        output: string;
      }>;
      expect(call!.args).toMatch(/\n\[…truncated; \d+ chars dropped\]$/);
      expect(call!.output).toBe(heavy.tool.output);
      expect(shortened["unshortened_digest"]).toEqual(expect.any(String));
      expect(before[0]!.metadata).not.toHaveProperty("unshortened_digest");
      const since = before.at(-1)!.timestamp;

      const later = new Date(Date.now() + 60_000);
      utimesSync(path, later, later);
      await pass();
      for (let copies = 0; copies < 2; copies += 1) {
        const copy = `${path}.copy`;
        copyFileSync(path, copy);
        renameSync(copy, path);
        await pass();
      }

      expect(captured.writes.join("")).toContain("jsonl_source_reset");
      expect(
        (await allEvents(storage, { order: "asc" })).map((event) => event.id),
      ).toEqual(before.map((event) => event.id));
      expect(await handedToWaiter(since)).toEqual([]);
    }, 30_000);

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

// A Codex fork's file starts with its parent's history, every line of it
// stamped with the fork time. Codex later rewrote such files in place without
// that history.
describe("Codex: a fork is rewritten in place without its copied history", () => {
  const CHILD = "019de2b0-6551-7682-a51b-2affaa0a7bbf";
  const PARENT = "019de2a0-0000-7000-8000-000000000001";
  const FORK = "2026-05-01T10:30:00.000Z";
  const turnId = (group: string, n: number): string =>
    `019de2${group}-${String(n).padStart(4, "0")}-7000-8000-000000000001`;

  const turn = (id: string, question: string, answer: string): unknown[] => {
    const tagged = { internal_chat_message_metadata_passthrough: { turn_id: id } };
    return [
      {
        timestamp: FORK,
        type: "event_msg",
        payload: { type: "task_started", turn_id: id },
      },
      {
        timestamp: FORK,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: question }],
          ...tagged,
        },
      },
      {
        timestamp: FORK,
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: answer }],
          ...tagged,
        },
      },
      {
        timestamp: FORK,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: id },
      },
    ];
  };
  const header = (historyMode: string): unknown => ({
    timestamp: FORK,
    type: "session_meta",
    payload: {
      id: CHILD,
      session_id: PARENT,
      forked_from_id: PARENT,
      parent_thread_id: PARENT,
      cwd: "/Users/x/proj",
      timestamp: FORK,
      history_mode: historyMode,
    },
  });
  const copiedHistory = (turns: number): unknown[] => [
    {
      timestamp: FORK,
      type: "session_meta",
      payload: {
        id: PARENT,
        cwd: "/Users/x/proj",
        timestamp: "2026-05-01T09:00:00.000Z",
        history_mode: "legacy",
      },
    },
    ...Array.from({ length: turns }, (_, n) =>
      turn(turnId("a1", n), `PQ${n}`, `PA${n}`),
    ).flat(),
  ];
  const ownTurns = (group: string): unknown[] =>
    [1, 2, 3].flatMap((n) => turn(turnId(group, n), `Q${n}`, `A${n}`));

  let dir: string;
  let root: string;
  let path: string;
  let storage: SqliteStorage;
  let captured: ReturnType<typeof captureStdout>;
  let largestPage: number;

  async function pass(): Promise<void> {
    const handle = await codex.start(storage, root);
    await handle.initialCatchUp;
    expect(handle.getHealth().state).toBe("healthy");
    await handle.stop();
  }

  const ids = async (): Promise<string[]> =>
    (await allEvents(storage, { order: "asc" })).map((event) => event.id);

  /** Rewrite the file as Codex did: same inode, same modification time. */
  function rewriteInPlace(records: unknown[]): void {
    const { atime, mtime, ino } = statSync(path);
    writeJsonl(path, records);
    utimesSync(path, atime, mtime);
    expect(statSync(path).ino).toBe(ino);
  }

  beforeEach(() => {
    dir = tmpDir("echo-reread-fork-");
    root = `${dir}/sessions/`;
    path = join(root, codex.file);
    mkdirSync(join(path, ".."), { recursive: true });
    largestPage = 0;
    storage = new SqliteStorage(join(dir, "context.db"), {
      onSelectPage: (page) => {
        if (page.operation === "query" && page.phase === "payload") {
          largestPage = Math.max(largestPage, page.rows);
        }
      },
    });
    captured = captureStdout();
  });

  afterEach(() => {
    storage.close();
    captured.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores nothing for a fork with two thousand copied turns at one timestamp, reading what is stored a few events at a time", async () => {
    const copied = 2_000;
    writeJsonl(path, [
      header("legacy"),
      ...copiedHistory(copied),
      ...ownTurns("b2"),
    ]);
    await pass();
    const before = await ids();
    expect(before).toHaveLength(copied + 3);
    const lastStored = (await storage.query({ order: "desc", limit: 1 })).events[0]!;
    // Every line carries the fork time, so the stored times run on from it
    // one millisecond apart: the last is two seconds past its turn's own.
    expect(Date.parse(lastStored.timestamp) - Date.parse(FORK)).toBe(copied + 2);

    largestPage = 0;
    rewriteInPlace([header("paginated"), ...ownTurns("b2")]);
    await pass();

    expect(captured.writes.join("")).toContain("jsonl_source_reset");
    expect(largestPage).toBeGreaterThan(0);
    expect(largestPage).toBeLessThanOrEqual(8);
    expect(await ids()).toEqual(before);
    const woken = await waitForNewTurns(storage, {
      sources: [`fs:${path}`],
      since: lastStored.timestamp,
      timeout: 0,
    });
    expect(woken.turn_ids).toEqual([]);

    // The whole fork put back on a new inode: every copied turn is met again.
    const copy = `${path}.copy`;
    writeJsonl(copy, [
      header("legacy"),
      ...copiedHistory(copied),
      ...ownTurns("b2"),
    ]);
    renameSync(copy, path);
    await pass();
    expect(await ids()).toEqual(before);
  }, 120_000);

  // Both sides carry a turn id, so the ids decide: these are other turns to
  // a re-read, stored at their own times, which no waiter is past.
  it("stores the surviving turns once more, and wakes no waiter, when the rewritten file gives them other turn ids", async () => {
    writeJsonl(path, [header("legacy"), ...copiedHistory(8), ...ownTurns("b2")]);
    await pass();
    const before = await ids();
    expect(before).toHaveLength(11);
    const since = (await storage.query({ order: "desc", limit: 1 })).events[0]!
      .timestamp;

    rewriteInPlace([header("paginated"), ...ownTurns("c3")]);
    await pass();

    expect(captured.writes.join("")).toContain("jsonl_source_reset");
    const after = await allEvents(storage, { order: "asc" });
    expect(after).toHaveLength(14);
    expect(
      after
        .filter((event) => !before.includes(event.id))
        .map((event) => event.content),
    ).toEqual([1, 2, 3].map((n) => `USER: Q${n}\n\nASSISTANT: A${n}`));
    const woken = await waitForNewTurns(storage, {
      sources: [`fs:${path}`],
      since,
      timeout: 0,
    });
    expect(woken.turn_ids).toEqual([]);

    const copy = `${path}.copy`;
    writeJsonl(copy, [header("paginated"), ...ownTurns("c3")]);
    renameSync(copy, path);
    await pass();
    expect(await ids()).toHaveLength(14);
  });
});

describe("Codex: a session stored before its git remote was scrubbed", () => {
  let dir: string;
  let handle: ExtractorHandle | null = null;
  let storage: SqliteStorage | null = null;
  let captured: ReturnType<typeof captureStdout> | null = null;

  afterEach(async () => {
    if (handle !== null) await handle.stop();
    handle = null;
    storage?.close();
    captured?.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores nothing again when the stored remote differs only by the credential in it", async () => {
    dir = tmpDir("echo-reread-remote-");
    const root = `${dir}/sessions/`;
    const path = join(root, codex.file);
    mkdirSync(join(path, ".."), { recursive: true });
    storage = new SqliteStorage(join(dir, "context.db"));
    captured = captureStdout();
    const remote = "https://user:token@example.com/x/proj.git";
    const [meta] = codex.header() as [{ payload: Record<string, unknown> }];
    const records = [
      { ...meta, payload: { ...meta.payload, git: { repository_url: remote } } },
      ...THREE.flatMap((exchange, index) => codex.exchange(index + 1, exchange)),
    ];
    const pass = async (): Promise<void> => {
      handle = await codex.start(storage!, root);
      await handle.initialCatchUp;
      await handle.stop();
      handle = null;
    };
    writeJsonl(path, records);
    await pass();
    const first = await allEvents(storage, { order: "asc" });
    expect(first.map((event) => event.metadata?.["git"])).toEqual(
      THREE.map(() => ({ origin_url: "https://example.com/x/proj.git" })),
    );
    // As an earlier version stored them: the remote as the file gives it.
    const raw = new Database(join(dir, "context.db"));
    for (const event of first) {
      raw
        .prepare("UPDATE events SET metadata = ? WHERE id = ?")
        .run(
          JSON.stringify({ ...event.metadata, git: { origin_url: remote } }),
          event.id,
        );
    }
    raw.close();

    // Replaced by a copy: every turn is read again.
    const copy = `${path}.copy`;
    writeJsonl(copy, records);
    renameSync(copy, path);
    await pass();

    expect(captured.writes.join("")).toContain("jsonl_source_reset");
    expect(await allEvents(storage, { order: "asc" })).toHaveLength(3);
  });
});
