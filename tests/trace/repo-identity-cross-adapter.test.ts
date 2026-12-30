// For one checkout with a shared git remote, every repo-bearing source must
// resolve the repo to the same canonical identity, the normalized remote
// URL. Repo identity is descriptive scope, not thread membership. These
// tests drive the real normalize and cluster path.

import { describe, expect, it } from 'vitest';
import {
  artifactKey,
  buildGraph,
  connectedComponents,
} from '../../src/trace/cluster.js';
import { normalizeRemoteUrl } from '../../src/normalize/artifacts.js';
import { normalizeEvent } from '../../src/context-adapters/normalization.js';
import type { ArtifactRef, NormalizedContextEvent } from '../../src/normalize/types.js';
import type { CaptureEvent } from '../../src/storage/interface.js';

function normalizeEvents(events: readonly CaptureEvent[]): NormalizedContextEvent[] {
  return events.flatMap((event) => normalizeEvent(event) ?? []);
}

const SHARED_REMOTE = 'https://github.com/example/demo-repo.git';
const POSIX_ROOT = '/Users/dev/Desktop/demo-repo';
const SHARED_REL = 'src/reader.ts';
const POSIX_FILE = `${POSIX_ROOT}/${SHARED_REL}`;

const T_CC = '2026-05-07T06:03:42.830Z';
const T_CODEX = '2026-05-07T06:05:03.649Z';
const T_GIT = '2026-05-07T06:07:12.000Z';

// The remote is supplied in several plausible metadata locations so the
// assertion targets the contract, not one field.
function claudeCodeEvent(overrides: Partial<CaptureEvent> = {}): CaptureEvent {
  return {
    id: 'evt_cc_repoid',
    source:
      'fs:/Users/dev/.claude/projects/-Users-dev-Desktop-demo-repo/aaaa-bbbb.jsonl',
    timestamp: T_CC,
    content:
      'USER: where does the reader live?\n\nASSISTANT: src/reader.ts holds the reader.',
    metadata: {
      session_id: 'cc-session-1',
      turn_index: 3,
      had_tool_use: true,
      repo_root: POSIX_ROOT,
      files_referenced: [POSIX_FILE],
      branch: 'main',
      origin_url: SHARED_REMOTE,
      git: { origin_url: SHARED_REMOTE, branch: 'main' },
      git_state: {
        head_sha: '3aba18ae4163490fb3fdeba9fed60f35c0afd1f5',
        captured_at: T_CC,
        branch: 'main',
        dirty_count: 0,
        fresh: true,
        origin_url: SHARED_REMOTE,
      },
    },
    ...overrides,
  };
}

function codexEvent(overrides: Partial<CaptureEvent> = {}): CaptureEvent {
  return {
    id: 'evt_codex_repoid',
    source:
      'fs:/Users/dev/.codex/sessions/2026/05/07/rollout-2026-05-07T06-05-03-zzzz.jsonl',
    timestamp: T_CODEX,
    content:
      'USER: stream the reader\n\nASSISTANT: Done — src/reader.ts now streams.',
    metadata: {
      session_id: 'codex-session-1',
      turn_index: 7,
      cwd: POSIX_ROOT,
      repo_root: POSIX_ROOT,
      had_tool_use: true,
      files_referenced: [POSIX_FILE],
      git: {
        sha: 'b72be9555594790fc4289cdcfa70a7542851071c',
        branch: 'main',
        origin_url: SHARED_REMOTE,
      },
      codex: { source: 'cli', cli_version: '0.128.0', model_provider: 'openai', model: 'gpt-5.5' },
    },
    ...overrides,
  };
}

function gitEvent(overrides: Partial<CaptureEvent> = {}): CaptureEvent {
  return {
    id: 'evt_git_repoid',
    source: `git:${POSIX_ROOT}`,
    timestamp: T_GIT,
    content:
      'COMMIT 3aba18a: refactor reader\n\nExtract reader.\n\n--- DIFF ---\ndiff --git a/src/reader.ts b/src/reader.ts\n@@\n+export function read(p){return p;}',
    metadata: {
      sha: '3aba18ae4163490fb3fdeba9fed60f35c0afd1f5',
      author: 'Dev',
      files_changed: 1,
      additions: 1,
      deletions: 0,
      repo_root: POSIX_ROOT,
      branch: 'main',
      files_referenced: [POSIX_FILE],
      origin_url: SHARED_REMOTE,
      remote_url: SHARED_REMOTE,
      git: { origin_url: SHARED_REMOTE },
      git_state: { origin_url: SHARED_REMOTE, captured_at: T_GIT, fresh: true },
    },
    ...overrides,
  };
}

function repoArtifactOf(atom: NormalizedContextEvent): ArtifactRef {
  const repo = atom.artifacts.find((a) => a.type === 'repo');
  if (repo === undefined) {
    throw new Error(`atom ${atom.id} has no repo artifact`);
  }
  return repo;
}

function fileArtifactsOf(atom: NormalizedContextEvent): ArtifactRef[] {
  return atom.artifacts.filter((a) => a.type === 'file');
}

const CANONICAL_REPO_ID = normalizeRemoteUrl(SHARED_REMOTE);

describe('R1 — cross-adapter repo identity (shared remote → one identity)', () => {
  it('all three sources resolve the same checkout to the SAME canonical repo id', () => {
    const atoms = normalizeEvents([claudeCodeEvent(), codexEvent(), gitEvent()]);
    expect(atoms).toHaveLength(3);

    const repoIds = atoms.map((a) => repoArtifactOf(a).id);
    expect(new Set(repoIds).size).toBe(1);
    for (const id of repoIds) {
      expect(id).toBe(CANONICAL_REPO_ID);
    }
  });

  it('does not collapse two explicit coding roots merely because repo and file identity match', () => {
    const atoms = normalizeEvents([claudeCodeEvent(), codexEvent(), gitEvent()]);
    const graph = buildGraph(atoms, 4);
    const components = connectedComponents(graph);

    expect(components).toHaveLength(2);
    expect(components.map((component) => new Set(component.atom_ids))).toEqual(
      expect.arrayContaining([
        new Set(['evt_cc_repoid']),
        new Set(['evt_codex_repoid', 'evt_git_repoid']),
      ]),
    );
  });

  it('derived file artifacts for the same relative path share one repo-id prefix across tools', () => {
    const atoms = normalizeEvents([claudeCodeEvent(), codexEvent(), gitEvent()]);

    const fileKeys = atoms.map((atom) => {
      const files = fileArtifactsOf(atom);
      const match = files.find((f) => f.label === SHARED_REL || f.id.endsWith(`::${SHARED_REL}`));
      if (match === undefined) {
        throw new Error(`atom ${atom.id} has no file artifact for ${SHARED_REL}`);
      }
      return artifactKey(match);
    });

    expect(new Set(fileKeys).size).toBe(1);
    expect(fileKeys[0]).toContain(`${CANONICAL_REPO_ID}::${SHARED_REL}`);
  });

  it('keeps remote artifact identity machine-independent without merging distinct local projects', () => {
    const WINDOWS_ROOT = 'C:\\Users\\other\\repos\\demo-repo';
    const WINDOWS_FILE = `${WINDOWS_ROOT}\\src\\reader.ts`;

    const cc = claudeCodeEvent();
    const git = gitEvent();
    const codexOtherMachine = codexEvent({
      id: 'evt_codex_windows',
      metadata: {
        session_id: 'codex-session-win',
        turn_index: 2,
        cwd: WINDOWS_ROOT,
        repo_root: WINDOWS_ROOT,
        had_tool_use: true,
        files_referenced: [WINDOWS_FILE],
        git: { branch: 'main', origin_url: SHARED_REMOTE },
        codex: { source: 'cli', model_provider: 'openai', model: 'gpt-5.5' },
      },
    });

    const atoms = normalizeEvents([cc, git, codexOtherMachine]);
    expect(atoms).toHaveLength(3);

    const ids = atoms.map((a) => repoArtifactOf(a).id);
    expect(new Set(ids)).toEqual(new Set([CANONICAL_REPO_ID]));

    // Project partitioning is stricter than repo artifact identity: the POSIX
    // checkout stays together, while the Windows checkout is a distinct local
    // project and therefore remains a separate active-work component.
    const components = connectedComponents(buildGraph(atoms, 4));
    expect(components).toHaveLength(2);
    expect(components.map((component) => new Set(component.atom_ids))).toEqual(
      expect.arrayContaining([
        new Set(['evt_cc_repoid', 'evt_git_repoid']),
        new Set(['evt_codex_windows']),
      ]),
    );
  });
});
