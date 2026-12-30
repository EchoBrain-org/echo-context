import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startClaudeCodeExtractor } from "../../../src/capture/extractors/claude-code.js";
import { startCodexExtractor } from "../../../src/capture/extractors/codex.js";
import type { ExtractorHandle } from "../../../src/capture/extractors/_shared.js";
import type { CaptureEvent, Storage } from "../../../src/storage/interface.js";
import { SqliteStorage } from "../../../src/storage/sqlite.js";
import { tmpDir, waitFor } from "../../fixtures/jsonl.js";
import {
  seedClaudeSession,
  seedCodexSession,
  type SeedTurn,
} from "../../fixtures/sessions.js";
import { captureStdout } from "../../fixtures/stdout.js";
import { allEvents } from "../../fixtures/storage.js";

// Recovery is the shared lifecycle's, so every case here runs against both
// providers and expects the same of each. Where the two really differ the
// case says so.

const SESSION = "019f5f43-20f0-7000-8000-000000000001";

interface Provider {
  name: string;
  /** The extractor's capture-checkpoint namespace. */
  namespace: string;
  /** Write the session file whole and return its path. */
  seed: (root: string, turns: SeedTurn[]) => string;
  start: (storage: Storage, root: string) => Promise<ExtractorHandle>;
}

const providers: Provider[] = [
  {
    name: "Claude Code",
    namespace: "claude_code",
    seed: (root, turns) => seedClaudeSession(root, { id: SESSION, turns }),
    start: (storage, root) =>
      startClaudeCodeExtractor(storage, { projectsPrefix: root }),
  },
  {
    name: "Codex",
    namespace: "codex",
    seed: (root, turns) => seedCodexSession(root, { id: SESSION, turns }),
    start: (storage, root) =>
      startCodexExtractor(storage, { sessionsPrefix: root }),
  },
];

const text = (turn: SeedTurn): string =>
  `USER: ${turn.user ?? ""}\n\nASSISTANT: ${turn.assistant ?? ""}`;

const THREE: SeedTurn[] = [
  { user: "Q1", assistant: "A1" },
  {
    user: "Q2",
    assistant: "A2",
    tool: { name: "Bash", args: { command: "ls" }, output: "a.txt" },
  },
  { user: "Q3", assistant: "A3" },
];
const FOURTH: SeedTurn = { user: "Q4", assistant: "A4" };

/** A process that is killed: the write it was about to make never happens,
 * and it does nothing afterwards. */
class KilledStorage extends SqliteStorage {
  writes = 0;

  constructor(
    path: string,
    private readonly killedBeforeWrite: number,
  ) {
    super(path);
  }

  private get dead(): boolean {
    return this.writes >= this.killedBeforeWrite;
  }

  private alive(): void {
    if (this.dead) throw new Error("the process was killed");
  }

  override async append(
    event: Omit<CaptureEvent, "id">,
    options?: Parameters<SqliteStorage["append"]>[1],
  ) {
    this.writes += 1;
    this.alive();
    return super.append(event, options);
  }

  override async upsertCaptureCheckpoint(
    input: Parameters<SqliteStorage["upsertCaptureCheckpoint"]>[0],
  ) {
    this.writes += 1;
    this.alive();
    return super.upsertCaptureCheckpoint(input);
  }

  override async getCaptureCheckpoint(
    key: Parameters<SqliteStorage["getCaptureCheckpoint"]>[0],
  ) {
    this.alive();
    return super.getCaptureCheckpoint(key);
  }
}

/** Runs `change` once, straight after the first turn's checkpoint is stored. */
class ChangeAfterFirstTurnCheckpoint extends SqliteStorage {
  private changed = false;

  constructor(private readonly change: () => void) {
    super(":memory:");
  }

  override async upsertCaptureCheckpoint(
    input: Parameters<SqliteStorage["upsertCaptureCheckpoint"]>[0],
  ) {
    const checkpoint = await super.upsertCaptureCheckpoint(input);
    if (
      !this.changed &&
      input.ordinal === 0 &&
      input.state?.["jsonl_inflight_source"] !== undefined
    ) {
      this.changed = true;
      this.change();
    }
    return checkpoint;
  }
}

/** Stores the second turn and then fails, until told to stop failing: a
 * process that died between storing a turn and writing its checkpoint. */
class FailsAfterStoringSecondTurn extends SqliteStorage {
  failing = true;
  private appends = 0;

  constructor() {
    super(":memory:");
  }

  override async append(
    event: Omit<CaptureEvent, "id">,
    options?: Parameters<SqliteStorage["append"]>[1],
  ) {
    const id = await super.append(event, options);
    this.appends += 1;
    if (this.failing && this.appends >= 2) {
      throw new Error("died after the append, before the checkpoint");
    }
    return id;
  }
}

/** Runs `change` and fails, once, in place of storing the second turn. */
class ChangeAndFailOnSecondTurn extends SqliteStorage {
  private appends = 0;

  constructor(private readonly change: () => void) {
    super(":memory:");
  }

  override async append(
    event: Omit<CaptureEvent, "id">,
    options?: Parameters<SqliteStorage["append"]>[1],
  ) {
    this.appends += 1;
    if (this.appends === 2) {
      this.change();
      throw new Error("append failed after the file was rewritten");
    }
    return super.append(event, options);
  }
}

describe.each(providers)("$name: recovery", (provider) => {
  let dir: string;
  let root: string;
  let handle: ExtractorHandle | null = null;
  let storage: SqliteStorage | null = null;
  let captured: ReturnType<typeof captureStdout>;

  beforeEach(() => {
    dir = tmpDir("echo-recovery-");
    root = `${dir}/sessions/`;
    mkdirSync(root, { recursive: true });
    captured = captureStdout();
  });

  afterEach(async () => {
    await handle?.stop();
    handle = null;
    storage?.close();
    storage = null;
    captured.restore();
    rmSync(dir, { recursive: true, force: true });
  });

  /** One whole pass over the session file by a freshly started daemon. */
  async function pass(on: SqliteStorage): Promise<void> {
    handle = await provider.start(on, root);
    await handle.initialCatchUp;
    await handle.stop();
    handle = null;
  }

  async function start<S extends SqliteStorage>(on: S): Promise<S> {
    storage = on;
    handle = await provider.start(on, root);
    return on;
  }

  async function restart(): Promise<void> {
    await handle?.stop();
    handle = await provider.start(storage!, root);
  }

  async function checkpoint(of: Storage, path: string) {
    return (await of.getCaptureCheckpoint({
      extractor: provider.namespace,
      resource: path,
    }))!;
  }

  const generation = async (of: Storage, path: string): Promise<unknown> =>
    ((await checkpoint(of, path)).state["jsonl_source"] as { generation: number })
      .generation;

  const contents = async (of: Storage): Promise<string[]> =>
    (await allEvents(of, { order: "asc" })).map((event) => event.content);

  const logged = (message: string): Record<string, unknown>[] =>
    captured.writes
      .join("")
      .split("\n")
      .filter((line) => line.includes(`"message":"${message}"`))
      .map(
        (line) =>
          (JSON.parse(line) as { payload: Record<string, unknown> }).payload,
      );

  /** What a run left behind, without the file's modification time, which
   * differs between two writes of the same file. */
  async function left(database: string, path: string) {
    const from = new SqliteStorage(database);
    try {
      const events = await allEvents(from, { order: "asc" });
      const at = await checkpoint(from, path);
      return {
        events: events.map(({ id, timestamp, content, metadata }) => ({
          id,
          timestamp,
          content,
          metadata: { ...metadata, mtime: undefined },
        })),
        position: at.position,
        ordinal: at.ordinal,
        generation: (at.state["jsonl_source"] as { generation: number })
          .generation,
        last_timestamp: at.state["jsonl_last_timestamp"],
        inflight: at.state["jsonl_inflight_source"],
      };
    } finally {
      from.close();
    }
  }

  it("resumes a pass killed at any of its storage writes without losing or repeating a turn, and reads on into what was appended meanwhile", async () => {
    const database = (name: string): string => join(dir, `${name}.db`);

    provider.seed(root, THREE);
    const counting = new KilledStorage(database("count"), Infinity);
    await pass(counting);
    const writes = counting.writes;
    counting.close();
    // A page proof, then an event and a checkpoint a turn, then the page's end.
    expect(writes).toBe(2 + 2 * THREE.length);

    const path = provider.seed(root, [...THREE, FOURTH]);
    const whole = new SqliteStorage(database("whole"));
    await pass(whole);
    whole.close();
    const uninterrupted = await left(database("whole"), path);
    expect(uninterrupted.events.map((event) => event.content)).toEqual(
      [...THREE, FOURTH].map(text),
    );

    for (let killedBefore = 1; killedBefore <= writes; killedBefore += 1) {
      provider.seed(root, THREE);
      const name = `killed-${killedBefore}`;
      const killed = new KilledStorage(database(name), killedBefore);
      await pass(killed);
      killed.close();

      provider.seed(root, [...THREE, FOURTH]);
      const resumed = new SqliteStorage(database(name));
      await pass(resumed);
      resumed.close();

      expect([killedBefore, await left(database(name), path)]).toEqual([
        killedBefore,
        uninterrupted,
      ]);
    }
  });

  it("reads on to the end of the file after replaying a page of a killed pass that held nothing to store", async () => {
    const open: SeedTurn = { user: "Q1" };
    const answered: SeedTurn = { user: "Q1", assistant: "A1" };
    provider.seed(root, [open]);
    // The page is named in the checkpoint; its end is never written.
    const killed = new KilledStorage(join(dir, "context.db"), 2);
    await pass(killed);
    expect(killed.writes).toBe(2);
    killed.close();

    provider.seed(root, [answered]);
    const resumed = await start(new SqliteStorage(join(dir, "context.db")));
    await handle!.initialCatchUp;

    expect(await contents(resumed)).toEqual([text(answered)]);
  });

  it("goes back to the start of the page, under a new generation, when a turn it has already stored is rewritten during the pass", async () => {
    const long = "x".repeat(6_000);
    const rest: SeedTurn = { user: "Q2", assistant: "A2" };
    const path = provider.seed(root, [
      { user: `OLD${long}`, assistant: "A1" },
      rest,
    ]);
    const changed: SeedTurn = { user: `NEW${long}`, assistant: "A1" };

    const on = await start(
      new ChangeAfterFirstTurnCheckpoint(() => {
        provider.seed(root, [changed, rest]);
      }),
    );
    await waitFor(async () => (await contents(on)).includes(text(changed)));

    expect(await generation(on, path)).toBe(1);
    expect(logged("jsonl_read_retry")).toMatchObject([
      { retry_offset: 0, durable_boundary: false },
    ]);
  });

  it("goes back only to the last stored turn when what follows it is rewritten during the pass", async () => {
    const first: SeedTurn = { user: "Q1", assistant: "A1" };
    const path = provider.seed(root, [first, { user: "OLD2", assistant: "A2" }]);
    const changed: SeedTurn = { user: "NEW2", assistant: "A2" };

    const on = await start(
      new ChangeAfterFirstTurnCheckpoint(() => {
        provider.seed(root, [first, changed]);
      }),
    );
    await waitFor(async () => (await contents(on)).includes(text(changed)));

    expect(await contents(on)).toEqual([first, changed].map(text));
    const firstEnd = (await allEvents(on, { order: "asc" }))[0]!.metadata![
      "byte_offset"
    ];
    expect(await generation(on, path)).toBe(1);
    expect(logged("jsonl_read_retry")).toMatchObject([
      { retry_offset: firstEnd, durable_boundary: true },
    ]);
  });

  it("goes back to the start of the page when a later append fails and the file was rewritten under it", async () => {
    const long = "x".repeat(6_000);
    const rest: SeedTurn = { user: "Q2", assistant: "A2" };
    const path = provider.seed(root, [
      { user: `OLD${long}`, assistant: "A1" },
      rest,
    ]);
    const size = readFileSync(path).length;
    const changed: SeedTurn = { user: `NEW${long}`, assistant: "A1" };

    const on = await start(
      new ChangeAndFailOnSecondTurn(() => {
        provider.seed(root, [changed, rest]);
      }),
    );
    await handle!.initialCatchUp;
    await waitFor(async () => (await contents(on)).includes(text(changed)));

    expect(readFileSync(path).length).toBe(size);
    expect(handle!.getHealth().state).not.toBe("unhealthy");
    expect(await generation(on, path)).toBe(1);
  });

  it("keeps the page it was storing through a death between a turn and its checkpoint, and so sees that page rewritten when it comes back", async () => {
    const first: SeedTurn = { user: "Q1", assistant: "A1" };
    const path = provider.seed(root, [first, { user: "OLD2", assistant: "A2" }]);
    const size = readFileSync(path).length;
    const on = await start(new FailsAfterStoringSecondTurn());
    await waitFor(async () => (await on.count()) === 2);
    await waitFor(() => logged("handler_error").length > 0);
    await handle!.stop();
    handle = null;
    expect(
      (await checkpoint(on, path)).state["jsonl_inflight_source"],
    ).toBeDefined();

    const changed: SeedTurn = { user: "NEW2", assistant: "A2" };
    provider.seed(root, [first, changed, { user: "an open prompt" }]);
    expect(readFileSync(path).length).toBeGreaterThan(size);
    on.failing = false;
    await restart();
    await waitFor(
      async () =>
        (await contents(on)).includes(text(changed)) &&
        (await checkpoint(on, path)).state["jsonl_inflight_source"] ===
          undefined,
    );

    expect(await generation(on, path)).toBe(1);
    expect(
      (await contents(on)).filter((content) => content === text(first)),
    ).toHaveLength(1);
  });

  it("settles on the last stored turn when the page it died storing has since been cut back to exactly that turn", async () => {
    const path = provider.seed(root, [
      { user: "Q1", assistant: "A1" },
      { user: "Q2", assistant: "A2" },
    ]);
    const on = await start(new FailsAfterStoringSecondTurn());
    await waitFor(async () => (await on.count()) === 2);
    await waitFor(() => logged("handler_error").length > 0);
    await handle!.stop();
    handle = null;
    const before = await checkpoint(on, path);
    expect(before.state["jsonl_inflight_source"]).toBeDefined();
    const durable = before.position!;

    writeFileSync(path, readFileSync(path).subarray(0, durable));
    on.failing = false;
    await restart();
    await waitFor(
      async () =>
        (await checkpoint(on, path)).state["jsonl_inflight_source"] ===
        undefined,
    );

    expect((await checkpoint(on, path)).position).toBe(durable);
    expect(await generation(on, path)).toBe(1);
    expect(await on.count()).toBe(2);
  });

  it("stores nothing again, and keeps its generation, when only an open prompt after the last stored turn is taken away", async () => {
    const stored: SeedTurn = { user: "Q1", assistant: "A1" };
    const path = provider.seed(root, [stored, { user: "an open prompt" }]);
    const on = await start(new SqliteStorage(":memory:"));
    await waitFor(async () => (await on.count()) === 1);

    await handle!.stop();
    provider.seed(root, [stored]);
    await restart();
    await handle!.initialCatchUp;

    expect(await contents(on)).toEqual([text(stored)]);
    expect(await generation(on, path)).toBe(0);
  });
});
