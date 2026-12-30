import { rmSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startClaudeCodeExtractor } from "../../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../../src/capture/extractors/codex.js";
import type { ExtractorHandle } from "../../../src/capture/extractors/_shared.js";
import { resolveCanonicalRoot } from "../../../src/project-identity.js";
import { tmpDir } from "../../fixtures/jsonl.js";
import { seedClaudeSession, seedCodexSession } from "../../fixtures/sessions.js";
import { captureStdout } from "../../fixtures/stdout.js";
import { allEvents, TestStorage } from "../../fixtures/storage.js";

vi.mock("../../../src/project-identity.js", async (original) => {
  const actual =
    await original<typeof import("../../../src/project-identity.js")>();
  return {
    ...actual,
    resolveCanonicalRoot: vi.fn(actual.resolveCanonicalRoot),
  };
});

const FILES = 6;
const turns = [{ user: "Q", assistant: "A" }];
const sessionId = (index: number): string =>
  `019f5f43-20f0-7000-8000-${String(index).padStart(12, "0")}`;

describe.each([
  {
    name: "Claude Code",
    seed: (dir: string, index: number, cwd: string) =>
      seedClaudeSession(dir, { id: sessionId(index), cwd, turns }),
    start: (storage: TestStorage, dir: string) =>
      startClaudeCodeExtractor(storage, { projectsPrefix: `${dir}/` }),
  },
  {
    name: "Codex",
    seed: (dir: string, index: number, cwd: string) =>
      seedCodexSession(dir, { id: sessionId(index), cwd, turns }),
    start: (storage: TestStorage, dir: string) =>
      startCodexExtractor(storage, { sessionsPrefix: `${dir}/` }),
  },
])("$name: the project of a working directory", ({ seed, start }) => {
  let dir: string | null = null;
  let handle: ExtractorHandle | null = null;
  let captured: ReturnType<typeof captureStdout> | null = null;

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    captured?.restore();
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    vi.mocked(resolveCanonicalRoot).mockClear();
  });

  it("is resolved once for the session files that ran there, not once a file", async () => {
    dir = tmpDir("echo-project-lookups-");
    for (let index = 0; index < FILES; index += 1) {
      seed(dir, index, index === 0 ? "/Users/x/other" : "/Users/x/proj");
    }
    captured = captureStdout();
    const storage = new TestStorage();

    handle = await start(storage, dir);
    await handle.initialCatchUp;

    const stored = await allEvents(storage);
    expect(stored).toHaveLength(FILES);
    for (const event of stored) {
      const root = String(event.metadata?.["canonical_root"]);
      expect(root.toLowerCase()).toBe(
        String(event.metadata?.["repo_root"]).toLowerCase(),
      );
      expect(event.metadata?.["project_key"]).toBe(`local:workspace:${root}`);
    }
    expect(
      vi.mocked(resolveCanonicalRoot).mock.calls.map(([root]) => root).sort(),
    ).toEqual(["/Users/x/other", "/Users/x/proj"]);
  });
});
