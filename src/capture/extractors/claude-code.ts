import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { isNonEmptyString } from "../../guards.js";
import { createLogger } from "../../logging/index.js";
import { isValidLogicalTurnId } from "../../normalize/logical-turn-id.js";
import type { Storage } from "../../storage/interface.js";
import { probeGitState, readBranch } from "../git-state.js";
import { SOURCE_APP_FIELD } from "../../source-app.js";
import {
  classifyContextInitiator,
  type ContextInitiator,
  type ObservationKind,
} from "../logical-identity.js";
import { CLAUDE_CODE_APP } from "../provider-apps.js";
import { startJsonlExtractor, type JsonlProvider } from "./_lifecycle.js";
import {
  consumeRecord,
  dedupStrings,
  MAX_SEGMENT_TEXT_CHARS,
  readJsonlPage,
  segmentParts,
  type ExtractorHandle,
  type JsonlReadSnapshot,
} from "./_shared.js";
import {
  buildToolCall,
  FILE_INPUT_KEYS,
  MAX_CARRIED_TOOL_CALLS,
  type GitState,
  type ToolCall,
} from "./_turn_meta.js";

const log = createLogger("capture.claude-code");

const HOME = homedir();
const DEFAULT_PROJECTS_PREFIX = `${HOME}/.claude/projects/`;
export { CLAUDE_CODE_APP } from "../provider-apps.js";

export interface ClaudeCodeTurn {
  project: string;
  session_id: string;
  turn_index: number;
  user_message: string;
  assistant_message: string;
  mtime: number;
  timestamp: string;
  had_tool_use: boolean;
  byte_offset: number;
  /** Set on all but the last event of one record stored as several. */
  parts_after?: number;
  open?: ClaudeCodeOpenTurn;
  repo_root?: string;
  files_referenced?: string[];
  tool_calls?: ToolCall[];
  thinking?: string;
  git_state?: GitState;
  /** Branch as the CC client recorded it on the JSONL line at turn time. */
  git_branch_jsonl?: string;
  permission_mode?: string;
  cli_version?: string;
  model?: string;
  logical_turn_id?: string;
  occurred_at?: string;
  observed_at?: string;
  observation_kind?: ObservationKind;
  initiator?: ContextInitiator;
  thread_id?: string;
  root_thread_id?: string;
  thread_kind?: "root" | "subagent" | "unknown";
  agent_id?: string;
}

export interface ExtractClaudeCodeResult {
  turns: ClaudeCodeTurn[];
  newOffset: number;
  readSnapshot?: JsonlReadSnapshot;
  open?: ClaudeCodeOpenTurn;
  /** The page holds (part of) one record larger than a read window. */
  rawRecord?: { through: number; ended: boolean };
}

const INJECT_TAG_PREFIXES = [
  "<system-reminder>",
  "<command-name>",
  "<command-message>",
  "<command-args>",
  "<command-stdout>",
  "<command-stderr>",
  "<local-command-stdout>",
  "<local-command-stderr>",
  "<local-command-caveat>",
] as const;

function isInjectedUserText(text: string): boolean {
  const head = text.trimStart();
  return INJECT_TAG_PREFIXES.some((tag) => head.startsWith(tag));
}

interface ParsedToolUse {
  id: string;
  name: string;
  input: unknown;
}

interface ParsedToolResult {
  tool_use_id: string;
  content: string;
  is_error: boolean;
}

interface ExtractedContent {
  text: string;
  hasTool: boolean;
  files: string[];
  toolUses: ParsedToolUse[];
  toolResults: ParsedToolResult[];
  thinking: string[];
}

interface ParsedLine {
  role: "user" | "assistant";
  text: string;
  hasTool: boolean;
  /** `stop_reason: end_turn`: the cluster can close without waiting for the
   * next user line. */
  isEndTurn: boolean;
  timestamp: string | undefined;
  cwd: string | undefined;
  gitBranch: string | undefined;
  permissionMode: string | undefined;
  version: string | undefined;
  model: string | undefined;
  sessionId: string | undefined;
  sessionIdMalformed: boolean;
  uuid: string | undefined;
  uuidMalformed: boolean;
  isSidechain: boolean | undefined;
  isSidechainMalformed: boolean;
  agentId: string | undefined;
  agentIdMalformed: boolean;
  files: string[];
  toolUses: ParsedToolUse[];
  toolResults: ParsedToolResult[];
  thinking: string[];
}

function stringifyToolResultContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    if (b["type"] === "text" && typeof b["text"] === "string") {
      parts.push(b["text"]);
    }
  }
  return parts.join("\n");
}

function extractContent(content: unknown): ExtractedContent {
  if (typeof content === "string") {
    return {
      text: content,
      hasTool: false,
      files: [],
      toolUses: [],
      toolResults: [],
      thinking: [],
    };
  }
  if (!Array.isArray(content)) {
    return {
      text: "",
      hasTool: false,
      files: [],
      toolUses: [],
      toolResults: [],
      thinking: [],
    };
  }
  const parts: string[] = [];
  const files: string[] = [];
  const toolUses: ParsedToolUse[] = [];
  const toolResults: ParsedToolResult[] = [];
  const thinking: string[] = [];
  let hasTool = false;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as Record<string, unknown>;
    const blockType = b["type"];
    if (blockType === "text" && typeof b["text"] === "string") {
      parts.push(b["text"]);
    } else if (
      blockType === "thinking" &&
      typeof b["thinking"] === "string" &&
      b["thinking"].trim().length > 0
    ) {
      thinking.push(b["thinking"]);
    } else if (blockType === "tool_use") {
      hasTool = true;
      const id = b["id"];
      const name = b["name"];
      const input = b["input"];
      if (isNonEmptyString(id) && isNonEmptyString(name)) {
        toolUses.push({ id, name, input });
      }
      if (typeof input === "object" && input !== null) {
        const i = input as Record<string, unknown>;
        for (const key of FILE_INPUT_KEYS) {
          const v = i[key];
          if (isNonEmptyString(v)) files.push(v);
        }
      }
    } else if (blockType === "tool_result") {
      hasTool = true;
      const tuid = b["tool_use_id"];
      if (isNonEmptyString(tuid)) {
        toolResults.push({
          tool_use_id: tuid,
          content: stringifyToolResultContent(b["content"]),
          is_error: b["is_error"] === true,
        });
      }
    }
  }
  return {
    text: parts.join(""),
    hasTool,
    files,
    toolUses,
    toolResults,
    thinking,
  };
}

/** A prompt the human typed while the agent was working. Claude Code records
 *  it only as a `queued_command` attachment, never as a `type:"user"` line. */
function queuedHumanPrompt(
  obj: Record<string, unknown>,
): { role: "user"; content: unknown } | undefined {
  if (obj["type"] !== "attachment") return undefined;
  const attachment = obj["attachment"] as Record<string, unknown> | null;
  const origin = attachment?.["origin"] as Record<string, unknown> | null;
  if (attachment?.["type"] !== "queued_command" || origin?.["kind"] !== "human")
    return undefined;
  return { role: "user", content: attachment["prompt"] };
}

function parseLine(line: string, byteOffset: number): ParsedLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    log.warn("parse_failed", {
      byte_offset: byteOffset,
      byte_count: Buffer.byteLength(line),
      classification: "malformed_json",
    });
    return null;
  }
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  // A transcript line names its role as its top-level type; lines that merely
  // embed a message are not turns.
  const queued = queuedHumanPrompt(obj);
  const message = queued ?? obj["message"];
  if (typeof message !== "object" || message === null) return null;
  const msg = message as Record<string, unknown>;
  const role = msg["role"];
  if (role !== "user" && role !== "assistant") return null;
  if (queued === undefined && obj["type"] !== role) return null;
  const ec = extractContent(msg["content"]);
  const ts = obj["timestamp"];
  const cwd = obj["cwd"];
  const gitBranch = obj["gitBranch"];
  const permissionMode = obj["permissionMode"];
  const version = obj["version"];
  const model = msg["model"];
  const sessionId = obj["sessionId"];
  const uuid = obj["uuid"];
  const isSidechain = obj["isSidechain"];
  const agentId = obj["agentId"];
  const validSessionId =
    isNonEmptyString(sessionId) && sessionId.trim().length > 0
      ? sessionId
      : undefined;
  const validAgentId =
    isNonEmptyString(agentId) && agentId.trim().length > 0
      ? agentId
      : undefined;
  const validUuid = isValidLogicalTurnId(uuid) ? uuid : undefined;
  const hasSessionId = Object.prototype.hasOwnProperty.call(obj, "sessionId");
  const hasUuid = Object.prototype.hasOwnProperty.call(obj, "uuid");
  const hasIsSidechain = Object.prototype.hasOwnProperty.call(
    obj,
    "isSidechain",
  );
  const hasAgentId = Object.prototype.hasOwnProperty.call(obj, "agentId");
  const isEndTurn = role === "assistant" && msg["stop_reason"] === "end_turn";
  return {
    role,
    text: ec.text,
    hasTool: ec.hasTool,
    isEndTurn,
    timestamp: typeof ts === "string" ? ts : undefined,
    cwd: isNonEmptyString(cwd) ? cwd : undefined,
    gitBranch: isNonEmptyString(gitBranch) ? gitBranch : undefined,
    permissionMode: isNonEmptyString(permissionMode)
      ? permissionMode
      : undefined,
    version: isNonEmptyString(version) ? version : undefined,
    model: isNonEmptyString(model) ? model : undefined,
    sessionId: validSessionId,
    sessionIdMalformed: hasSessionId && validSessionId === undefined,
    uuid: validUuid,
    uuidMalformed: hasUuid && validUuid === undefined,
    isSidechain: typeof isSidechain === "boolean" ? isSidechain : undefined,
    isSidechainMalformed: hasIsSidechain && typeof isSidechain !== "boolean",
    agentId: validAgentId,
    agentIdMalformed: hasAgentId && validAgentId === undefined,
    files: ec.files,
    toolUses: ec.toolUses,
    toolResults: ec.toolResults,
    thinking: ec.thinking,
  };
}

const SESSION_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function deriveSessionId(jsonlPath: string): string {
  const base = basename(jsonlPath);
  return base.endsWith(".jsonl") ? base.slice(0, -".jsonl".length) : base;
}

function deriveProject(jsonlPath: string): string {
  return basename(dirname(jsonlPath));
}

type ClaudeThreadKind = "root" | "subagent" | "unknown";

interface ClaudeStableLineage {
  sessionId?: string;
  isSidechain?: boolean;
  agentId?: string;
}

function classifyClaudeThreadKind(input: {
  sessionId: string | undefined;
  logicalTurnId: string | undefined;
  isSidechain: boolean | undefined;
  agentId: string | undefined;
  lineageMalformed: boolean;
}): ClaudeThreadKind {
  if (input.lineageMalformed) return "unknown";
  if (input.sessionId === undefined || input.logicalTurnId === undefined) {
    return "unknown";
  }
  if (input.isSidechain === false && input.agentId === undefined) return "root";
  if (input.isSidechain === true && input.agentId !== undefined)
    return "subagent";
  return "unknown";
}

function hasClaudeLineageConflict(
  expected: ClaudeStableLineage,
  observed: ParsedLine,
): boolean {
  return (
    observed.sessionIdMalformed ||
    observed.isSidechainMalformed ||
    observed.agentIdMalformed ||
    (observed.sessionId !== undefined &&
      observed.sessionId !== expected.sessionId) ||
    (observed.isSidechain !== undefined &&
      observed.isSidechain !== expected.isSidechain) ||
    (observed.agentId !== undefined && observed.agentId !== expected.agentId)
  );
}

/** What a later segment needs to be stored under the same turn as the
 *  segment before it. Carried in the checkpoint, so never text. */
export interface ClaudeCodeOpenTurn {
  logical_turn_id?: string;
  session_id?: string;
  is_sidechain?: boolean;
  agent_id?: string;
  thread_kind: ClaudeThreadKind;
  initiator: ContextInitiator;
  at: string;
  answered?: boolean;
  /** The lines are another session's, replayed into this file on resume. */
  copied?: boolean;
  repo_root?: string;
  git_branch?: string;
  permission_mode?: string;
  cli_version?: string;
  /** Tool calls stored in an earlier segment whose results are still due. */
  pending_tools?: { id: string; name: string }[];
}

export interface ClaudeCodeResume {
  open?: ClaudeCodeOpenTurn;
  /** Re-read exactly the page an interrupted pass was storing. */
  replayThrough?: number;
  /** `lastByteOffset` is inside a record larger than one read window. */
  inRawRecord?: boolean;
}

export async function extractClaudeCodeTurns(
  jsonlPath: string,
  lastByteOffset: number,
  resume: ClaudeCodeResume = {},
): Promise<ExtractClaudeCodeResult> {
  const page = await readJsonlPage(jsonlPath, lastByteOffset, resume, log);
  if (page.lines === undefined) {
    return {
      turns: [],
      newOffset: lastByteOffset,
      ...(resume.open !== undefined ? { open: resume.open } : {}),
      ...page,
    };
  }
  const {
    lines,
    lineEndOffsets,
    firstLineOffset,
    throughOffset,
    mtimeMs: fileMtime,
    capped,
    quiet,
    readSnapshot,
  } = page;
  const session_id = deriveSessionId(jsonlPath);
  const project = deriveProject(jsonlPath);

  const turns: ClaudeCodeTurn[] = [];
  interface PendingCluster {
    turn: ClaudeCodeOpenTurn;
    userText: string;
    textChars: number;
    timestamp: string;
    assistantTexts: string[];
    lastLineEndOffset: number;
    hadTool: boolean;
    files: string[];
    toolUses: ParsedToolUse[];
    toolResults: ParsedToolResult[];
    thinking: string[];
    model?: string;
  }
  const resumed = (open: ClaudeCodeOpenTurn, offset: number): PendingCluster => ({
    turn: { ...open },
    userText: "",
    textChars: 0,
    timestamp: open.at,
    assistantTexts: [],
    lastLineEndOffset: offset,
    hadTool: false,
    files: [],
    toolUses: [],
    toolResults: [],
    thinking: [],
  });
  let resumedFrom = resume.open;
  let pending: PendingCluster | null =
    resumedFrom === undefined ? null : resumed(resumedFrom, lastByteOffset);
  let lineStartOffset = firstLineOffset;
  // Everything before this offset is stored or needs no storing. An open
  // cluster stays behind it, and is re-read, until a segment is emitted.
  let confirmedThroughOffset = lastByteOffset;
  let currentCwd: string | undefined;
  let open: ClaudeCodeOpenTurn | undefined;

  function markSafeThrough(offset: number): void {
    if (pending === null) confirmedThroughOffset = offset;
  }

  function reconcilePendingLineage(parsed: ParsedLine): void {
    if (pending === null || pending.turn.thread_kind === "unknown") return;
    if (
      hasClaudeLineageConflict(
        {
          sessionId: pending.turn.session_id,
          isSidechain: pending.turn.is_sidechain,
          agentId: pending.turn.agent_id,
        },
        parsed,
      )
    ) {
      // UUID identifies one physical record, so it is excluded from this
      // comparison. Conflicting session evidence makes the turn's lineage unusable.
      pending.turn.thread_kind = "unknown";
    }
  }

  function resolvedCarriedTools(p: PendingCluster): ParsedToolUse[] {
    return (p.turn.pending_tools ?? [])
      .filter((c) => p.toolResults.some((r) => r.tool_use_id === c.id))
      .map((c) => ({ ...c, input: undefined }));
  }

  function hasOutput(p: PendingCluster): boolean {
    return (
      p.assistantTexts.length > 0 ||
      p.toolUses.length > 0 ||
      resolvedCarriedTools(p).length > 0
    );
  }

  function emitPending(p: PendingCluster, endOffset: number): void {
    const t = p.turn;
    const allFiles = dedupStrings(p.files);
    const turn: ClaudeCodeTurn = {
      project,
      session_id,
      turn_index: turns.length,
      user_message: p.userText,
      assistant_message: p.assistantTexts.join("\n\n"),
      mtime: fileMtime,
      timestamp: p.timestamp,
      had_tool_use: p.hadTool,
      byte_offset: endOffset,
    };
    turn.thread_kind = t.thread_kind;
    if (t.thread_kind === "root" && t.session_id !== undefined) {
      turn.root_thread_id = t.session_id;
      turn.thread_id = t.session_id;
    } else if (
      t.thread_kind === "subagent" &&
      t.session_id !== undefined &&
      t.agent_id !== undefined
    ) {
      turn.root_thread_id = t.session_id;
      turn.thread_id = t.agent_id;
      turn.agent_id = t.agent_id;
    }
    if (t.logical_turn_id !== undefined)
      turn.logical_turn_id = t.logical_turn_id;
    turn.occurred_at = t.at;
    turn.observed_at = p.timestamp;
    turn.initiator = t.initiator;
    turn.observation_kind =
      turn.thread_kind === "root" ||
      (turn.thread_kind === "subagent" && t.initiator === "agent")
        ? t.copied === true
          ? "inherited"
          : "original"
        : "unknown";
    if (t.repo_root !== undefined) turn.repo_root = t.repo_root;
    if (allFiles.length > 0) turn.files_referenced = allFiles;
    const calls = matchToolCalls(
      [...resolvedCarriedTools(p), ...p.toolUses],
      p.toolResults,
    );
    if (calls.length > 0) turn.tool_calls = calls;
    if (p.thinking.length > 0) turn.thinking = p.thinking.join("\n\n");
    if (t.git_branch !== undefined) turn.git_branch_jsonl = t.git_branch;
    if (t.permission_mode !== undefined)
      turn.permission_mode = t.permission_mode;
    if (t.cli_version !== undefined) turn.cli_version = t.cli_version;
    if (p.model !== undefined) turn.model = p.model;
    turns.push(...segmentParts(turn));
    confirmedThroughOffset = endOffset;
  }

  /** Store the open cluster as a segment of a turn that goes on; the turn's
   *  identity then rides in the checkpoint so the next segment joins it. */
  function cut(p: PendingCluster, endOffset: number): ClaudeCodeOpenTurn {
    emitPending(p, endOffset);
    const resolved = new Set(p.toolResults.map((r) => r.tool_use_id));
    const waiting = [...(p.turn.pending_tools ?? []), ...p.toolUses]
      .filter((use) => !resolved.has(use.id))
      .slice(-MAX_CARRIED_TOOL_CALLS)
      .map(({ id, name }) => ({ id, name }));
    const open: ClaudeCodeOpenTurn = { ...p.turn, at: p.timestamp };
    if (waiting.length > 0) open.pending_tools = waiting;
    else delete open.pending_tools;
    turns[turns.length - 1]!.open = open;
    resumedFrom = open;
    return open;
  }

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    const lineEndOffset = lineEndOffsets[lineIndex]!;
    const parsed = parseLine(line, lineStartOffset);
    if (parsed === null) {
      markSafeThrough(lineEndOffset);
      lineStartOffset = lineEndOffset;
      continue;
    }
    if (parsed.cwd !== undefined) currentCwd = parsed.cwd;
    // A copied prefix ends where this session's own lines begin, even inside
    // a turn: the copy is stored as it stands and the turn carries on here.
    if (pending?.turn.copied === true && parsed.sessionId === session_id) {
      if (pending.userText !== "" || hasOutput(pending)) {
        pending = resumed(cut(pending, lineStartOffset), lineStartOffset);
      }
      delete pending.turn.copied;
      pending.turn.session_id = session_id;
    }

    if (parsed.text === "") {
      if (pending !== null) {
        reconcilePendingLineage(parsed);
        if (parsed.hasTool) {
          pending.hadTool = true;
          consumeRecord(pending, lineEndOffset, parsed.timestamp);
        }
        if (parsed.files.length > 0) pending.files.push(...parsed.files);
        if (parsed.toolUses.length > 0)
          pending.toolUses.push(...parsed.toolUses);
        if (parsed.toolResults.length > 0)
          pending.toolResults.push(...parsed.toolResults);
        if (parsed.thinking.length > 0)
          pending.thinking.push(...parsed.thinking);
      }
      markSafeThrough(lineEndOffset);
      lineStartOffset = lineEndOffset;
      continue;
    }

    if (parsed.role === "user") {
      const threadKind = classifyClaudeThreadKind({
        sessionId: parsed.sessionId,
        logicalTurnId: parsed.uuid,
        isSidechain: parsed.isSidechain,
        agentId: parsed.agentId,
        lineageMalformed:
          parsed.sessionIdMalformed ||
          parsed.uuidMalformed ||
          parsed.isSidechainMalformed ||
          parsed.agentIdMalformed,
      });
      const fallbackInitiator: Exclude<ContextInitiator, "system"> =
        parsed.isSidechain === true
          ? parsed.agentId !== undefined
            ? "agent"
            : "unknown"
          : parsed.agentId !== undefined
            ? "unknown"
            : "human";
      const initiator = classifyContextInitiator(
        parsed.text,
        fallbackInitiator,
      );
      // Do not let a system reminder displace the substantive teammate task
      // that the next assistant message answers.
      if (
        pending !== null &&
        pending.turn.answered !== true &&
        pending.turn.initiator !== "system" &&
        initiator === "system"
      ) {
        reconcilePendingLineage(parsed);
        lineStartOffset = lineEndOffset;
        continue;
      }
      // A new text-bearing user line closes any prior cluster. A prompt
      // that got no reply is still a prompt and is stored on its own; an
      // injected line (reminder, command echo) that got none is not.
      if (
        pending !== null &&
        (hasOutput(pending) ||
          (pending.userText !== "" && !isInjectedUserText(pending.userText)))
      ) {
        emitPending(pending, pending.lastLineEndOffset);
      }
      confirmedThroughOffset = lineStartOffset;
      const at = parsed.timestamp ?? new Date(fileMtime).toISOString();
      pending = {
        turn: { thread_kind: threadKind, initiator, at },
        userText: parsed.text,
        textChars: parsed.text.length,
        timestamp: at,
        assistantTexts: [],
        lastLineEndOffset: lineEndOffset,
        hadTool: parsed.hasTool,
        files: parsed.files,
        toolUses: parsed.toolUses,
        toolResults: parsed.toolResults,
        thinking: parsed.thinking,
      };
      const turn = pending.turn;
      if (parsed.sessionId !== undefined) turn.session_id = parsed.sessionId;
      // A file named for a session holds another session's lines only as
      // the history it resumed: those are copies, not this session's turns.
      if (
        SESSION_ID_RE.test(session_id) &&
        (parsed.sessionId ?? session_id) !== session_id
      ) {
        turn.copied = true;
      }
      if (parsed.uuid !== undefined) turn.logical_turn_id = parsed.uuid;
      if (parsed.isSidechain !== undefined)
        turn.is_sidechain = parsed.isSidechain;
      if (parsed.agentId !== undefined) turn.agent_id = parsed.agentId;
      if (currentCwd !== undefined) turn.repo_root = currentCwd;
      if (parsed.gitBranch !== undefined) turn.git_branch = parsed.gitBranch;
      if (parsed.permissionMode !== undefined)
        turn.permission_mode = parsed.permissionMode;
      if (parsed.version !== undefined) turn.cli_version = parsed.version;
    } else {
      if (pending === null) {
        log.warn("orphan_assistant", { session_id });
        markSafeThrough(lineEndOffset);
      } else {
        if (
          pending.textChars > 0 &&
          pending.textChars + parsed.text.length > MAX_SEGMENT_TEXT_CHARS
        ) {
          pending = resumed(cut(pending, lineStartOffset), lineStartOffset);
        }
        reconcilePendingLineage(parsed);
        pending.assistantTexts.push(parsed.text);
        pending.textChars += parsed.text.length + 2;
        pending.turn.answered = true;
        consumeRecord(pending, lineEndOffset, parsed.timestamp);
        if (parsed.hasTool) pending.hadTool = true;
        if (parsed.files.length > 0) pending.files.push(...parsed.files);
        if (parsed.toolUses.length > 0)
          pending.toolUses.push(...parsed.toolUses);
        if (parsed.toolResults.length > 0)
          pending.toolResults.push(...parsed.toolResults);
        if (parsed.thinking.length > 0)
          pending.thinking.push(...parsed.thinking);
        if (parsed.model !== undefined) pending.model = parsed.model;
        if (parsed.gitBranch !== undefined)
          pending.turn.git_branch ??= parsed.gitBranch;
        if (parsed.version !== undefined)
          pending.turn.cli_version ??= parsed.version;
        if (parsed.isEndTurn) {
          emitPending(pending, lineEndOffset);
          pending = null;
          markSafeThrough(lineEndOffset);
        }
      }
    }
    lineStartOffset = lineEndOffset;
  }

  if (pending !== null) {
    // The cluster is still open at the end of the page. Store it as a segment
    // when it fills a whole window from its own start, so reading can only
    // move on past it, or when the file has gone quiet with something to
    // show.
    const p: PendingCluster = pending;
    const fillsWindow = capped && confirmedThroughOffset === lastByteOffset;
    if (
      hasOutput(p) ? fillsWindow || quiet : fillsWindow && p.userText !== ""
    ) {
      open = cut(p, throughOffset);
    } else if (p.userText === "") {
      // A continuation not yet worth a segment. Skip lines that added
      // nothing; otherwise re-read from the last segment's end next pass.
      open = resumedFrom;
      if (
        !hasOutput(p) &&
        (capped || (p.toolResults.length === 0 && p.thinking.length === 0))
      ) {
        confirmedThroughOffset = throughOffset;
      }
    }
  }

  return {
    turns,
    newOffset: confirmedThroughOffset,
    readSnapshot,
    ...(open !== undefined ? { open } : {}),
  };
}

function matchToolCalls(
  uses: ParsedToolUse[],
  results: ParsedToolResult[],
): ToolCall[] {
  const resultById = new Map<string, ParsedToolResult>();
  for (const r of results) resultById.set(r.tool_use_id, r);
  const calls: ToolCall[] = [];
  for (const u of uses) {
    const r = resultById.get(u.id);
    let argsRaw: string | undefined;
    if (u.input != null) {
      argsRaw = typeof u.input === "string" ? u.input : JSON.stringify(u.input);
    }
    calls.push(
      buildToolCall({
        name: u.name,
        call_id: u.id,
        argsRaw,
        outputRaw: r?.content,
        is_error: r?.is_error,
      }),
    );
  }
  return calls;
}

/** A turn's metadata, in the key order it is stored in. */
async function claudeCodeMetadata(
  turn: ClaudeCodeTurn,
  turnIndex: number,
): Promise<Record<string, unknown>> {
  const metadata: Record<string, unknown> = {
    [SOURCE_APP_FIELD]: CLAUDE_CODE_APP,
    project: turn.project,
    session_id: turn.session_id,
    turn_index: turnIndex,
    mtime: turn.mtime,
    byte_offset: turn.byte_offset,
  };
  if (turn.logical_turn_id !== undefined)
    metadata["logical_turn_id"] = turn.logical_turn_id;
  if (turn.occurred_at !== undefined)
    metadata["occurred_at"] = turn.occurred_at;
  if (turn.observed_at !== undefined)
    metadata["observed_at"] = turn.observed_at;
  if (turn.observation_kind !== undefined)
    metadata["observation_kind"] = turn.observation_kind;
  if (turn.initiator !== undefined) metadata["initiator"] = turn.initiator;
  if (turn.thread_id !== undefined) metadata["thread_id"] = turn.thread_id;
  if (turn.root_thread_id !== undefined)
    metadata["root_thread_id"] = turn.root_thread_id;
  if (turn.thread_kind !== undefined)
    metadata["thread_kind"] = turn.thread_kind;
  if (turn.agent_id !== undefined) metadata["agent_id"] = turn.agent_id;
  if (turn.had_tool_use) metadata["had_tool_use"] = true;
  if (turn.repo_root !== undefined) metadata["repo_root"] = turn.repo_root;
  if (turn.files_referenced !== undefined)
    metadata["files_referenced"] = turn.files_referenced;
  if (turn.tool_calls !== undefined) metadata["tool_calls"] = turn.tool_calls;
  if (turn.thinking !== undefined) metadata["thinking"] = turn.thinking;
  if (turn.permission_mode !== undefined)
    metadata["permission_mode"] = turn.permission_mode;
  if (turn.cli_version !== undefined)
    metadata["cli_version"] = turn.cli_version;
  if (turn.model !== undefined) metadata["model"] = turn.model;
  const gitState = await probeGitState(turn.repo_root, turn.timestamp);
  if (gitState !== undefined) {
    metadata["git_state"] = gitState;
  } else if (turn.git_branch_jsonl !== undefined) {
    // Stale turn: the probe refused, but the JSONL gitBranch was recorded at
    // turn time. head_sha and dirty_count are unrecoverable.
    metadata["git_state"] = {
      captured_at: turn.timestamp,
      fresh: false,
      branch: turn.git_branch_jsonl,
    };
  }
  const branch = turn.git_branch_jsonl ?? (await readBranch(turn.repo_root));
  if (branch !== undefined) metadata["branch"] = branch;
  return metadata;
}

const claudeCode: JsonlProvider<
  ClaudeCodeTurn,
  ClaudeCodeOpenTurn,
  Record<string, never>
> = {
  app: CLAUDE_CODE_APP,
  dedupePrefix: "claude-code",
  log,
  readSession: () => ({}),
  parse: (path, start) => extractClaudeCodeTurns(path, start.offset, start),
  metadata: claudeCodeMetadata,
};

export interface ClaudeCodeExtractorOptions {
  projectsPrefix?: string;
}

export type ClaudeCodeExtractorHandle = ExtractorHandle;

export function startClaudeCodeExtractor(
  storage: Storage,
  options: ClaudeCodeExtractorOptions = {},
): Promise<ClaudeCodeExtractorHandle> {
  return startJsonlExtractor(
    storage,
    claudeCode,
    options.projectsPrefix ?? DEFAULT_PROJECTS_PREFIX,
  );
}
