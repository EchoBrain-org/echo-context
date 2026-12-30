import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startClaudeCodeExtractor } from "../../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../../src/capture/extractors/codex.js";
import {
  MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES,
  type ExtractorHandle,
} from "../../../src/capture/extractors/_shared.js";
import {
  canonicalizePath,
  resolveRoot,
} from "../../../src/project-identity.js";
import { tmpDir, writeJsonl } from "../../fixtures/jsonl.js";
import { seedClaudeSession, seedCodexSession } from "../../fixtures/sessions.js";
import { captureStdout } from "../../fixtures/stdout.js";
import { allEvents, TestStorage } from "../../fixtures/storage.js";

vi.mock("../../../src/project-identity.js", async (original) => {
  const actual =
    await original<typeof import("../../../src/project-identity.js")>();
  return {
    ...actual,
    resolveRoot: vi.fn(actual.resolveRoot),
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
    vi.mocked(resolveRoot).mockClear();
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
      vi.mocked(resolveRoot).mock.calls.map(([root]) => root).sort(),
    ).toEqual(["/Users/x/other", "/Users/x/proj"]);
  });
});

describe("a project that git was too slow to give", () => {
  let dir: string | null = null;
  let handle: ExtractorHandle | null = null;
  let captured: ReturnType<typeof captureStdout> | null = null;
  const path = process.env["PATH"];

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    captured?.restore();
    process.env["PATH"] = path;
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
  });

  it("is not remembered for the other session files that ran there", async () => {
    dir = tmpDir("echo-project-slow-git-");
    const repository = join(dir, "mono");
    const packageDir = join(repository, "packages", "a");
    mkdirSync(packageDir, { recursive: true });
    execFileSync("git", ["init", "-q", repository]);
    // Without git, the nearest project file names the package, not the
    // repository.
    writeFileSync(join(packageDir, "package.json"), "{}");
    // A git that does not answer the first time it is asked.
    const git = execFileSync("/usr/bin/which", ["git"]).toString().trim();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\nif [ ! -e '${bin}/asked' ]; then touch '${bin}/asked'; exec sleep 3; fi\nexec '${git}' "$@"\n`,
    );
    chmodSync(join(bin, "git"), 0o755);
    process.env["PATH"] = `${bin}:${path}`;
    const sessions = join(dir, "sessions");
    for (let index = 0; index < 4; index += 1) {
      seedClaudeSession(sessions, { id: sessionId(index), cwd: packageDir, turns });
    }
    captured = captureStdout();
    const storage = new TestStorage();

    handle = await startClaudeCodeExtractor(storage, {
      projectsPrefix: `${sessions}/`,
    });
    await handle.initialCatchUp;

    const inRepository = await canonicalizePath(repository);
    const inPackage = await canonicalizePath(packageDir);
    const roots = (await allEvents(storage)).map(
      (event) => event.metadata?.["canonical_root"],
    );
    // Only the turn resolved while git was silent has the guess.
    expect(roots.sort()).toEqual([
      inRepository,
      inRepository,
      inRepository,
      inPackage,
    ]);
  }, 20_000);
});

describe("the projects remembered", () => {
  let dir: string | null = null;
  let handle: ExtractorHandle | null = null;
  let captured: ReturnType<typeof captureStdout> | null = null;

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    captured?.restore();
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    vi.mocked(resolveRoot).mockReset();
  });

  it("are capped however many directories sessions ran in", async () => {
    dir = tmpDir("echo-project-cap-");
    const first = "/Users/x/first";
    // One session that moves through more directories than are remembered,
    // and then returns to the first.
    const directories = [
      first,
      ...Array.from(
        { length: MAX_EXTRACTOR_RESOURCE_CACHE_ENTRIES },
        (_, index) => `/Users/x/directory-${index}`,
      ),
      first,
    ];
    const stamp = (index: number): string =>
      new Date(Date.UTC(2026, 7, 3, 20, 0, index)).toISOString();
    mkdirSync(join(dir, "p"));
    writeJsonl(
      join(dir, "p", `${sessionId(0)}.jsonl`),
      directories.flatMap((cwd, index) => [
        {
          type: "user",
          sessionId: sessionId(0),
          cwd,
          message: { role: "user", content: `Q${index}` },
          uuid: `u${index}`,
          timestamp: stamp(2 * index),
        },
        {
          type: "assistant",
          sessionId: sessionId(0),
          cwd,
          message: {
            role: "assistant",
            content: [{ type: "text", text: `A${index}` }],
            stop_reason: "end_turn",
          },
          uuid: `a${index}`,
          timestamp: stamp(2 * index + 1),
        },
      ]),
    );
    // No git: only how often each directory is asked about is measured.
    vi.mocked(resolveRoot).mockImplementation(async (path) => ({
      canonical_root: path,
      git_answered: true,
    }));
    captured = captureStdout();
    const storage = new TestStorage();

    handle = await startClaudeCodeExtractor(storage, {
      projectsPrefix: `${dir}/`,
    });
    await handle.initialCatchUp;

    expect(await allEvents(storage)).toHaveLength(directories.length);
    // Only a cache that dropped the first directory asks about it again.
    expect(
      vi.mocked(resolveRoot).mock.calls.filter(([path]) => path === first),
    ).toHaveLength(2);
  }, 30_000);
});
