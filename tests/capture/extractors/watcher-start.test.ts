import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, watch } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startClaudeCodeExtractor } from "../../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../../src/capture/extractors/codex.js";
import type { ExtractorHandle } from "../../../src/capture/extractors/_shared.js";
import { tmpDir, waitFor } from "../../fixtures/jsonl.js";
import { seedClaudeSession, seedCodexSession } from "../../fixtures/sessions.js";
import { captureStdout } from "../../fixtures/stdout.js";
import { allEvents, TestStorage } from "../../fixtures/storage.js";

// A watcher that never delivers an event, as the real one does not for a
// moment after it is created. Whatever is stored here was found without one.
vi.mock("node:fs", async (original) => {
  const actual = await original<typeof import("node:fs")>();
  return {
    ...actual,
    watch: vi.fn(() =>
      Object.assign(new EventEmitter(), { close: () => undefined }),
    ),
  };
});

/** Well inside the minute the periodic check would take. */
const SOON_MS = 5_000;
const turns = [{ user: "Q", assistant: "A" }];
const SESSION = "019f5f43-20f0-7000-8000-000000000001";

describe.each([
  {
    name: "Claude Code",
    seed: (root: string) => seedClaudeSession(root, { id: SESSION, turns }),
    start: (storage: TestStorage, root: string) =>
      startClaudeCodeExtractor(storage, { projectsPrefix: `${root}/` }),
  },
  {
    name: "Codex",
    seed: (root: string) => seedCodexSession(root, { id: SESSION, turns }),
    start: (storage: TestStorage, root: string) =>
      startCodexExtractor(storage, { sessionsPrefix: `${root}/` }),
  },
])("$name: a session written with no watcher event", ({ seed, start }) => {
  let dir: string;
  let handle: ExtractorHandle | null = null;
  let captured: ReturnType<typeof captureStdout>;

  beforeEach(() => {
    dir = tmpDir("echo-watcher-start-");
    captured = captureStdout();
    vi.mocked(watch).mockClear();
  });

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    captured.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  it("is stored soon after start when it was written just after the watcher was created", async () => {
    const root = join(dir, "sessions");
    mkdirSync(root);
    const storage = new TestStorage();
    handle = await start(storage, root);
    await handle.initialCatchUp;
    expect(await storage.count()).toBe(0);

    seed(root);

    await waitFor(async () => (await storage.count()) === 1, SOON_MS);
    expect((await allEvents(storage))[0]!.content).toBe(
      "USER: Q\n\nASSISTANT: A",
    );
  });

  it("is stored soon after its folder appears, when there was no folder at start", async () => {
    const root = join(dir, "not-yet", "sessions");
    const storage = new TestStorage();
    handle = await start(storage, root);
    await handle.initialCatchUp;
    expect(handle.getHealth().sourceStatus).toBe("absent");
    expect(watch).not.toHaveBeenCalled();

    seed(root);

    await waitFor(async () => (await storage.count()) === 1, SOON_MS);
    expect(watch).toHaveBeenCalledTimes(1);
    expect(handle.getHealth().sourceStatus).toBe("active");
  });
});
