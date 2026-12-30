import { rmSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeJsonlTurn } from "../../../src/capture/extractors/_shared.js";
import { createExtractorFilesystemPolicy } from "../../../src/capture/pipeline.js";
import { normalizePathLikeSource } from "../../../src/storage/source-match.js";
import { SqliteStorage } from "../../../src/storage/sqlite.js";
import { tmpDir } from "../../fixtures/jsonl.js";
import { captureStdout } from "../../fixtures/stdout.js";

const SOURCE = "fs:/sessions/proj/sess.jsonl";
const AT = "2026-05-01T10:01:00.000Z";
const later = (ms: number): string =>
  new Date(Date.parse(AT) + ms).toISOString();

/** Every metadata field either extractor stores, with a value and another
 *  value the same field could hold. */
const FIELDS: Record<string, [unknown, unknown]> = {
  // Claude Code and Codex
  session_id: ["sess", "other"],
  source_app: ["claude_code", "codex"],
  turn_index: [4, 9],
  mtime: [1_700_000_000_000, 1_700_000_999_000],
  byte_offset: [4_096, 512],
  source_generation: [1, 2],
  logical_turn_id: ["turn-1", "turn-2"],
  occurred_at: [AT, later(-5_000)],
  observed_at: [AT, later(5_000)],
  observation_kind: ["original", "inherited"],
  initiator: ["user", "agent"],
  had_tool_use: [true, false],
  repo_root: ["/Users/x/proj", "/Users/x/other"],
  canonical_root: ["/Users/x/proj", "/Users/x/main"],
  project_key: ["key-1", "key-2"],
  files_referenced: [["/p/a.ts"], ["/p/a.ts", "/p/b.ts"]],
  tool_calls: [
    [{ name: "Bash", call_id: "c1", args: '{"command":"ls"}', output: "a" }],
    [{ name: "Bash", call_id: "c1", args: '{"command":"ls"}', output: "b" }],
  ],
  tool_call_total: [60, 80],
  tool_calls_truncated: [true, false],
  thinking: ["first thought", "second thought"],
  git_state: [
    { captured_at: AT, fresh: false, branch: "main" },
    { captured_at: later(60_000), fresh: true, branch: "main", head_sha: "abc" },
  ],
  parts_after: [1, 2],
  thread_id: ["thread-1", "thread-2"],
  root_thread_id: ["root-1", "root-2"],
  thread_kind: ["root", "subagent"],
  // Claude Code
  project: ["proj", "other-proj"],
  agent_id: ["agent-1", "agent-2"],
  permission_mode: ["default", "auto"],
  cli_version: ["2.1.119", "2.1.120"],
  model: ["model-a", "model-b"],
  branch: ["main", "feature"],
  // Codex
  cwd: ["/Users/x/proj", "/Users/x/other"],
  git: [{ sha: "abc", branch: "main" }, { sha: "def", branch: "main" }],
  codex: [
    { model: "m1", history_mode: "legacy" },
    { model: "m2", history_mode: "paginated" },
  ],
  parent_thread_id: ["parent-1", "parent-2"],
  forked_from_id: ["parent-1", "parent-2"],
  agent_path: ["/root/a", "/root/b"],
  agent_depth: [1, 2],
  agent_nickname: ["Ada", "Bo"],
  history_mode: ["legacy", "paginated"],
};

/** The fields a re-read does not compare. Any other field, and any field
 *  added later, stores the turn again when it alone changes. */
const NOT_COMPARED = [
  "turn_index",
  "byte_offset",
  "mtime",
  "source_generation",
  "project",
  "session_id",
  "git_state",
  "branch",
  "canonical_root",
  "project_key",
  "occurred_at",
  "observed_at",
  "history_mode",
  "codex",
  "observation_kind",
  "source_app",
  "tool_call_total",
  "tool_calls_truncated",
];

const WHOLE = Object.fromEntries(
  Object.entries(FIELDS).map(([field, [value]]) => [field, value]),
);

interface Turn {
  timestamp?: string;
  content?: string;
  metadata?: Record<string, unknown>;
}

describe("a re-read asks whether a turn is already stored", () => {
  let dir: string;
  let storage: SqliteStorage;
  let captured: ReturnType<typeof captureStdout>;
  const policy = createExtractorFilesystemPolicy({ roots: ["/sessions/"] });

  /** Store one turn and return the time the file's next event must follow. */
  async function read(
    generation: number,
    turn: Turn,
    previousTimestamp?: string,
  ): Promise<string | undefined> {
    const metadata = turn.metadata ?? WHOLE;
    const { result, timestamp } = await storeJsonlTurn({
      extractor: "claude-code",
      position: [SOURCE, "sess", Number(metadata["byte_offset"] ?? 0)],
      generation,
      candidate: {
        source: SOURCE,
        timestamp: turn.timestamp ?? AT,
        content: turn.content ?? "USER: continue\n\nASSISTANT: done",
        metadata,
      },
      previousTimestamp,
      storage,
      policy,
    });
    expect(result.accepted).toBe(true);
    return timestamp;
  }
  const firstRead = (turn: Turn = {}, previous?: string) =>
    read(0, turn, previous);
  const reread = (turn: Turn = {}, previous?: string, generation = 1) =>
    read(generation, turn, previous);
  const without = (field: string): Record<string, unknown> =>
    Object.fromEntries(Object.entries(WHOLE).filter(([key]) => key !== field));
  const rows = async (): Promise<number> => storage.count();

  beforeEach(() => {
    dir = tmpDir("echo-same-turn-");
    storage = new SqliteStorage(join(dir, "context.db"));
    captured = captureStdout();
  });

  afterEach(() => {
    storage.close();
    captured.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("stores nothing for the same turn read again", async () => {
    await firstRead();
    await reread();
    expect(await rows()).toBe(1);
  });

  it("stores a turn again when its text changed", async () => {
    await firstRead();
    await reread({ content: "USER: continue\n\nASSISTANT: done." });
    expect(await rows()).toBe(2);
  });

  describe.each(
    Object.keys(FIELDS).filter(
      (field) => field !== "logical_turn_id" && !NOT_COMPARED.includes(field),
    ),
  )("%s is compared", (field) => {
    it("stores the turn again when it alone changed", async () => {
      await firstRead();
      await reread({ metadata: { ...WHOLE, [field]: FIELDS[field]![1] } });
      expect(await rows()).toBe(2);
    });

    it("stores the turn again when it alone is gone", async () => {
      await firstRead();
      await reread({ metadata: without(field) });
      expect(await rows()).toBe(2);
    });

    it("stores the turn again when it alone is new", async () => {
      await firstRead({ metadata: without(field) });
      await reread();
      expect(await rows()).toBe(2);
    });
  });

  it("stores the turn again when a field no one has named changed", async () => {
    await firstRead({ metadata: { ...WHOLE, added_later: 1 } });
    await reread({ metadata: { ...WHOLE, added_later: 2 } });
    expect(await rows()).toBe(2);
  });

  it.each(NOT_COMPARED)(
    "stores nothing when only %s differs",
    async (field) => {
      await firstRead();
      await reread({ metadata: { ...WHOLE, [field]: FIELDS[field]![1] } });
      await reread({ metadata: without(field) });
      expect(await rows()).toBe(1);
    },
  );

  it("compares what a field holds, not the order it was written in", async () => {
    await firstRead();
    const reversed = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reversed)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, inner]) => [key, reversed(inner)]),
            )
          : value;
    await reread({ metadata: reversed(WHOLE) as Record<string, unknown> });
    expect(await rows()).toBe(1);
  });

  it("lets other work run between the pages of a file's stored events", async () => {
    let previous: string | undefined;
    for (let n = 0; n < 40; n += 1) {
      previous = await firstRead(
        {
          content: `USER: Q${n}\n\nASSISTANT: A${n}`,
          timestamp: later(n * 1_000),
          metadata: { ...WHOLE, byte_offset: n, logical_turn_id: `turn-${n}` },
        },
        previous,
      );
    }
    let turns = 0;
    let watching = true;
    const watch = (): void => {
      if (!watching) return;
      turns += 1;
      setImmediate(watch);
    };
    setImmediate(watch);
    await reread();
    watching = false;
    // Forty events are read eight at a time.
    expect(turns).toBeGreaterThanOrEqual(4);
    expect(await rows()).toBe(41);
  });

  it("stores a turn, new or not, when its file has more stored events than are kept in mind", async () => {
    const kept = 100_000;
    const fill = new Database(join(dir, "context.db"));
    const insert = fill.prepare(
      "INSERT INTO events (id, source, source_key, timestamp, content, metadata) VALUES (?, ?, ?, ?, ?, '{}')",
    );
    fill.transaction(() => {
      for (let n = 0; n < kept; n += 1) {
        insert.run(
          `filler-${n}`,
          SOURCE,
          normalizePathLikeSource(SOURCE),
          new Date(Date.parse(AT) - 3_600_000 - n).toISOString(),
          `USER: old ${n}\n\nASSISTANT: old`,
        );
      }
    })();
    fill.close();
    await firstRead();
    expect(await rows()).toBe(kept + 1);

    await reread();
    await reread({
      content: "USER: something new\n\nASSISTANT: done",
      timestamp: later(60_000),
      metadata: { ...WHOLE, logical_turn_id: "turn-2" },
    });
    expect(await rows()).toBe(kept + 3);
    // Said once for the file, with counts and no content.
    const said = captured.writes
      .join("")
      .split("\n")
      .filter((line) => line.includes("stored_turns_not_all_remembered"));
    expect(said).toHaveLength(1);
    expect(JSON.parse(said[0]!).payload).toEqual({
      path: SOURCE.slice("fs:".length),
      remembered: kept,
      not_remembered: 1,
    });
  }, 120_000);

  describe("both the turn and the stored event carry a turn id", () => {
    it("stores a turn with its own id that repeats another turn's words within a second", async () => {
      const previous = await firstRead();
      await reread({}, undefined);
      await reread(
        { timestamp: later(700), metadata: { ...WHOLE, logical_turn_id: "turn-2" } },
        previous,
      );
      expect(await rows()).toBe(2);
    });

    it("stores a turn with another id even at the very same time", async () => {
      await firstRead();
      await reread({ metadata: { ...WHOLE, logical_turn_id: "turn-2" } });
      expect(await rows()).toBe(2);
    });

    it("stores nothing for the same id and words at another time", async () => {
      await firstRead();
      await reread({ timestamp: later(3_600_000) });
      await reread({ timestamp: later(-3_600_000) });
      expect(await rows()).toBe(1);
    });
  });

  describe("a turn id is missing on one side", () => {
    const bare = without("logical_turn_id");
    /** The same turn's words again, further down the file. */
    const further = { ...bare, byte_offset: 8_192 };

    it.each([
      ["the stored event", bare, WHOLE],
      ["both", bare, bare],
    ])("stores nothing when %s has no id and the times agree", async (_, stored, turn) => {
      await firstRead({ metadata: stored });
      await reread({ metadata: turn });
      expect(await rows()).toBe(1);
    });

    // Time stands in only for a stored event without an id. One that has an
    // id is its own turn's, which finds it by the id.
    it("stores a turn without an id when the only stored event has one, even at the same time", async () => {
      await firstRead();
      await reread({ metadata: bare });
      expect(await rows()).toBe(2);
    });

    it("stores a turn without an id that repeats, within a second, the words of a turn that has one", async () => {
      const previous = await firstRead();
      await reread();
      await reread({ metadata: further, timestamp: later(700) }, previous);
      expect(await rows()).toBe(2);
    });

    it.each([
      ["the stored event", 1_001, bare, WHOLE],
      ["the stored event", -1_001, bare, WHOLE],
      ["the turn", 1_001, WHOLE, bare],
      ["the turn", -1_001, WHOLE, bare],
      ["both", 1_001, bare, bare],
      ["both", -1_001, bare, bare],
    ])("stores the turn when %s has no id and the turn's time is %i ms away", async (_, away, stored, turn) => {
      await firstRead({ metadata: stored });
      await reread({ metadata: turn, timestamp: later(away) });
      expect(await rows()).toBe(2);
    });

    it("knows a turn whose stored time ran ahead of its own by up to a second", async () => {
      // Stored a millisecond after each of 900 events that share its time.
      await firstRead({ metadata: bare }, later(899));
      await reread({ metadata: bare });
      expect(await rows()).toBe(1);
    });

    it("knows a turn stored seconds ahead of its own time while the events before it are still there", async () => {
      // Stored a millisecond after each of 5,000 events that share its time.
      await firstRead({ metadata: bare }, later(4_999));
      await reread({ metadata: bare }, later(4_998));
      expect(await rows()).toBe(1);
      // Without those events, a later re-read finds it more than a second
      // from its own time.
      await reread({ metadata: bare }, undefined, 2);
      expect(await rows()).toBe(2);
    });

    it("knows turns whose order in the file changed, each by its own time", async () => {
      const other = { content: "USER: other\n\nASSISTANT: words", metadata: bare };
      const first = await firstRead({ metadata: bare });
      await firstRead({ ...other, timestamp: later(60_000) }, first);
      // The later turn now comes first, so the earlier one's time is raised
      // past it and only its own time is near its stored event.
      const previous = await reread({ ...other, timestamp: later(60_000) });
      expect(await reread({ metadata: bare }, previous)).toBe(later(60_001));
      expect(await rows()).toBe(2);
    });

    it("knows turns that share one timestamp when a turn is put in before them", async () => {
      const turn = (n: number): Turn => ({
        content: `USER: Q${n}\n\nASSISTANT: A${n}`,
        metadata: { ...bare, byte_offset: n * 100 },
      });
      let previous = await firstRead(turn(1));
      previous = await firstRead(turn(2), previous);
      expect(await firstRead(turn(3), previous)).toBe(later(2));

      previous = await reread(turn(0));
      for (const n of [1, 2, 3]) previous = await reread(turn(n), previous);
      expect(previous).toBe(later(3));
      expect(await rows()).toBe(4);
    });

    it("stores the second of two turns that say the same within a second, appended after the first", async () => {
      const previous = await firstRead({ metadata: bare });
      expect(await reread({ metadata: bare })).toBe(previous);
      await reread({ metadata: further, timestamp: later(700) }, previous);
      expect(await rows()).toBe(2);
    });

    it("stores the second of two such turns when the first was read by an earlier run", async () => {
      const previous = await firstRead({ metadata: bare });
      // Nothing of the file has been compared in this run: the first turn's
      // event is known to be spoken for only by the time carried over.
      await reread({ metadata: further, timestamp: later(700) }, previous);
      expect(await rows()).toBe(2);
    });

    it("stores the second of two such turns when both are new to a re-read", async () => {
      const previous = await reread({ metadata: bare });
      await reread({ metadata: further, timestamp: later(700) }, previous);
      expect(await rows()).toBe(2);
    });

    it("stores a turn put before a stored one that says the same within a second", async () => {
      await firstRead({ metadata: further, timestamp: later(700) });
      const previous = await reread({ metadata: bare });
      expect(previous).toBe(later(700));
      await reread({ metadata: further, timestamp: later(700) }, previous);
      expect(await rows()).toBe(2);
    });

    it("stores nothing when both of two such turns are already stored", async () => {
      const first = await firstRead({ metadata: bare });
      await firstRead({ metadata: further, timestamp: later(700) }, first);
      const previous = await reread({ metadata: bare });
      await reread({ metadata: further, timestamp: later(700) }, previous);
      expect(await rows()).toBe(2);
    });

    it("stores nothing when three such turns are already stored, each finding its own event", async () => {
      const last = { ...bare, byte_offset: 12_288 };
      let previous = await firstRead({ metadata: bare });
      previous = await firstRead({ metadata: further, timestamp: later(700) }, previous);
      await firstRead({ metadata: last, timestamp: later(1_400) }, previous);
      previous = await reread({ metadata: bare });
      previous = await reread({ metadata: further, timestamp: later(700) }, previous);
      await reread({ metadata: last, timestamp: later(1_400) }, previous);
      expect(await rows()).toBe(3);
    });

    it("knows a turn again in a later re-read of the same run, wherever it then sits", async () => {
      await firstRead({ metadata: bare });
      await reread({ metadata: bare });
      await reread({ metadata: further }, undefined, 2);
      expect(await rows()).toBe(1);
    });

    // 0.1.0-beta.11 starts a re-read with the time of the file's last event
    // still in the checkpoint.
    it("knows a turn when a re-read begins with a time carried over from the end of the file", async () => {
      await firstRead({ metadata: bare });
      await reread({ metadata: bare }, later(3_600_000));
      expect(await rows()).toBe(1);
    });

    it("loses a turn without an id that follows a restart and a stored turn of the same words, when its own time is the earlier", async () => {
      const previous = await firstRead({ metadata: bare, timestamp: later(7_200_000) });
      await reread({ metadata: bare, timestamp: later(7_200_000) });
      storage.close();
      storage = new SqliteStorage(join(dir, "context.db"));
      // Its stored time would follow the turn before it, so the stored event
      // is within a second, and this run has not seen that event spoken for.
      await reread({ metadata: further }, previous);
      expect(await rows()).toBe(1);
    });

    it("stores that turn when there was no restart", async () => {
      const previous = await firstRead({ metadata: bare, timestamp: later(7_200_000) });
      await reread({ metadata: bare, timestamp: later(7_200_000) });
      await reread({ metadata: further }, previous);
      expect(await rows()).toBe(2);
    });

    it("stores nothing when a turn is tried again after its checkpoint failed", async () => {
      const previous = await firstRead({ metadata: bare });
      await reread({ metadata: bare });
      await reread({ metadata: bare });
      await reread({ metadata: bare }, previous, 2);
      await reread({ metadata: bare }, previous, 2);
      expect(await rows()).toBe(1);
    });
  });
});
