import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** One conversational turn, with an optional tool call inside it. A turn
 * with no `assistant` reply is still open and is not stored yet; one with no
 * `user` prompt is a reply that answers nothing. */
export interface SeedTurn {
  user?: string;
  assistant?: string;
  tool?: { name: string; args: Record<string, unknown>; output: string };
}

/** A line written to the file exactly as given, for example a malformed record. */
export interface SeedRawLine {
  raw: string;
}

export interface SeedSession {
  /** Session id; also names the file. */
  id: string;
  cwd?: string;
  /** Turns and raw lines, in file order. */
  turns: Array<SeedTurn | SeedRawLine>;
}

export interface CodexSeedSession extends SeedSession {
  /** The git remote Codex records in the session header. */
  repositoryUrl?: string;
}

function write(path: string, lines: string[]): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  return path;
}

function stamp(index: number): string {
  return new Date(Date.UTC(2026, 7, 3, 20, 0, index)).toISOString();
}

/** Write a Codex rollout file under `sessionsDir` and return its path. */
export function seedCodexSession(
  sessionsDir: string,
  session: CodexSeedSession,
): string {
  const lines: string[] = [];
  const push = (record: unknown): void => {
    lines.push(JSON.stringify(record));
  };
  push({
    timestamp: stamp(0),
    type: "session_meta",
    payload: {
      id: session.id,
      session_id: session.id,
      cwd: session.cwd ?? "/Users/x/proj",
      source: "cli",
      cli_version: "test",
      model_provider: "openai",
      ...(session.repositoryUrl !== undefined
        ? { git: { repository_url: session.repositoryUrl } }
        : {}),
    },
  });
  let tick = 1;
  session.turns.forEach((turn, index) => {
    if ("raw" in turn) {
      lines.push(turn.raw);
      return;
    }
    const item = (payload: Record<string, unknown>): void => {
      push({
        timestamp: stamp(tick++),
        type: "response_item",
        payload,
      });
    };
    if (turn.user !== undefined) {
      item({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: turn.user }],
      });
    }
    if (turn.tool !== undefined) {
      const callId = `call-${index}`;
      item({
        type: "function_call",
        name: turn.tool.name,
        arguments: JSON.stringify(turn.tool.args),
        call_id: callId,
      });
      item({
        type: "function_call_output",
        call_id: callId,
        output: turn.tool.output,
      });
    }
    if (turn.assistant === undefined) return;
    item({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: turn.assistant }],
    });
    push({
      timestamp: stamp(tick++),
      type: "event_msg",
      payload: { type: "task_complete", turn_id: session.id },
    });
  });
  return write(
    join(
      sessionsDir,
      "2026",
      "08",
      "03",
      `rollout-2026-08-03T20-00-00-${session.id}.jsonl`,
    ),
    lines,
  );
}

/** Write a Claude Code session file under `projectsDir` and return its path. */
export function seedClaudeSession(
  projectsDir: string,
  session: SeedSession & { project?: string },
): string {
  const cwd = session.cwd ?? "/Users/x/proj";
  const lines: string[] = [];
  let tick = 0;
  const record = (
    type: "user" | "assistant",
    message: Record<string, unknown>,
  ): void => {
    lines.push(
      JSON.stringify({
        type,
        sessionId: session.id,
        uuid: `${session.id}-${tick}`,
        cwd,
        isSidechain: false,
        timestamp: stamp(tick++),
        message,
      }),
    );
  };
  session.turns.forEach((turn, index) => {
    if ("raw" in turn) {
      lines.push(turn.raw);
      return;
    }
    if (turn.user !== undefined) {
      record("user", { role: "user", content: turn.user });
    }
    if (turn.tool !== undefined) {
      const toolId = `tool-${index}`;
      record("assistant", {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: toolId,
            name: turn.tool.name,
            input: turn.tool.args,
          },
        ],
      });
      record("user", {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolId,
            content: turn.tool.output,
          },
        ],
      });
    }
    if (turn.assistant === undefined) return;
    record("assistant", {
      role: "assistant",
      content: [{ type: "text", text: turn.assistant }],
      stop_reason: "end_turn",
    });
  });
  return write(
    join(projectsDir, session.project ?? "proj", `${session.id}.jsonl`),
    lines,
  );
}
