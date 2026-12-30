import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FSWatcher } from "chokidar";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertJsonlReadSnapshotCurrent,
  assertJsonlSourceSnapshotCurrent,
  classifyJsonlDiscontinuity,
  inspectJsonlSource,
  JsonlSourceChangedError,
  makeJsonlCheckpointSource,
  MAX_JSONL_RAW_FRAGMENT_BYTES,
  MAX_JSONL_READ_BYTES,
  MAX_SEGMENT_TEXT_CHARS,
  nextEventTimestamp,
  readJsonlTail,
  segmentParts,
  visitJsonlRawFragments,
  wireJsonlExtractor,
  type ExtractorHandle,
} from "../../../src/capture/extractors/_shared.js";
import {
  buildToolCall,
  fitEventBudget,
} from "../../../src/capture/extractors/_turn_meta.js";
import {
  eventStoredBytes,
  STORAGE_PAYLOAD_PAGE_BYTES,
} from "../../../src/storage/budgets.js";
import type { Logger } from "../../../src/logging/index.js";
import { waitFor } from "../../fixtures/jsonl.js";

class FakeWatcher extends EventEmitter {
  closed = false;

  async close(): Promise<void> {
    this.closed = true;
  }

  asFsWatcher(): FSWatcher {
    return this as unknown as FSWatcher;
  }
}

const silentLog: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

describe("wireJsonlExtractor bounded startup", () => {
  const dirs: string[] = [];
  let handle: ExtractorHandle | null = null;

  afterEach(async () => {
    if (handle !== null) {
      await handle.stop();
      handle = null;
    }
    vi.useRealTimers();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("starts the watcher first, then streams only missing or changed boot files serially", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-boot-"));
    dirs.push(prefix);
    const nested = join(prefix, "nested");
    mkdirSync(nested);
    const unchanged = join(prefix, "unchanged.jsonl");
    const missing = join(prefix, "missing.jsonl");
    const changed = join(nested, "changed.jsonl");
    const ignored = join(nested, "ignored.txt");
    writeFileSync(unchanged, '{"old":true}\n');
    writeFileSync(missing, '{"new":true}\n');
    writeFileSync(changed, '{"one":1}\n{"two":2}\n');
    writeFileSync(ignored, "not jsonl");

    const offsetMap = new Map<string, { offset: number }>([
      [unchanged, { offset: statSync(unchanged).size }],
      [changed, { offset: 2 }],
    ]);
    const watcher = new FakeWatcher();
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    let releaseFirst: () => void = () => undefined;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted: () => void = () => undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });

    handle = await wireJsonlExtractor({
      prefix,
      offsetMap,
      log: silentLog,
      watcherFactory: () => watcher.asFsWatcher(),
      handle: async (path) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        calls.push(path);
        if (calls.length === 1) {
          markFirstStarted();
          await firstRelease;
        }
        offsetMap.set(path, { offset: statSync(path).size });
        active -= 1;
      },
    });

    expect(handle.getHealth()).toMatchObject({
      state: "starting",
      queueDepth: 0,
    });
    watcher.emit("ready");
    await firstStarted;
    expect(handle.getHealth().state).toBe("catching_up");

    releaseFirst();
    await handle.initialCatchUp;

    expect(new Set(calls)).toEqual(new Set([missing, changed]));
    expect(calls).toHaveLength(2);
    expect(maxActive).toBe(1);
    expect(handle.getHealth()).toEqual({
      state: "healthy",
      sourceStatus: "active",
      queueDepth: 0,
      overflowCount: 0,
      reconciliationPending: false,
      errorCount: 0,
      lastError: null,
    });

    await handle.stop();
    expect(watcher.closed).toBe(true);
    expect(handle.getHealth().state).toBe("stopped");
    handle = null;
  });

  it("coalesces duplicate paths, caps the pending queue, and reconciles overflow", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-overflow-"));
    dirs.push(prefix);
    const paths = ["one", "two", "three", "four"].map((name) =>
      join(prefix, `${name}.jsonl`),
    );
    const offsetMap = new Map<string, { offset: number }>();
    for (const path of paths) {
      writeFileSync(path, '{"before":true}\n');
      offsetMap.set(path, { offset: statSync(path).size });
    }

    const watcher = new FakeWatcher();
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    let releaseFirst: () => void = () => undefined;
    const firstRelease = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let markFirstStarted: () => void = () => undefined;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });

    handle = await wireJsonlExtractor({
      prefix,
      offsetMap,
      log: silentLog,
      maxPendingPaths: 2,
      reconciliationBatchSize: 1,
      watcherFactory: () => watcher.asFsWatcher(),
      handle: async (path) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        calls.push(path);
        if (calls.length === 1) {
          markFirstStarted();
          await firstRelease;
        }
        offsetMap.set(path, { offset: statSync(path).size });
        active -= 1;
      },
    });
    watcher.emit("ready");
    await handle.initialCatchUp;

    for (const path of paths) appendFileSync(path, '{"after":true}\n');
    watcher.emit("change", paths[0]);
    await firstStarted;
    watcher.emit("change", paths[0]);
    watcher.emit("change", paths[0]);
    watcher.emit("change", paths[1]);
    watcher.emit("change", paths[1]);
    watcher.emit("change", paths[2]);
    watcher.emit("change", paths[3]);

    expect(handle.getHealth().queueDepth).toBe(2);
    expect(handle.getHealth().overflowCount).toBeGreaterThanOrEqual(1);
    expect(handle.getHealth().reconciliationPending).toBe(true);

    releaseFirst();
    await waitFor(() => {
      const health = handle?.getHealth();
      return (
        health?.queueDepth === 0 &&
        health.reconciliationPending === false &&
        calls.includes(paths[3]!)
      );
    });

    expect(maxActive).toBe(1);
    expect(calls.filter((path) => path === paths[1])).toHaveLength(1);
    expect(calls).toEqual(expect.arrayContaining(paths));
    expect(handle.getHealth().queueDepth).toBeLessThanOrEqual(2);
  });

  it("probes the most recently used path every reconciliation interval, after the rotating batch", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-recent-"));
    dirs.push(prefix);
    const paths = ["one", "two", "three", "four"].map((name) =>
      join(prefix, `${name}.jsonl`),
    );
    const offsetMap = new Map<string, { offset: number }>();
    for (const path of paths) {
      writeFileSync(path, '{"before":true}\n');
      offsetMap.set(path, { offset: statSync(path).size });
    }
    const watcher = new FakeWatcher();
    const probed: string[] = [];
    const calls: string[] = [];
    handle = await wireJsonlExtractor({
      prefix,
      offsetMap,
      log: silentLog,
      reconciliationBatchSize: 1,
      watcherFactory: () => watcher.asFsWatcher(),
      isCheckpointCurrent: async (path) => {
        probed.push(path);
        return true;
      },
      handle: async (path) => {
        calls.push(path);
        offsetMap.set(path, { offset: statSync(path).size });
      },
    });
    watcher.emit("ready");
    await handle.initialCatchUp;
    expect(calls).toEqual([]);

    // A live session is the most recently used path. Its file changes with
    // no watcher event, as when it goes quiet with a turn still open.
    const live = paths[3]!;
    appendFileSync(live, '{"after":true}\n');
    probed.length = 0;
    vi.advanceTimersByTime(60_000);
    await waitFor(() => calls.includes(live));

    // One interval, batch size one: the rotating cursor reaches only the
    // oldest path, and the live path is probed straight after it.
    expect(probed.slice(0, 2)).toEqual([paths[0], live]);
    expect(new Set(calls)).toEqual(new Set([live]));
  });

  it("accepts mixed Windows separators without widening the watched root", async () => {
    const prefix = "C:\\Users\\runner\\.codex\\sessions/";
    const accepted =
      "C:\\Users\\runner\\.codex\\sessions\\2026\\08\\03\\session.jsonl";
    const sibling =
      "C:\\Users\\runner\\.codex\\sessions-other\\session.jsonl";
    const watcher = new FakeWatcher();
    const calls: string[] = [];

    handle = await wireJsonlExtractor({
      prefix,
      offsetMap: new Map(),
      log: silentLog,
      watcherFactory: () => watcher.asFsWatcher(),
      handle: async (path) => {
        calls.push(path);
      },
    });
    watcher.emit("ready");
    await handle.initialCatchUp;

    watcher.emit("change", sibling);
    watcher.emit("change", accepted);
    await waitFor(() => calls.includes(accepted));

    expect(calls).toEqual([accepted]);
    expect(handle.getHealth().sourceStatus).toBe("active");
  });

  it("never materializes more than one JSONL byte page", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-read-budget-"));
    dirs.push(prefix);
    const path = join(prefix, "large.jsonl");
    const first = JSON.stringify({ value: "a".repeat(3 * 1024 * 1024) });
    const second = JSON.stringify({ value: "b".repeat(3 * 1024 * 1024) });
    writeFileSync(path, `${first}\n${second}\n`);

    const page = await readJsonlTail(path, 0, silentLog);
    expect(page?.lines).toEqual([first]);
    expect(Buffer.byteLength(page!.lines.join("\n"))).toBeLessThan(
      MAX_JSONL_READ_BYTES,
    );
  });

  it("retains blank lines and reports exact byte boundaries for checkpoints", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-offsets-"));
    dirs.push(prefix);
    const path = join(prefix, "blank-lines.jsonl");
    const first = JSON.stringify({ value: "first" });
    const second = JSON.stringify({ value: "雪" });
    writeFileSync(path, `${first}\n\n\n${second}\npartial`);

    const page = await readJsonlTail(path, 0, silentLog);

    expect(page?.lines).toEqual([first, "", "", second]);
    expect(page?.lineEndOffsets).toEqual([
      Buffer.byteLength(`${first}\n`),
      Buffer.byteLength(`${first}\n\n`),
      Buffer.byteLength(`${first}\n\n\n`),
      Buffer.byteLength(`${first}\n\n\n${second}\n`),
    ]);
  });

  it("reports a window cut short by the byte budget and bounds a replay to an earlier page", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-replay-"));
    dirs.push(prefix);
    const path = join(prefix, "replay.jsonl");
    const line = `${"x".repeat(1024 * 1024 - 1)}\n`;
    writeFileSync(path, line.repeat(3));

    const whole = await readJsonlTail(path, 0, silentLog);
    expect(whole?.lines).toHaveLength(3);
    expect(whole?.capped).toBe(false);

    // A pass interrupted after reading two lines replays exactly those two,
    // however far the file has grown since.
    writeFileSync(path, line.repeat(6));
    const replay = await readJsonlTail(path, 0, silentLog, 2 * line.length);
    expect(replay?.lines).toHaveLength(2);
    expect(replay?.snapshot?.through_offset).toBe(2 * line.length);
    expect(replay?.capped).toBe(true);

    const next = await readJsonlTail(path, 2 * line.length, silentLog);
    expect(next?.lines).toHaveLength(4);
    expect(next?.capped).toBe(false);
  });

  it("exposes one oversized JSONL record as bounded, exact raw fragments", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-read-budget-"));
    dirs.push(prefix);
    const path = join(prefix, "oversized.jsonl");
    const source = Buffer.from("x".repeat(MAX_JSONL_READ_BYTES + 1));
    writeFileSync(path, source);

    const page = await readJsonlTail(path, 0, silentLog);
    expect(page?.lines).toEqual([]);
    expect(page?.snapshot).toMatchObject({
      first_offset: 0,
      through_offset: MAX_JSONL_READ_BYTES,
    });

    const fragments: Buffer[] = [];
    const nextIndex = await visitJsonlRawFragments(
      path,
      page!.snapshot!,
      page!.snapshot!.through_offset,
      0,
      async (fragment) => {
        expect(fragment.bytes).toBeLessThanOrEqual(
          MAX_JSONL_RAW_FRAGMENT_BYTES,
        );
        fragments.push(Buffer.from(fragment.base64, "base64"));
      },
    );
    expect(nextIndex).toBe(
      Math.ceil(MAX_JSONL_READ_BYTES / MAX_JSONL_RAW_FRAGMENT_BYTES),
    );
    const reconstructed = Buffer.concat(fragments);
    expect(reconstructed.byteLength).toBe(MAX_JSONL_READ_BYTES);
    expect(createHash("sha256").update(reconstructed).digest("hex")).toBe(
      createHash("sha256")
        .update(source.subarray(0, MAX_JSONL_READ_BYTES))
        .digest("hex"),
    );

    const finalPage = await readJsonlTail(
      path,
      MAX_JSONL_READ_BYTES,
      silentLog,
    );
    expect(finalPage?.lines).toEqual([]);
    expect(finalPage?.snapshot).toBeUndefined();
    expect(finalPage?.firstLineOffset).toBe(MAX_JSONL_READ_BYTES);
  });

  it("detects an atomic replacement before candidates can be emitted", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-source-proof-"));
    dirs.push(prefix);
    const path = join(prefix, "session.jsonl");
    const replacement = join(prefix, "replacement.jsonl");
    writeFileSync(path, '{"old":true}\n');
    writeFileSync(replacement, '{"new":true}\n');
    const expected = await inspectJsonlSource(path, statSync(path).size);

    renameSync(replacement, path);

    await expect(
      assertJsonlSourceSnapshotCurrent(path, expected),
    ).rejects.toBeInstanceOf(JsonlSourceChangedError);
  });

  it("binds the complete parsed page when an unread tail is rewritten in place", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-page-proof-"));
    dirs.push(prefix);
    const path = join(prefix, "session.jsonl");
    const accepted = '{"accepted":true}\n';
    const oldTail = '{"tail":"old"}\n';
    const newTail = '{"tail":"new"}\n';
    const offset = Buffer.byteLength(accepted);
    writeFileSync(path, `${accepted}${oldTail}`);
    const durableBoundary = await inspectJsonlSource(path, offset);
    const page = await readJsonlTail(path, offset, silentLog);
    expect(page?.snapshot).toBeDefined();

    // writeFileSync truncates/reuses the inode. The accepted prefix and its
    // 4 KiB boundary are byte-identical, so only the parsed-page proof can
    // distinguish this from an append-only continuation.
    writeFileSync(path, `${accepted}${newTail}`);
    await expect(
      assertJsonlSourceSnapshotCurrent(path, durableBoundary),
    ).resolves.toBeUndefined();
    await expect(
      assertJsonlReadSnapshotCurrent(path, page!.snapshot!),
    ).rejects.toBeInstanceOf(JsonlSourceChangedError);
    expect(
      classifyJsonlDiscontinuity(
        offset,
        makeJsonlCheckpointSource(durableBoundary, 0),
        await inspectJsonlSource(path, offset),
      ),
    ).toBe("rewritten");
  });

  it("detects a rewritten checkpoint page even when the source also grows", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-page-crash-"));
    dirs.push(prefix);
    const path = join(prefix, "session.jsonl");
    const suffix = "x".repeat(6_000);
    writeFileSync(path, `OLD${suffix}\n`);
    const page = await readJsonlTail(path, 0, silentLog);
    const snapshot = page!.snapshot!;
    const persisted = makeJsonlCheckpointSource(
      snapshot.sourceAt(snapshot.through_offset),
      0,
    );

    // Simulate a crash after the old checkpoint was committed: change bytes
    // outside its final 4 KiB boundary and append more data in the same write.
    // Identity, boundary hash, and growth all look append-only; the bounded
    // persisted page proof is what makes the rewrite observable on restart.
    writeFileSync(path, `NEW${suffix}\n{"later":true}\n`);
    const current = await inspectJsonlSource(
      path,
      persisted.boundary_offset,
      persisted,
    );

    expect(current.size).toBeGreaterThan(persisted.size);
    expect(current.boundary_sha256).toBe(persisted.boundary_sha256);
    expect(
      classifyJsonlDiscontinuity(persisted.boundary_offset, persisted, current),
    ).toBe("page_rewritten");
  });

  it("does not replay an accepted prefix when only its unread tail shrinks", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-unread-tail-"));
    dirs.push(prefix);
    const path = join(prefix, "session.jsonl");
    const accepted = '{"accepted":true}\n';
    writeFileSync(path, `${accepted}{"partial":`);
    const offset = Buffer.byteLength(accepted);
    const before = await inspectJsonlSource(path, offset);
    const persisted = makeJsonlCheckpointSource(before, 0);

    writeFileSync(path, accepted);
    const after = await inspectJsonlSource(path, offset);

    expect(after.size).toBeLessThan(persisted.size);
    expect(classifyJsonlDiscontinuity(offset, persisted, after)).toBeNull();
  });

  it("knows a checkpointed file by its inode, whatever the device number, unless it was born later", async () => {
    const dir = mkdtempSync(join(tmpdir(), "echo-shared-identity-"));
    dirs.push(dir);
    const path = join(dir, "session.jsonl");
    writeFileSync(path, "line one\n");
    const offset = Buffer.byteLength("line one\n");
    const current = await inspectJsonlSource(path, offset);
    const persisted = makeJsonlCheckpointSource(current, 0);
    const [device, inode, born] = current.identity.split(":") as [
      string,
      string,
      string,
    ];
    const classify = (identity: string) =>
      classifyJsonlDiscontinuity(offset, { ...persisted, identity }, current);

    // A reboot renumbered the device.
    expect(classify(`${BigInt(device) + 4n}:${inode}:${born}`)).toBeNull();
    // A backdated touch moved the birth time earlier than the checkpoint's.
    expect(classify(`${device}:${inode}:${BigInt(born) + 1n}`)).toBeNull();
    // Another inode, or the same inode born later, is another file.
    expect(classify(`${device}:${BigInt(inode) + 1n}:${born}`)).toBe(
      "replaced",
    );
    expect(classify(`${device}:${inode}:${BigInt(born) - 1n}`)).toBe(
      "replaced",
    );
  });

  it("treats a transient delete gap as recoverable without poisoning health", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-delete-gap-"));
    dirs.push(prefix);
    const path = join(prefix, "session.jsonl");
    writeFileSync(path, '{"old":true}\n');
    const offsetMap = new Map([[path, { offset: statSync(path).size }]]);
    const watcher = new FakeWatcher();
    let attempts = 0;
    handle = await wireJsonlExtractor({
      prefix,
      offsetMap,
      log: silentLog,
      watcherFactory: () => watcher.asFsWatcher(),
      handle: async (changedPath) => {
        attempts += 1;
        if (attempts === 1) {
          const missing = new Error("rotated away") as NodeJS.ErrnoException;
          missing.code = "ENOENT";
          throw missing;
        }
        offsetMap.set(changedPath, { offset: statSync(changedPath).size });
      },
    });
    watcher.emit("ready");
    await handle.initialCatchUp;

    appendFileSync(path, '{"one":1}\n');
    watcher.emit("change", path);
    await waitFor(() => attempts === 1);
    expect(handle.getHealth()).toMatchObject({
      state: "healthy",
      errorCount: 0,
      lastError: null,
    });

    watcher.emit("change", path);
    await waitFor(
      () =>
        attempts === 2 && offsetMap.get(path)?.offset === statSync(path).size,
    );
    expect(handle.getHealth()).toMatchObject({
      state: "healthy",
      errorCount: 0,
      lastError: null,
    });
  });

  it("does not claim healthy after a watcher failure", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-health-"));
    dirs.push(prefix);
    const watcher = new FakeWatcher();
    handle = await wireJsonlExtractor({
      prefix,
      offsetMap: new Map(),
      log: silentLog,
      watcherFactory: () => watcher.asFsWatcher(),
      handle: async () => undefined,
    });
    watcher.emit("error", new Error("watch failed"));
    await handle.initialCatchUp;
    expect(handle.getHealth()).toMatchObject({
      state: "unhealthy",
      errorCount: 1,
      lastError: "watch failed",
    });
  });

  it("reports unhealthy instead of looping when a parser cannot checkpoint a byte page", async () => {
    const prefix = mkdtempSync(join(tmpdir(), "echo-shared-stalled-"));
    dirs.push(prefix);
    const path = join(prefix, "stalled.jsonl");
    writeFileSync(path, `${"x".repeat(MAX_JSONL_READ_BYTES + 1)}\n`);
    const watcher = new FakeWatcher();
    handle = await wireJsonlExtractor({
      prefix,
      offsetMap: new Map(),
      log: silentLog,
      watcherFactory: () => watcher.asFsWatcher(),
      handle: async () => undefined,
    });
    watcher.emit("ready");
    await handle.initialCatchUp;
    expect(handle.getHealth()).toMatchObject({
      state: "unhealthy",
      errorCount: 1,
    });
    expect(handle.getHealth().lastError).toMatch(/made no checkpoint progress/);
  });
});

describe("nextEventTimestamp", () => {
  it("keeps a record's time when it is after the event stored before it", () => {
    expect(nextEventTimestamp("2026-05-01T10:00:02Z", undefined)).toBe(
      "2026-05-01T10:00:02Z",
    );
    expect(
      nextEventTimestamp("2026-05-01T10:00:02Z", "2026-05-01T10:00:01.999Z"),
    ).toBe("2026-05-01T10:00:02Z");
  });

  it("raises a time at or before the previous event's to a millisecond after it, across offsets", () => {
    expect(
      nextEventTimestamp("2026-05-01T10:00:02Z", "2026-05-01T10:00:02.000Z"),
    ).toBe("2026-05-01T10:00:02.001Z");
    expect(
      nextEventTimestamp("2026-05-01T19:00:00+09:00", "2026-05-01T10:00:02.005Z"),
    ).toBe("2026-05-01T10:00:02.006Z");
  });
});

describe("segmentParts", () => {
  const segment = (user_message: string, assistant_message: string) => ({
    turn_index: 3,
    timestamp: "2026-05-01T10:00:02Z",
    user_message,
    assistant_message,
    had_tool_use: true,
    byte_offset: 99,
    logical_turn_id: "t1",
    tool_calls: [{ name: "shell" }],
    files_referenced: ["/a"],
    thinking: "hm",
    open: { at: "2026-05-01T10:00:02Z" },
    ...({} as { parts_after?: number }),
  });

  it("stores a segment whose text fits the budget as itself", () => {
    const whole = segment("q", "x".repeat(MAX_SEGMENT_TEXT_CHARS));
    expect(segmentParts(whole)).toEqual([whole]);
  });

  it.each(["user_message", "assistant_message"] as const)(
    "stores one record's %s over the budget as ordered parts that lose nothing",
    (side) => {
      const text = "a".repeat(2 * MAX_SEGMENT_TEXT_CHARS + 10);
      const whole =
        side === "user_message" ? segment(text, "") : segment("", text);
      const parts = segmentParts(whole);

      expect(parts.map((part) => part[side]).join("")).toBe(text);
      expect(parts.map((part) => part[side].length)).toEqual([
        MAX_SEGMENT_TEXT_CHARS,
        MAX_SEGMENT_TEXT_CHARS,
        10,
      ]);
      expect(parts.map((part) => [part.turn_index, part.parts_after])).toEqual([
        [3, 2],
        [4, 1],
        [5, undefined],
      ]);
      for (const part of parts.slice(0, -1)) {
        expect(part).toMatchObject({
          byte_offset: 99,
          logical_turn_id: "t1",
          had_tool_use: false,
        });
        for (const key of [
          "tool_calls",
          "files_referenced",
          "thinking",
          "open",
        ])
          expect(part).not.toHaveProperty(key);
      }
      expect(parts[2]).toEqual({
        ...whole,
        turn_index: 5,
        [side]: "a".repeat(10),
      });
    },
  );

  it("never cuts a surrogate pair in half", () => {
    const text = `${"x".repeat(MAX_SEGMENT_TEXT_CHARS - 1)}\u{1F600}${"y".repeat(8)}`;
    const parts = segmentParts(segment("", text));
    expect(parts.map((part) => part.assistant_message)).toEqual([
      "x".repeat(MAX_SEGMENT_TEXT_CHARS - 1),
      `\u{1F600}${"y".repeat(8)}`,
    ]);
  });

  it("leaves an event that fits storage's event budget as it is", () => {
    const call = buildToolCall({
      name: "n".repeat(1_000),
      call_id: "c".repeat(1_000),
      argsRaw: "a".repeat(500_000),
      outputRaw: "o".repeat(1_000_000),
    });
    const metadata = {
      tool_calls: Array.from({ length: 2 }, () => ({ ...call })),
      thinking: "t".repeat(500_000),
    };
    const whole = structuredClone(metadata);
    fitEventBudget({ source: "fs:/s.jsonl", content: "USER: q", metadata });
    expect(metadata).toEqual(whole);
  });

  it("shortens the longest tool args, output or thinking until the event fits storage's event budget", () => {
    // A control character is the most one character can cost in JSON.
    const metadata = {
      tool_calls: [
        { name: "a", args: "{}", output: "\u0001".repeat(600_000) },
        { name: "b", args: "x".repeat(300_000), output: "ok" },
      ],
      thinking: "t".repeat(400_000),
      files_referenced: ["/a"],
    };
    const content = `USER: q\n\nASSISTANT: ${"\u4e2d".repeat(MAX_SEGMENT_TEXT_CHARS)}`;
    const event = { source: "fs:/s.jsonl", content, metadata };
    fitEventBudget(event);

    expect(metadata.tool_calls[0]!.output).toMatch(
      /^\u0001+\n\[…truncated; \d+ chars dropped\]$/,
    );
    expect(metadata.tool_calls[1]).toEqual({
      name: "b",
      args: "x".repeat(300_000),
      output: "ok",
    });
    expect(metadata.thinking).toBe("t".repeat(400_000));
    const stored = eventStoredBytes({
      id: "",
      source: event.source,
      timestamp: "",
      content,
      metadataJson: JSON.stringify(metadata),
      embeddingBytes: 0,
    });
    expect(stored).toBeLessThanOrEqual(STORAGE_PAYLOAD_PAGE_BYTES);
    expect(stored).toBeGreaterThan(STORAGE_PAYLOAD_PAGE_BYTES - 4 * 1024);
  });
});
