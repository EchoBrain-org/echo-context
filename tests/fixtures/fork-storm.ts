import type { CaptureEvent } from '../../src/storage/interface.js';
import { SqliteStorage } from '../../src/storage/sqlite.js';

const SINCE = '2026-07-22T10:00:00.000Z';

interface ProjectFixture {
  name: 'echo_brain' | 'echo_context' | 'hdc';
  root: string;
  logicalTurns: number;
  inheritedCopies: number;
  threadSizes: number[];
}

const PROJECTS: readonly ProjectFixture[] = [
  {
    name: 'echo_brain',
    root: '/workspace/echo-brain',
    logicalTurns: 72,
    inheritedCopies: 282,
    threadSizes: [24, 24, 24],
  },
  {
    name: 'echo_context',
    root: '/workspace/echo-context',
    logicalTurns: 38,
    inheritedCopies: 55,
    threadSizes: [19, 19],
  },
  {
    name: 'hdc',
    root: '/workspace/hdc',
    logicalTurns: 13,
    inheritedCopies: 0,
    threadSizes: [7, 6],
  },
] as const;

export interface ForkStormFixture {
  store: SqliteStorage;
  rawObservations: number;
  expectedLogicalTurns: number;
  expectedCollapsedCopies: number;
  }

function projectKey(root: string): string {
  return `local:workspace:${root}`;
}

function threadForTurn(project: ProjectFixture, turnIndex: number): number {
  let cursor = 0;
  for (let index = 0; index < project.threadSizes.length; index += 1) {
    cursor += project.threadSizes[index]!;
    if (turnIndex < cursor) return index;
  }
  throw new RangeError(`turn ${turnIndex} exceeds ${project.name} thread oracle`);
}

function copiesPerTurn(project: ProjectFixture): number[] {
  const out = Array.from({ length: project.logicalTurns }, () => 0);
  for (let copy = 0; copy < project.inheritedCopies; copy += 1) {
    out[copy % project.logicalTurns] += 1;
  }
  return out;
}

function observedRoot(project: ProjectFixture, turnIndex: number): string {
  if (project.name !== 'hdc') return project.root;
  if (turnIndex < 8) return project.root;
  if (turnIndex < 11) return `${project.root}/console`;
  return `${project.root}/eval`;
}

function observation(input: {
  project: ProjectFixture;
  turnIndex: number;
  threadIndex: number;
  copyIndex: number;
  occurredAt: string;
  observedAt: string;
}): Omit<CaptureEvent, 'id'> {
  const { project, turnIndex, threadIndex, copyIndex, occurredAt, observedAt } = input;
  const rootThreadId = `${project.name}:root:${threadIndex}`;
  const isOriginal = copyIndex === 0;
  const physicalThreadId = isOriginal
    ? rootThreadId
    : `${rootThreadId}:fork:${turnIndex}:${copyIndex}`;
  const repoRoot = observedRoot(project, turnIndex);
  const source =
    project.name === 'echo_context'
      ? `fs:${repoRoot}/.claude/projects/benchmark/${physicalThreadId}.jsonl`
      : `fs:${repoRoot}/.codex/sessions/2026/07/22/${physicalThreadId}.jsonl`;
  return {
    source,
    timestamp: observedAt,
    content: `USER: Continue ${project.name} turn ${turnIndex}.\n\nASSISTANT: Completed turn ${turnIndex}.`,
    metadata: {
      session_id: physicalThreadId,
      turn_index: turnIndex,
      logical_turn_id: `${project.name}:turn:${turnIndex}`,
      occurred_at: occurredAt,
      observed_at: observedAt,
      observation_kind: isOriginal ? 'original' : 'inherited',
      initiator: 'human',
      thread_id: physicalThreadId,
      root_thread_id: rootThreadId,
      ...(isOriginal
        ? { thread_kind: 'root' }
        : {
            thread_kind: 'subagent',
            parent_thread_id: rootThreadId,
            agent_path: `${rootThreadId}/agent-${copyIndex}`,
            agent_depth: 1,
          }),
      repo_root: repoRoot,
      canonical_root: project.root,
      project_key: projectKey(project.root),
      files_referenced: [`${project.root}/src/shared.ts`],
      codex: {
        model_provider: 'openai',
        model: 'benchmark-synthetic',
      },
    },
  };
}

/** Build deterministic, synthetic source observations. No real session text or
 * local paths enter the fixture. `copyMultiplier` multiplies
 * inherited observations and leaves the same 123 logical turns. */
export async function buildForkStormFixture(copyMultiplier = 1): Promise<ForkStormFixture> {
  if (!Number.isInteger(copyMultiplier) || copyMultiplier < 1) {
    throw new RangeError('copyMultiplier must be a positive integer');
  }
  const store = new SqliteStorage(':memory:');
  let globalTurn = 0;
  let rawObservations = 0;
  let collapsedCopies = 0;

  for (const project of PROJECTS) {
    const copyCounts = copiesPerTurn(project);
    for (let turnIndex = 0; turnIndex < project.logicalTurns; turnIndex += 1) {
      const occurredMs = Date.parse(SINCE) + globalTurn * 60_000;
      const occurredAt = new Date(occurredMs).toISOString();
      const threadIndex = threadForTurn(project, turnIndex);
      const inheritedCount = copyCounts[turnIndex]! * copyMultiplier;
      for (let copyIndex = 0; copyIndex <= inheritedCount; copyIndex += 1) {
        const observedAt = new Date(occurredMs + copyIndex * 30_000).toISOString();
        const event = observation({
          project,
          turnIndex,
          threadIndex,
          copyIndex,
          occurredAt,
          observedAt,
        });
        // Use the ledger's ordinary UUID shape. Deterministic dedupe IDs are
        // longer SHA-256 strings and would make the wire size less
        // representative of live capture rows.
        await store.append(event);
        rawObservations += 1;
        if (copyIndex > 0) collapsedCopies += 1;
      }
      globalTurn += 1;
    }
  }

  return {
    store,
    rawObservations,
    expectedLogicalTurns: PROJECTS.reduce((sum, project) => sum + project.logicalTurns, 0),
    expectedCollapsedCopies: collapsedCopies,
  };
}
