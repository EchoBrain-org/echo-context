import { homedir } from "node:os";
import { basename, dirname } from "node:path";
import { isNonEmptyString } from "../../guards.js";
import { createLogger } from "../../logging/index.js";
import { isValidLogicalTurnId } from "../../normalize/logical-turn-id.js";
import type { Storage } from "../../storage/interface.js";
import { probeGitState, readBranch } from "../git-state.js";
import { createExtractorFilesystemPolicy } from "../pipeline.js";
import {
  projectKeyForCanonicalRoot,
  resolveCanonicalRoot,
} from "../../project-identity.js";
import {
  classifyContextInitiator,
  type ContextInitiator,
  type ObservationKind,
} from "../logical-identity.js";
import { CLAUDE_CODE_CHECKPOINT_NAMESPACE } from "../checkpoint-namespaces.js";
import {
  consumeRecord,
  assertJsonlReadSnapshotCurrent,
  assertJsonlSourceSnapshotCurrent,
  classifyJsonlDiscontinuity,
  createBoundedResourceCache,
  inspectJsonlCheckpointProof,
  inspectJsonlSource,
  JSONL_QUIET_MS,
  MAX_SEGMENT_TEXT_CHARS,
  makeJsonlCheckpointSource,
  readJsonlTail,
  readJsonlCheckpointSource,
  readJsonlOpenTurn,
  readJsonlRawFallback,
  segmentParts,
  lastTimestampAt,
  storeJsonlTurn,
  storeOversizedRecordPage,
  withJsonlReadSnapshot,
  wireJsonlExtractor,
  type ExtractorHandle,
  type JsonlCheckpointSource,
  type JsonlRawFallback,
  JsonlSourceChangedError,
  type JsonlReadSnapshot,
  type JsonlSourceInspection,
} from "./_shared.js";
import {
  boundFiles,
  buildToolCall,
  FILE_INPUT_KEYS,
  MAX_TOOL_CALLS_PER_TURN,
  truncateThinking,
  type GitState,
  type ToolCall,
} from "./_turn_meta.js";

const log = createLogger("capture.claude-code");

const HOME = homedir();
const DEFAULT_PROJECTS_PREFIX = `${HOME}/.claude/projects/`;
export { CLAUDE_CODE_CHECKPOINT_NAMESPACE } from "../checkpoint-namespaces.js";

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
  /** The turn this segment leaves open, for the checkpoint at its end. */
  open?: ClaudeCodeOpenTurn;
  repo_root?: string;
  files_referenced?: string[];
  tool_calls?: ToolCall[];
  /** Total raw tool_use blocks observed in the cluster, before any truncation
   *  to MAX_TOOL_CALLS_PER_TURN. Lets consumers detect overflow without re-
   *  parsing the JSONL. Omitted when zero. */
  tool_call_total?: number;
  /** True iff total > MAX_TOOL_CALLS_PER_TURN and tool_calls was truncated. */
  tool_calls_truncated?: boolean;
  thinking?: string;
  git_state?: GitState;
  /** Branch as the CC client recorded it on the JSONL line itself (per-turn,
   *  written at turn time). Authoritative — strictly better than reading
   *  .git/HEAD at extraction time. */
  git_branch_jsonl?: string;
  /** CC session permissionMode (e.g. "auto", "default"). Sourced from the
   *  user line's top-level field. */
  permission_mode?: string;
  /** Claude Code CLI version (e.g. "2.1.119"). */
  cli_version?: string;
  /** Model id from the assistant message (e.g. "claude-opus-4-7"). */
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
  /** Stored segments: a whole turn, or one readable part of a longer one. */
  turns: ClaudeCodeTurn[];
  newOffset: number;
  readSnapshot?: JsonlReadSnapshot;
  /** The turn still open at `newOffset`, for the checkpoint to carry. */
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
  /** True for assistant messages with `stop_reason: end_turn` — signals the
   *  assistant has finished and the cluster can be closed without waiting
   *  for the next user line. */
  isEndTurn: boolean;
  timestamp: string | undefined;
  cwd: string | undefined;
  /** Per-line CC top-level fields. All optional — different line types
   *  carry different subsets (e.g. permissionMode is only on user lines,
   *  message.model is only on assistant lines). */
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
  // A transcript line names its own role as its top-level type. The one other
  // prompt line is a queued human prompt; lines that merely embed a message
  // (e.g. api-request-blob) are not turns.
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
  /** When this segment starts: the prompt, or the previous segment's end. */
  at: string;
  /** The turn has said something, in this segment or one before it. */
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
  /** The turn left open at `lastByteOffset` by an earlier segment. */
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
  const unchanged: ExtractClaudeCodeResult = {
    turns: [],
    newOffset: lastByteOffset,
    ...(resume.open !== undefined ? { open: resume.open } : {}),
  };
  const tail = await readJsonlTail(
    jsonlPath,
    lastByteOffset,
    log,
    resume.replayThrough,
  );
  if (tail === null || tail.snapshot === undefined) return unchanged;
  const {
    lines,
    lineEndOffsets,
    firstLineOffset,
    mtimeMs: fileMtime,
    capped,
    snapshot: readSnapshot,
  } = tail;
  if (lines.length === 0 || resume.inRawRecord === true) {
    return {
      ...unchanged,
      readSnapshot,
      rawRecord: {
        through: lineEndOffsets[0] ?? readSnapshot.through_offset,
        ended: lines.length > 0,
      },
    };
  }
  const throughOffset = lineEndOffsets[lineEndOffsets.length - 1]!;
  // Quiet: the file ends here and has not been written for a while. An
  // interrupted pass may already have stored its open turn as a segment
  // ending at this page's end, so its replay must make the same cut.
  const quiet =
    resume.replayThrough !== undefined ||
    (!capped && Date.now() - fileMtime >= JSONL_QUIET_MS);
  const session_id = deriveSessionId(jsonlPath);
  const project = deriveProject(jsonlPath);

  const turns: ClaudeCodeTurn[] = [];
  interface PendingCluster {
    turn: ClaudeCodeOpenTurn;
    /** Empty for a segment that continues an already stored turn. */
    userText: string;
    /** Prompt plus reply text so far, counted as it will be stored. */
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
  /** The cluster that carries on, from `offset`, the turn `open` left there. */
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
  // The open turn an unfinished continuation was resumed from.
  let resumedFrom = resume.open;
  let pending: PendingCluster | null =
    resumedFrom === undefined ? null : resumed(resumedFrom, lastByteOffset);
  let lineStartOffset = firstLineOffset;
  // Everything before this offset is stored or needs no storing. An open
  // cluster stays behind it, and is re-read, until a segment is emitted.
  let confirmedThroughOffset = lastByteOffset;
  let currentCwd: string | undefined;
  let open: ClaudeCodeOpenTurn | undefined;

  /** With no turn open, a line needs nothing more from a later pass. */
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
      // UUID identifies one physical record, so it is intentionally excluded
      // from this comparison. Conflicting stable session evidence makes the
      // whole turn's lineage unusable and must never be recovered by a later
      // matching record in the same cluster.
      pending.turn.thread_kind = "unknown";
    }
  }

  /** Earlier segments' tool calls whose results arrived in this one. */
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

  /** Store the open cluster as one segment ending at `endOffset`. */
  function emitPending(p: PendingCluster, endOffset: number): void {
    const t = p.turn;
    const allFiles = boundFiles(p.files);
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
    const tc = matchToolCalls(
      [...resolvedCarriedTools(p), ...p.toolUses],
      p.toolResults,
    );
    if (tc.calls.length > 0) {
      turn.tool_calls = tc.calls;
      turn.tool_call_total = tc.total;
      if (tc.truncated) turn.tool_calls_truncated = true;
    }
    if (p.thinking.length > 0) {
      const thinking = truncateThinking(p.thinking.join("\n\n"));
      turn.thinking = thinking.value;
    }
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
      .slice(-MAX_TOOL_CALLS_PER_TURN)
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
      // Side-effects (tool_use, tool_result, thinking blocks) accumulate into
      // the open cluster. With no turn open they belong to none.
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
      // text-bearing assistant
      if (pending === null) {
        log.warn("orphan_assistant", { session_id });
        markSafeThrough(lineEndOffset);
      } else {
        // A segment's text stays within one event's budget: cut before the
        // record that would take it past, as a full window cuts.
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
          // stop_reason=end_turn — assistant is done; close the cluster now.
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
): { calls: ToolCall[]; total: number; truncated: boolean } {
  const resultById = new Map<string, ParsedToolResult>();
  for (const r of results) resultById.set(r.tool_use_id, r);
  const total = uses.length;
  const truncated = total > MAX_TOOL_CALLS_PER_TURN;
  const cap = truncated ? MAX_TOOL_CALLS_PER_TURN : total;
  const calls: ToolCall[] = [];
  for (let i = 0; i < cap; i++) {
    const u = uses[i]!;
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
  return { calls, total, truncated };
}

export interface ClaudeCodeExtractorOptions {
  projectsPrefix?: string;
}

interface ClaudeCodeOffsetEntry {
  offset: number;
  turn_index: number;
  source?: JsonlCheckpointSource;
  inflight_source?: JsonlCheckpointSource;
  page_start?: ClaudeCodePageStart;
  raw_fallback?: JsonlRawFallback;
  open_turn?: ClaudeCodeOpenTurn;
  /** The timestamp of the last event stored from this file. */
  last_timestamp?: string;
}

interface ClaudeCodePageStart {
  offset: number;
  turn_index: number;
  raw_fallback?: JsonlRawFallback;
  open_turn?: ClaudeCodeOpenTurn;
}

/** The parts of a checkpoint that describe what is open at its offset. */
function openState(
  entry: ClaudeCodePageStart | undefined,
): Pick<ClaudeCodeOffsetEntry, "raw_fallback" | "open_turn"> {
  return {
    ...(entry?.raw_fallback !== undefined
      ? { raw_fallback: entry.raw_fallback }
      : {}),
    ...(entry?.open_turn !== undefined ? { open_turn: entry.open_turn } : {}),
  };
}

function readClaudeCodePageStart(
  state: Record<string, unknown> | undefined,
): ClaudeCodePageStart | undefined {
  const raw = state?.["jsonl_page_start"];
  if (raw === undefined) return undefined;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new TypeError("capture checkpoint jsonl_page_start state is invalid");
  }
  const value = raw as Record<string, unknown>;
  const offset = value["offset"];
  const turnIndex = value["turn_index"];
  if (
    !Number.isSafeInteger(offset) ||
    (offset as number) < 0 ||
    !Number.isSafeInteger(turnIndex) ||
    (turnIndex as number) < -1
  ) {
    throw new TypeError("capture checkpoint jsonl_page_start state is invalid");
  }
  const pageStart: ClaudeCodePageStart = {
    offset: offset as number,
    turn_index: turnIndex as number,
  };
  const rawFallback = readJsonlRawFallback(value, "raw_fallback");
  if (
    rawFallback !== undefined &&
    (rawFallback.cluster_start_offset >= pageStart.offset ||
      rawFallback.next_fragment === 0)
  ) {
    throw new TypeError(
      "capture checkpoint jsonl_page_start raw fallback is invalid",
    );
  }
  if (rawFallback !== undefined) pageStart.raw_fallback = rawFallback;
  const openTurn = readJsonlOpenTurn<ClaudeCodeOpenTurn>(value, "open_turn");
  if (openTurn !== undefined) pageStart.open_turn = openTurn;
  return pageStart;
}

function claudeCodePageStart(
  entry: ClaudeCodeOffsetEntry,
): ClaudeCodePageStart {
  return {
    offset: entry.offset,
    turn_index: entry.turn_index,
    ...openState(entry),
  };
}

export type ClaudeCodeExtractorHandle = ExtractorHandle;

export async function startClaudeCodeExtractor(
  storage: Storage,
  options: ClaudeCodeExtractorOptions = {},
): Promise<ClaudeCodeExtractorHandle> {
  const projectsPrefix = options.projectsPrefix ?? DEFAULT_PROJECTS_PREFIX;
  const capturePolicy = createExtractorFilesystemPolicy({
    roots: [projectsPrefix],
  });
  const offsetMap = createBoundedResourceCache<ClaudeCodeOffsetEntry>();

  async function loadCheckpoint(path: string): Promise<ClaudeCodeOffsetEntry> {
    const cached = offsetMap.get(path);
    if (cached !== undefined) return cached;
    const persisted = await storage.getCaptureCheckpoint({
      extractor: CLAUDE_CODE_CHECKPOINT_NAMESPACE,
      resource: path,
    });
    const entry: ClaudeCodeOffsetEntry = {
      offset: persisted?.position ?? 0,
      turn_index: persisted?.ordinal ?? -1,
      source: readJsonlCheckpointSource(persisted?.state),
    };
    const lastTimestamp = persisted?.state["jsonl_last_timestamp"];
    if (typeof lastTimestamp === "string") entry.last_timestamp = lastTimestamp;
    if (
      entry.source !== undefined &&
      entry.source.boundary_offset !== entry.offset
    ) {
      throw new TypeError(
        "capture checkpoint jsonl_source does not match its position",
      );
    }
    const inflightSource = readJsonlCheckpointSource(
      persisted?.state,
      "jsonl_inflight_source",
    );
    if (inflightSource !== undefined) entry.inflight_source = inflightSource;
    const pageStart = readClaudeCodePageStart(persisted?.state);
    if (pageStart !== undefined) {
      if (
        entry.source?.page_start_offset !== pageStart.offset ||
        pageStart.offset > entry.offset ||
        pageStart.turn_index > entry.turn_index ||
        (pageStart.raw_fallback !== undefined &&
          (entry.source === undefined ||
            pageStart.raw_fallback.group_generation > entry.source.generation))
      ) {
        throw new TypeError(
          "capture checkpoint jsonl_page_start does not match its page proof",
        );
      }
      entry.page_start = pageStart;
    }
    const rawFallback = readJsonlRawFallback(persisted?.state);
    if (
      rawFallback !== undefined &&
      (rawFallback.cluster_start_offset >= entry.offset ||
        rawFallback.next_fragment === 0 ||
        entry.source === undefined ||
        rawFallback.group_generation > entry.source.generation)
    ) {
      throw new TypeError(
        "capture checkpoint jsonl_raw_fallback state is invalid",
      );
    }
    if (rawFallback !== undefined) entry.raw_fallback = rawFallback;
    const openTurn = readJsonlOpenTurn<ClaudeCodeOpenTurn>(persisted?.state);
    if (openTurn !== undefined) entry.open_turn = openTurn;
    if (
      inflightSource !== undefined &&
      (entry.source === undefined ||
        pageStart === undefined ||
        inflightSource.page_start_offset !== pageStart.offset ||
        inflightSource.boundary_offset !== pageStart.offset ||
        inflightSource.page_through_offset === undefined ||
        inflightSource.page_sha256 === undefined ||
        inflightSource.identity !== entry.source.identity ||
        inflightSource.generation !== entry.source.generation ||
        (entry.source.page_through_offset !== undefined &&
          inflightSource.page_through_offset <
            entry.source.page_through_offset))
    ) {
      throw new TypeError(
        "capture checkpoint jsonl_inflight_source state is invalid",
      );
    }
    offsetMap.set(path, entry);
    return entry;
  }

  async function saveCheckpoint(
    path: string,
    entry: ClaudeCodeOffsetEntry,
    inspection: JsonlSourceInspection,
    pageStart?: ClaudeCodePageStart,
    inflightInspection?: JsonlSourceInspection,
  ): Promise<void> {
    if (inspection.boundary_offset !== entry.offset) {
      throw new RangeError(
        "JSONL checkpoint proof offset does not match entry",
      );
    }
    const source = makeJsonlCheckpointSource(
      inspection,
      entry.source?.generation ?? 0,
    );
    const inflightSource =
      inflightInspection === undefined
        ? undefined
        : makeJsonlCheckpointSource(
            inflightInspection,
            entry.source?.generation ?? 0,
          );
    // Only a stored event moves this, and only a move back forgets it.
    const lastTimestamp =
      entry.last_timestamp ??
      lastTimestampAt(entry.offset, offsetMap.get(path));
    await storage.upsertCaptureCheckpoint({
      extractor: CLAUDE_CODE_CHECKPOINT_NAMESPACE,
      resource: path,
      position: entry.offset,
      ...(entry.turn_index >= 0 ? { ordinal: entry.turn_index } : {}),
      state: {
        jsonl_source: source,
        ...(inflightSource !== undefined
          ? { jsonl_inflight_source: inflightSource }
          : {}),
        ...(pageStart !== undefined ? { jsonl_page_start: pageStart } : {}),
        ...(entry.raw_fallback !== undefined
          ? { jsonl_raw_fallback: entry.raw_fallback }
          : {}),
        ...(entry.open_turn !== undefined
          ? { jsonl_open_turn: entry.open_turn }
          : {}),
        ...(lastTimestamp !== undefined
          ? { jsonl_last_timestamp: lastTimestamp }
          : {}),
      },
      updated_at: new Date().toISOString(),
    });
    const cached: ClaudeCodeOffsetEntry = { ...entry, source };
    if (lastTimestamp !== undefined) cached.last_timestamp = lastTimestamp;
    if (pageStart !== undefined) cached.page_start = pageStart;
    else delete cached.page_start;
    if (inflightSource !== undefined) cached.inflight_source = inflightSource;
    else delete cached.inflight_source;
    offsetMap.set(path, cached);
  }

  async function rewindChangedRead(
    path: string,
    durableEntry: ClaudeCodeOffsetEntry,
    sourceAtDurableEntry: JsonlSourceInspection,
    discontinuity: Exclude<ReturnType<typeof classifyJsonlDiscontinuity>, null>,
    changedInspection: JsonlSourceInspection,
    retryAtDurableBoundary: boolean,
  ): Promise<void> {
    if (sourceAtDurableEntry.boundary_offset !== durableEntry.offset) {
      throw new Error("latest durable JSONL proof does not match its entry");
    }
    const boundedPageStart =
      !retryAtDurableBoundary &&
      discontinuity === "page_rewritten" &&
      durableEntry.page_start !== undefined &&
      changedInspection.size >= durableEntry.page_start.offset
        ? durableEntry.page_start
        : undefined;
    const retryOffset = retryAtDurableBoundary
      ? durableEntry.offset
      : (boundedPageStart?.offset ?? 0);
    const current = retryAtDurableBoundary
      ? changedInspection
      : await inspectJsonlSource(path, retryOffset);
    if (current.boundary_offset !== retryOffset) {
      throw new Error("JSONL recovery proof does not match its retry offset");
    }
    const generation = (durableEntry.source?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation)) {
      throw new RangeError(
        "JSONL source generation exceeds safe integer range",
      );
    }
    const retry: ClaudeCodeOffsetEntry = {
      offset: retryOffset,
      turn_index: retryAtDurableBoundary
        ? durableEntry.turn_index
        : (boundedPageStart?.turn_index ?? durableEntry.turn_index),
      source: makeJsonlCheckpointSource(current, generation),
      ...openState(retryAtDurableBoundary ? durableEntry : boundedPageStart),
    };
    await saveCheckpoint(path, retry, current);
    log.warn("jsonl_read_retry", {
      path,
      retry_offset: retryOffset,
      generation,
      classification: discontinuity,
      durable_boundary: retryAtDurableBoundary,
    });
  }

  async function handleJsonlChange(path: string): Promise<void> {
    const projectIdentityCache = createBoundedResourceCache<{
      canonicalRoot: string;
      projectKey: string;
    }>();
    const projectIdentityFor = async (observedRoot: string) => {
      const cached = projectIdentityCache.get(observedRoot);
      if (cached !== undefined) return cached;
      const canonicalRoot = await resolveCanonicalRoot(observedRoot);
      const resolved = {
        canonicalRoot,
        projectKey: projectKeyForCanonicalRoot(canonicalRoot),
      };
      projectIdentityCache.set(observedRoot, resolved);
      return resolved;
    };
    let cur = await loadCheckpoint(path);
    const previousOffset = cur.offset;
    const resumeProof = await inspectJsonlCheckpointProof(
      path,
      cur.offset,
      cur.source,
      cur.inflight_source,
    );
    if (resumeProof.status === "unstable") {
      throw new JsonlSourceChangedError(path);
    }
    let sourceAtResume = resumeProof.inspection;
    if (resumeProof.status === "changed") {
      const { discontinuity, retry_at_durable_boundary: retryAtDurable } =
        resumeProof;
      const generation = (cur.source?.generation ?? 0) + 1;
      const boundedPageStart =
        !retryAtDurable &&
        discontinuity === "page_rewritten" &&
        cur.page_start !== undefined &&
        sourceAtResume.size >= cur.page_start.offset
          ? cur.page_start
          : undefined;
      const resetOffset = retryAtDurable
        ? cur.offset
        : (boundedPageStart?.offset ?? 0);
      sourceAtResume = retryAtDurable
        ? resumeProof.inspection
        : await inspectJsonlSource(path, resetOffset);
      const keptTimestamp = lastTimestampAt(resetOffset, cur);
      const reset: ClaudeCodeOffsetEntry = {
        offset: resetOffset,
        turn_index: retryAtDurable
          ? cur.turn_index
          : (boundedPageStart?.turn_index ?? cur.turn_index),
        source: makeJsonlCheckpointSource(sourceAtResume, generation),
        ...openState(retryAtDurable ? cur : boundedPageStart),
        ...(keptTimestamp !== undefined
          ? { last_timestamp: keptTimestamp }
          : {}),
      };
      cur = reset;
      // Persist the new generation before emitting anything, so that an
      // interrupted pass is replayed as the same re-read.
      await saveCheckpoint(path, cur, sourceAtResume);
      log.warn("jsonl_source_reset", {
        path,
        classification: discontinuity,
        previous_offset: previousOffset,
        current_size: sourceAtResume.size,
        reset_offset: resetOffset,
        generation,
        durable_boundary: retryAtDurable,
      });
    }
    // Keep the catch path aligned with the checkpoint that actually reached
    // storage. A snapshot wrapper can reject during its post-operation check
    // after saveCheckpoint has already committed, so `cur` is not necessarily
    // the latest durable boundary by the time control reaches the catch.
    let latestDurableEntry = cur;
    let latestDurableInspection = sourceAtResume;
    // A checkpoint that still names an inflight page was interrupted while
    // storing it; replay that exact page so every segment gets its old key.
    const replayThrough = cur.inflight_source?.page_through_offset;
    const { turns, newOffset, readSnapshot, open, rawRecord } =
      await extractClaudeCodeTurns(path, cur.offset, {
        ...(cur.open_turn !== undefined ? { open: cur.open_turn } : {}),
        ...(replayThrough !== undefined && replayThrough > cur.offset
          ? { replayThrough }
          : {}),
        ...(cur.raw_fallback !== undefined ? { inRawRecord: true } : {}),
      });
    try {
      await assertJsonlSourceSnapshotCurrent(path, sourceAtResume);
      const pageStart: ClaudeCodePageStart | undefined =
        readSnapshot === undefined ? cur.page_start : claudeCodePageStart(cur);
      const inflightInspection =
        readSnapshot === undefined
          ? undefined
          : readSnapshot.sourceAt(cur.offset, readSnapshot.through_offset);
      const durableStartInspection =
        readSnapshot === undefined
          ? undefined
          : readSnapshot.sourceAt(cur.offset);
      if (readSnapshot !== undefined) {
        await assertJsonlReadSnapshotCurrent(path, readSnapshot);
        await withJsonlReadSnapshot(path, readSnapshot, async () => {
          await saveCheckpoint(
            path,
            cur,
            durableStartInspection!,
            pageStart,
            inflightInspection,
          );
          latestDurableEntry = offsetMap.get(path) ?? cur;
          latestDurableInspection = durableStartInspection!;
        });
      }
      if (readSnapshot !== undefined && rawRecord !== undefined) {
        await storeOversizedRecordPage({
          path,
          snapshot: readSnapshot,
          record: rawRecord,
          fallback: cur.raw_fallback,
          generation: cur.source?.generation ?? 0,
          namespace: CLAUDE_CODE_CHECKPOINT_NAMESPACE,
          extractor: "claude-code",
          storage,
          policy: capturePolicy,
          log,
          save: async (inspection, fallback) => {
            const entry: ClaudeCodeOffsetEntry = {
              ...cur,
              offset: inspection.boundary_offset,
            };
            if (fallback !== undefined) entry.raw_fallback = fallback;
            else delete entry.raw_fallback;
            await saveCheckpoint(path, entry, inspection, pageStart);
            latestDurableEntry = offsetMap.get(path) ?? entry;
            latestDurableInspection = inspection;
          },
        });
        return;
      }
      let nextTurnIndex = cur.turn_index + 1;
      let lastTimestamp = cur.last_timestamp;
      for (const turn of turns) {
        const turnSnapshot = readSnapshot?.rangeAt(
          readSnapshot.first_offset,
          turn.byte_offset,
        );
        const metadata: Record<string, unknown> = {
          project: turn.project,
          session_id: turn.session_id,
          turn_index: nextTurnIndex,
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
        if (turn.initiator !== undefined)
          metadata["initiator"] = turn.initiator;
        if (turn.thread_id !== undefined)
          metadata["thread_id"] = turn.thread_id;
        if (turn.root_thread_id !== undefined)
          metadata["root_thread_id"] = turn.root_thread_id;
        if (turn.thread_kind !== undefined)
          metadata["thread_kind"] = turn.thread_kind;
        if (turn.agent_id !== undefined) metadata["agent_id"] = turn.agent_id;
        if (turn.had_tool_use) metadata["had_tool_use"] = true;
        if (turn.repo_root !== undefined)
          metadata["repo_root"] = turn.repo_root;
        if (turn.repo_root !== undefined) {
          const projectIdentity = await projectIdentityFor(turn.repo_root);
          metadata["canonical_root"] = projectIdentity.canonicalRoot;
          metadata["project_key"] = projectIdentity.projectKey;
        }
        if (turn.files_referenced !== undefined)
          metadata["files_referenced"] = turn.files_referenced;
        if (turn.tool_calls !== undefined)
          metadata["tool_calls"] = turn.tool_calls;
        if (turn.tool_call_total !== undefined)
          metadata["tool_call_total"] = turn.tool_call_total;
        if (turn.tool_calls_truncated === true)
          metadata["tool_calls_truncated"] = true;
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
          // Stale (boot-scanned) turn: probe refused, but JSONL gitBranch is
          // the branch the CC client recorded at turn time — strictly better
          // provenance than nothing. Emit a partial GitState with fresh:false
          // so consumers see a uniform shape with Codex's session_meta
          // backfill. head_sha + dirty_count remain unrecoverable: CC JSONL
          // doesn't record commit sha, and dirty status is point-in-time only.
          metadata["git_state"] = {
            captured_at: turn.timestamp,
            fresh: false,
            branch: turn.git_branch_jsonl,
          };
        }
        const branch =
          turn.git_branch_jsonl ?? (await readBranch(turn.repo_root));
        if (branch !== undefined) metadata["branch"] = branch;
        const dedupeParts: (string | number)[] = [
          path,
          turn.session_id,
          turn.byte_offset,
        ];
        const generation = cur.source?.generation ?? 0;
        if (generation > 0) metadata["source_generation"] = generation;
        // Parts of one record share its segment's end offset.
        if (turn.parts_after !== undefined) {
          dedupeParts.push(`parts-after:${turn.parts_after}`);
          metadata["parts_after"] = turn.parts_after;
        }
        log.info("candidate", {
          session_id: turn.session_id,
          turn_index: nextTurnIndex,
        });
        const previousTimestamp = lastTimestamp;
        const storeTurn = () =>
          storeJsonlTurn({
            extractor: "claude-code",
            position: dedupeParts,
            generation,
            candidate: {
              source: `fs:${path}`,
              timestamp: turn.timestamp,
              content: `USER: ${turn.user_message}\n\nASSISTANT: ${turn.assistant_message}`,
              metadata,
            },
            previousTimestamp,
            storage,
            policy: capturePolicy,
          });
        const { result, timestamp } =
          turnSnapshot === undefined
            ? await storeTurn()
            : await withJsonlReadSnapshot(path, turnSnapshot, storeTurn);
        lastTimestamp = timestamp;
        if (result.accepted) {
          nextTurnIndex += 1;
        } else {
          log.warn("candidate_rejected", { reason: result.reason, path });
        }
        // Checkpoint each processed turn so a later mid-batch failure resumes
        // after durable work instead of replaying the whole batch. A segment
        // is durable once its last part is.
        if (turn.parts_after !== undefined) continue;
        const checkpoint: ClaudeCodeOffsetEntry = {
          offset: turn.byte_offset,
          turn_index: nextTurnIndex - 1,
          source: cur.source,
          last_timestamp: lastTimestamp,
          ...(turn.open !== undefined ? { open_turn: turn.open } : {}),
        };
        const turnInspection =
          readSnapshot?.sourceAt(turn.byte_offset) ?? sourceAtResume;
        const persistTurn = async () => {
          await saveCheckpoint(
            path,
            checkpoint,
            turnInspection,
            pageStart,
            inflightInspection,
          );
          latestDurableEntry = offsetMap.get(path) ?? checkpoint;
          latestDurableInspection = turnInspection;
        };
        if (turnSnapshot === undefined) {
          await persistTurn();
        } else {
          await withJsonlReadSnapshot(path, turnSnapshot, persistTurn);
        }
      }
      await assertJsonlSourceSnapshotCurrent(path, sourceAtResume);
      const pageCheckpoint: ClaudeCodeOffsetEntry = {
        offset: newOffset,
        turn_index: nextTurnIndex - 1,
        source: cur.source,
        ...(cur.raw_fallback !== undefined
          ? { raw_fallback: cur.raw_fallback }
          : {}),
        ...(open !== undefined ? { open_turn: open } : {}),
      };
      const pageInspection =
        readSnapshot?.sourceAt(newOffset) ?? sourceAtResume;
      const persistPage = async () => {
        await saveCheckpoint(path, pageCheckpoint, pageInspection, pageStart);
        latestDurableEntry = offsetMap.get(path) ?? pageCheckpoint;
        latestDurableInspection = pageInspection;
      };
      if (readSnapshot === undefined) {
        await persistPage();
      } else {
        await withJsonlReadSnapshot(path, readSnapshot, persistPage);
      }
      await assertJsonlSourceSnapshotCurrent(path, sourceAtResume);
    } catch (err) {
      if (!(err instanceof JsonlSourceChangedError)) throw err;
      const recoveryProof = await inspectJsonlCheckpointProof(
        path,
        latestDurableEntry.offset,
        latestDurableEntry.source,
        latestDurableEntry.inflight_source,
      );
      // A settled append beyond the page is current, while a proof that raced
      // a writer is unstable. Neither may mutate the generation/checkpoint;
      // the serialized queue will retry under the existing deterministic key.
      if (recoveryProof.status !== "changed") throw err;
      await rewindChangedRead(
        path,
        latestDurableEntry,
        latestDurableInspection,
        recoveryProof.discontinuity,
        recoveryProof.inspection,
        recoveryProof.retry_at_durable_boundary,
      );
      throw err;
    }
  }

  const handle = await wireJsonlExtractor({
    prefix: projectsPrefix,
    offsetMap,
    handle: handleJsonlChange,
    getPersistedOffset: async (path) => (await loadCheckpoint(path)).offset,
    isCheckpointCurrent: async (path) => {
      const checkpoint = await loadCheckpoint(path);
      if (checkpoint.source === undefined) return false;
      const proof = await inspectJsonlCheckpointProof(
        path,
        checkpoint.offset,
        checkpoint.source,
        checkpoint.inflight_source,
      );
      return proof.status === "current";
    },
    log,
  });
  log.info("started", { projectsPrefix });
  return {
    initialCatchUp: handle.initialCatchUp,
    getHealth: handle.getHealth,
    stop: async () => {
      await handle.stop();
      log.info("stopped", {});
    },
    probeFreshness: handle.probeFreshness,
  };
}
