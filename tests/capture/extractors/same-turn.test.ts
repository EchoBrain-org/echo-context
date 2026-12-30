import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { storeJsonlTurn } from "../../../src/capture/extractors/_shared.js";
import { createExtractorFilesystemPolicy } from "../../../src/capture/pipeline.js";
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
  const reread = (turn: Turn = {}, previous?: string) =>
    read(1, turn, previous);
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
});
