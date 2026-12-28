// The one property the segment design must satisfy. A turn is stored as a
// sequence of segments, and where the file happened to go quiet decides
// where the cuts fall. For every cut position of every transcript:
//   (a) every turn keeps its logical_turn_id,
//   (b) the text and the tool-call ids recovered through projectLogicalTurns
//       are the transcript's, nothing lost and nothing duplicated,
//   (c) storage accepts every event,
//   (d) a waiter chaining wait_for_new_turns between every two appends is
//       handed every stored event.
import { appendFileSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startClaudeCodeExtractor } from "../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../src/capture/extractors/codex.js";
import {
  JSONL_QUIET_MS,
  MAX_SEGMENT_TEXT_CHARS,
} from "../../src/capture/extractors/_shared.js";
import { CAPTURED_SOURCES } from "../../src/capture/sources.js";
import { normalizeEvent } from "../../src/context-adapters/normalization.js";
import { waitForNewTurns } from "../../src/mcp/tools/wait-for-new-turns.js";
import { projectLogicalTurns } from "../../src/normalize/logical-turns.js";
import type { CaptureEvent, EventId } from "../../src/storage/interface.js";
import { MemoryStorage } from "../../src/storage/memory.js";
import {
  resetAllowlist,
  restoreFsPaths,
  snapshotFsPaths,
} from "../fixtures/allowlist.js";
import { tmpDir } from "../fixtures/jsonl.js";
import { captureStdout } from "../fixtures/stdout.js";

/** A waiter per source, polling after every append. */
class WaitedStorage extends MemoryStorage {
  readonly handed = new Set<string>();
  /** Events stamped no later than the event stored before them from their file. */
  readonly outOfOrder: string[] = [];
  private readonly last = new Map<string, number>();
  private readonly since = new Map<string, string>();

  async poll(source: string): Promise<void> {
    for (;;) {
      const result = await waitForNewTurns(this, {
        sources: [source],
        since: this.since.get(source) ?? "2000-01-01T00:00:00.000Z",
        timeout: 0,
      });
      this.since.set(source, result.next_since);
      if (result.turn_ids.length === 0) return;
      for (const id of result.turn_ids) this.handed.add(id);
    }
  }

  override async append(
    event: Omit<CaptureEvent, "id">,
    options?: Parameters<MemoryStorage["append"]>[1],
  ): Promise<EventId> {
    const id = await super.append(event, options);
    const at = Date.parse(event.timestamp);
    if (at <= (this.last.get(event.source) ?? 0))
      this.outOfOrder.push(event.timestamp);
    this.last.set(event.source, at);
    await this.poll(event.source);
    return id;
  }
}

type Line = Record<string, unknown>;
/** [logical_turn_id, prompt, reply, tool-call ids] */
type Turn = [string | undefined, string, string, string[]];
interface Transcript {
  /** The file that is cut; `then` is written whole once it is complete. */
  lines: Line[];
  name?: string;
  /** Every record carries the same timestamp instead of its own second. */
  sameInstant?: boolean;
  then?: { name: string; lines: Line[] };
  turns: Turn[];
}

// Every record gets its own second, so no two records share a timestamp.
function stamped(lines: Line[], from: string, step = 1_000): Line[] {
  const start = Date.parse(from);
  return lines.map((line, index) => ({
    ...line,
    timestamp: new Date(start + index * step).toISOString(),
  }));
}

const LONG = "z".repeat(3 * MAX_SEGMENT_TEXT_CHARS + 1_000);

// ─── Claude Code ────────────────────────────────────────────────────────────

/** Claude Code names a session's file for its id. */
const S1 = "4f0f09bf-c672-4010-bfe2-323dd85312b9";
const S2 = "01fb08ce-2a05-4d79-8d20-63e1bf2118b1";
const line = (type: string, uuid: string, sessionId: string, rest: Line): Line => ({
  type,
  sessionId,
  cwd: "/Users/x/proj",
  isSidechain: false,
  uuid,
  ...rest,
});
const cc = {
  user: (uuid: string, text: string, session = S1): Line =>
    line("user", uuid, session, { message: { role: "user", content: text } }),
  say: (uuid: string, text: string, end = false, session = S1): Line =>
    line("assistant", uuid, session, {
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        ...(end ? { stop_reason: "end_turn" } : {}),
      },
    }),
  call: (uuid: string, id: string, session = S1): Line =>
    line("assistant", uuid, session, {
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id, name: "Bash", input: { cmd: "ls" } }],
      },
    }),
  result: (uuid: string, id: string, session = S1): Line =>
    line("user", uuid, session, {
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
      },
    }),
  queued: (uuid: string, prompt: string): Line =>
    line("attachment", uuid, S1, {
      attachment: { type: "queued_command", origin: { kind: "human" }, prompt },
    }),
};

/** A session that stopped mid-turn, and the session that resumed it: its
 *  file replays the first one's lines, then carries the open turn on. */
const stopped = [
  cc.user("u1", "q1"),
  cc.say("a1", "a1", true),
  cc.user("u2", "q2"),
  cc.say("a2", "looking"),
  cc.call("a3", "t1"),
];
const resuming = [
  ...stopped,
  cc.result("r1", "t1", S2),
  cc.say("a4", "found", true, S2),
  cc.user("u3", "q3", S2),
  cc.say("a5", "a3", true, S2),
];
const resumedTurns: Turn[] = [
  ["u1", "q1", "a1", []],
  ["u2", "q2", "lookingfound", ["t1"]],
  ["u3", "q3", "a3", []],
];

const claudeTranscripts: Record<string, Transcript> = {
  "tool-only stretches, repeated identical text, and one reply over the text budget":
    {
      lines: [
        cc.user("u1", "q1"),
        cc.call("a1", "t1"),
        cc.result("r1", "t1"),
        cc.call("a2", "t2"),
        cc.result("r2", "t2"),
        cc.say("a3", "same"),
        cc.say("a4", "same"),
        cc.say("a5", LONG),
        cc.say("a6", "same", true),
        cc.user("u2", "q2"),
        cc.say("a7", "same", true),
      ],
      turns: [
        ["u1", "q1", `samesame${LONG}same`, ["t1", "t2"]],
        ["u2", "q2", "same", []],
      ],
    },
  "a prompt over the text budget": {
    lines: [cc.user("u1", LONG), cc.say("a1", "ok", true)],
    turns: [["u1", LONG, "ok", []]],
  },
  "a prompt, a reply, a reply over the text budget and the next turn, all stamped at one instant":
    {
      sameInstant: true,
      lines: [
        cc.user("u1", "q1"),
        cc.say("a1", "short"),
        cc.say("a2", LONG),
        cc.say("a3", "last", true),
        cc.user("u2", "q2"),
        cc.say("a4", "a2", true),
      ],
      turns: [
        ["u1", "q1", `short${LONG}last`, []],
        ["u2", "q2", "a2", []],
      ],
    },
  "a prompt typed mid-turn": {
    lines: [
      cc.user("u1", "q1"),
      cc.say("a1", "working"),
      cc.call("a2", "t1"),
      cc.queued("q1", "typed while working"),
      cc.result("r1", "t1"),
      cc.say("a3", "answer to typed"),
      cc.say("a4", "done", true),
    ],
    turns: [
      ["u1", "q1", "working", ["t1"]],
      ["q1", "typed while working", "answer to typeddone", []],
    ],
  },
  "a session resumed mid-turn, beside the session it resumed": {
    lines: stopped,
    then: { name: `${S2}.jsonl`, lines: resuming },
    turns: resumedTurns,
  },
  "a session resumed mid-turn, on its own": {
    name: `${S2}.jsonl`,
    lines: resuming,
    turns: resumedTurns,
  },
  "a reminder injected before the turn has said anything": {
    lines: [
      cc.user("u1", "q1"),
      cc.call("a1", "t1"),
      cc.result("r1", "t1"),
      cc.user("ux", "<system-reminder>be brief</system-reminder>"),
      cc.say("a2", "a1", true),
      cc.user("u2", "q2"),
      cc.say("a3", "a2", true),
    ],
    turns: [
      ["u1", "q1", "a1", ["t1"]],
      ["u2", "q2", "a2", []],
    ],
  },
};

// ─── Codex ──────────────────────────────────────────────────────────────────

const THREAD = "019de2b0-6551-7682-a51b-2affaa0a7bbf";
const PARENT = "019f88f9-3aba-77f0-9683-18fae4a82acb";
const ROOT = "019f85c3-f6b4-7022-b0bd-241fd489616b";
const A = "019f8b24-7fd7-79d2-831e-ebeb897a19a6";
const B = "019f8b25-7fd7-79d2-831e-ebeb897a19a7";
/** A turn id minted before the fork below was started. */
const OLD = "019f6ef0-75dc-7873-a25e-d58644a2fb27";

const idOf = (turnId?: string) =>
  turnId === undefined
    ? {}
    : { internal_chat_message_metadata_passthrough: { turn_id: turnId } };
const cx = {
  meta: (payload: Line = { id: THREAD, cwd: "/Users/x/proj" }): Line => ({
    type: "session_meta",
    payload,
  }),
  context: (turn_id: string): Line => ({
    type: "turn_context",
    payload: { turn_id, cwd: "/Users/x/proj" },
  }),
  user: (text: string, turnId?: string): Line => ({
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
      ...idOf(turnId),
    },
  }),
  say: (text: string, turnId?: string): Line => ({
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text }],
      ...idOf(turnId),
    },
  }),
  call: (call_id: string): Line => ({
    type: "response_item",
    payload: { type: "function_call", name: "shell", arguments: "{}", call_id },
  }),
  result: (call_id: string): Line => ({
    type: "response_item",
    payload: { type: "function_call_output", call_id, output: "ok" },
  }),
  done: (): Line => ({
    type: "event_msg",
    payload: { type: "task_complete", last_agent_message: "done" },
  }),
};

const codexTranscripts: Record<string, Transcript> = {
  "tool-only stretches, repeated identical text, and one reply over the text budget":
    {
      lines: [
        cx.meta(),
        cx.context(A),
        cx.user("q1"),
        cx.call("c1"),
        cx.result("c1"),
        cx.call("c2"),
        cx.result("c2"),
        cx.say("same"),
        cx.say("same"),
        cx.say(LONG),
        cx.say("same"),
        cx.done(),
        cx.context(B),
        cx.user("q2"),
        cx.say("same"),
        cx.done(),
      ],
      turns: [
        [A, "q1", `samesame${LONG}same`, ["c1", "c2"]],
        [B, "q2", "same", []],
      ],
    },
  "a prompt over the text budget": {
    lines: [cx.meta(), cx.user(LONG, A), cx.say("ok", A), cx.done()],
    turns: [[A, LONG, "ok", []]],
  },
  "a prompt, a reply, a reply over the text budget and the next turn, all stamped at one instant":
    {
      sameInstant: true,
      lines: [
        cx.meta(),
        cx.user("q1", A),
        cx.say("short", A),
        cx.say(LONG, A),
        cx.say("last", A),
        cx.done(),
        cx.user("q2", B),
        cx.say("a2", B),
        cx.done(),
      ],
      turns: [
        [A, "q1", `short${LONG}last`, []],
        [B, "q2", "a2", []],
      ],
    },
  "a turn identified only by its turn_context, after a turn that never closed":
    {
      lines: [
        cx.meta(),
        cx.user("q1", A),
        cx.say("a1", A),
        cx.context(B),
        cx.user("q2"),
        cx.call("c1"),
        cx.result("c1"),
        cx.say("a2"),
        cx.done(),
      ],
      turns: [
        [A, "q1", "a1", []],
        [B, "q2", "a2", ["c1"]],
      ],
    },
  "a turn whose id arrives only with its first reply": {
    lines: [
      cx.meta(),
      cx.user("q1"),
      cx.call("c1"),
      cx.result("c1"),
      cx.say("a1", A),
      cx.done(),
    ],
    turns: [[A, "q1", "a1", ["c1"]]],
  },
  "an instruction block injected before the turn has said anything": {
    lines: [
      cx.meta(),
      cx.context(A),
      cx.user("q1"),
      cx.call("c1"),
      cx.result("c1"),
      cx.user("<environment_context>cwd</environment_context>"),
      cx.say("a1"),
      cx.done(),
    ],
    turns: [[A, "q1", "a1", ["c1"]]],
  },
  "a fork replaying in one piece a turn its parent stored in segments": {
    lines: [
      cx.meta({ id: PARENT, cwd: "/Users/x/proj" }),
      cx.user("q1", OLD),
      cx.call("c1"),
      cx.result("c1"),
      cx.say("a1 first", OLD),
      cx.say("a1 second", OLD),
      cx.done(),
    ],
    then: {
      name: `rollout-2026-07-22T18-44-05-${THREAD}.jsonl`,
      lines: [
        cx.meta({
          id: THREAD,
          cwd: "/Users/x/proj",
          session_id: ROOT,
          forked_from_id: PARENT,
          parent_thread_id: PARENT,
          thread_source: "subagent",
          agent_path: "/root/reviewer",
          source: {
            subagent: {
              thread_spawn: {
                parent_thread_id: PARENT,
                depth: 2,
                agent_path: "/root/reviewer",
              },
            },
          },
        }),
        cx.meta({ id: ROOT, cwd: "/Users/x/proj", session_id: ROOT }),
        cx.user("q1", OLD),
        cx.call("c1"),
        cx.result("c1"),
        cx.say("a1 first", OLD),
        cx.say("a1 second", OLD),
        { type: "inter_agent_communication_metadata", payload: { trigger_turn: true } },
        {
          type: "response_item",
          payload: {
            type: "agent_message",
            author: "/root",
            recipient: "/root/reviewer",
            content: [{ type: "input_text", text: "review it" }],
            ...idOf(B),
          },
        },
        cx.say("reviewed", B),
        cx.done(),
      ],
    },
    turns: [
      [OLD, "q1", "a1 firsta1 second", ["c1"]],
      [B, "review it", "reviewed", []],
    ],
  },
};

// ─── The property ───────────────────────────────────────────────────────────

describe("the segment design", () => {
  let dir: string;
  let originalFsPaths: string[];
  let captured: ReturnType<typeof captureStdout>;

  beforeEach(() => {
    originalFsPaths = snapshotFsPaths();
    dir = tmpDir("echo-segments-");
    captured = captureStdout();
    (CAPTURED_SOURCES.fs_paths as unknown as string[]).push(`${dir}/`);
  });

  afterEach(() => {
    captured.restore();
    resetAllowlist();
    restoreFsPaths(originalFsPaths);
    rmSync(dir, { recursive: true, force: true });
  });

  const providers = {
    "claude-code": {
      transcripts: claudeTranscripts,
      file: (run: string, name = `${S1}.jsonl`) =>
        join(dir, run, ".claude/projects/my-proj", name),
      start: (storage: MemoryStorage, run: string) =>
        startClaudeCodeExtractor(storage, {
          projectsPrefix: `${join(dir, run, ".claude/projects")}/`,
        }),
    },
    codex: {
      transcripts: codexTranscripts,
      file: (run: string, name?: string) =>
        join(
          dir,
          run,
          ".codex/sessions/2026/07/20",
          name ?? "rollout-2026-07-20T10-00-00-FIRST.jsonl",
        ),
      start: (storage: MemoryStorage, run: string) =>
        startCodexExtractor(storage, {
          sessionsPrefix: `${join(dir, run, ".codex/sessions")}/`,
        }),
    },
  };

  /** Capture the transcript with its first file going quiet after `cut`
   *  records, and read back what an agent would. */
  async function stored(
    provider: (typeof providers)[keyof typeof providers],
    transcript: Transcript,
    cut: number,
  ): Promise<Turn[]> {
    const run = `cut-${cut}`;
    const first = stamped(
      transcript.lines,
      "2026-07-20T10:00:00.000Z",
      transcript.sameInstant === true ? 0 : 1_000,
    );
    const firstId = (first[0]!["payload"] as Line | undefined)?.["id"];
    const path = provider.file(
      run,
      typeof firstId === "string"
        ? `rollout-2026-07-20T10-00-00-${firstId}.jsonl`
        : transcript.name,
    );
    mkdirSync(dirname(path), { recursive: true });
    const write = (to: string, lines: Line[]) => {
      appendFileSync(to, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
      const quietSince = new Date(Date.now() - 2 * JSONL_QUIET_MS);
      utimesSync(to, quietSince, quietSince);
    };
    const storage = new WaitedStorage();
    const pass = async () => {
      const handle = await provider.start(storage, run);
      await handle.initialCatchUp;
      // (c) storage accepted everything the extractor produced.
      expect(handle.getHealth()).toMatchObject({ lastError: null });
      await handle.stop();
    };

    writeFileSync(path, "");
    write(path, first.slice(0, cut));
    await pass();
    write(path, first.slice(cut));
    if (transcript.then !== undefined) {
      write(
        provider.file(run, transcript.then.name),
        stamped(transcript.then.lines, "2026-07-22T18:44:05.000Z"),
      );
    }
    await pass();

    // A file's events are stamped in the order they are stored.
    expect(storage.outOfOrder).toEqual([]);
    const events = await storage.query({ order: "asc", limit: 1_000 });
    // (d) the waiters were handed every event a waiter is ever handed: a
    // fork's copy of a turn already known wakes nobody.
    for (const source of new Set(events.map((event) => event.source))) {
      await storage.poll(source);
    }
    expect(
      events
        .filter(
          (event) =>
            event.metadata?.["observation_kind"] !== "inherited" &&
            !storage.handed.has(event.id),
        )
        .map((event) => [
        event.timestamp,
        event.content.slice(0, 40),
      ]),
    ).toEqual([]);

    // (a) and (b) through the projection every retrieval tool reads.
    const byId = new Map(events.map((event) => [event.id, event]));
    const order = new Map(events.map((event, index) => [event.id, index]));
    const atoms = projectLogicalTurns(
      events.map((event) => normalizeEvent(event)!),
    ).atoms.sort((left, right) => order.get(left.id)! - order.get(right.id)!);
    const turns = new Map<string | undefined, Turn>();
    for (const atom of atoms) {
      const id = atom.conversation?.logical_turn_id;
      const turn = turns.get(id) ?? [id, "", "", []];
      turns.set(id, turn);
      turn[1] += (atom.action.input ?? "").replaceAll("\n\n", "");
      turn[2] += (atom.action.output ?? "").replaceAll("\n\n", "");
      const calls = byId.get(atom.id)!.metadata?.["tool_calls"] as
        | { call_id: string }[]
        | undefined;
      turn[3] = [
        ...new Set([...turn[3], ...(calls ?? []).map((call) => call.call_id)]),
      ].sort();
    }
    return [...turns.values()];
  }

  /** Long texts compare by length first, so a failure prints no megabyte. */
  const legible = (turns: Turn[]) =>
    turns.map(([id, prompt, reply, calls]) => [
      id,
      prompt.length > 200 ? `${prompt.length} chars` : prompt,
      reply.length > 200 ? `${reply.length} chars` : reply,
      calls,
    ]);

  for (const [name, provider] of Object.entries(providers)) {
    describe(name, () => {
      it.each(Object.entries(provider.transcripts))(
        "%s",
        async (_name, transcript) => {
          // A cut after every record; the last is one pass over the whole file.
          for (let cut = 1; cut <= transcript.lines.length; cut += 1) {
            const turns = await stored(provider, transcript, cut);
            expect({ cut, turns: legible(turns) }).toEqual({
              cut,
              turns: legible(transcript.turns),
            });
            expect(turns).toEqual(transcript.turns);
          }
        },
        120_000,
      );
    });
  }
});
