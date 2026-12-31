import { spawnSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  opendirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { verifyRuntimeArtifact } from "./artifact-identity.js";

const SHA256_RE = /^[a-f0-9]{64}$/;
const SOURCE_COMMIT_RE = /^[a-f0-9]{40}$/;
const NODE_VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const STREAM_BUFFER_BYTES = 64 * 1024;

export const PROMOTION_RECEIPT_RELATIVE_PATH =
  "share/echo-context/promotion-receipt.json";

const RECEIPT_KEYS = [
  "schemaVersion",
  "artifact",
  "artifactSha256",
  "artifactDigest",
  "sourceCommit",
  "version",
  "nodeVersion",
  "nodeExecutable",
  "installedPrefix",
  "cliPath",
  "packageRoot",
  "installedTreeDigest",
  "installedTreeEntries",
  "installedTreeFiles",
  "installedTreeBytes",
  "smoke",
] as const;

export interface PromotionReceipt {
  schemaVersion: 1;
  /** Real path of the exact npm package tarball that was installed. */
  artifact: string;
  artifactSha256: string;
  /** Digest of dist/artifact-manifest.json's canonical body. */
  artifactDigest: string;
  sourceCommit: string;
  version: string;
  nodeVersion: string;
  nodeExecutable: string;
  installedPrefix: string;
  cliPath: string;
  packageRoot: string;
  installedTreeDigest: string;
  installedTreeEntries: number;
  installedTreeFiles: number;
  installedTreeBytes: number;
  smoke: "passed";
}

export interface InstalledTreeDigest {
  digest: string;
  entries: number;
  files: number;
  bytes: number;
}

export interface VerifiedPromotionReceipt {
  receipt: PromotionReceipt;
  receiptPath: string;
  receiptDigest: string;
  installedTree: InstalledTreeDigest;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

function assertAbsolutePath(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || !isAbsolute(value) || value.includes("\0")) {
    throw new Error(`promotion receipt ${field} must be an absolute path`);
  }
}

function assertText(value: unknown, field: string): asserts value is string {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) {
    throw new Error(`promotion receipt ${field} is invalid`);
  }
}

function assertCount(value: unknown, field: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`promotion receipt ${field} is not a count`);
  }
}

function assertPromotionReceipt(
  value: unknown,
): asserts value is PromotionReceipt {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("promotion receipt must be an object");
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const expectedKeys = [...RECEIPT_KEYS].sort();
  if (
    keys.length !== expectedKeys.length ||
    keys.some((key, index) => key !== expectedKeys[index])
  ) {
    throw new Error("promotion receipt has missing or unknown fields");
  }
  if (record["schemaVersion"] !== 1 || record["smoke"] !== "passed") {
    throw new Error("promotion receipt schema or smoke result is invalid");
  }
  assertAbsolutePath(record["artifact"], "artifact");
  assertAbsolutePath(record["nodeExecutable"], "nodeExecutable");
  assertAbsolutePath(record["installedPrefix"], "installedPrefix");
  assertAbsolutePath(record["cliPath"], "cliPath");
  assertAbsolutePath(record["packageRoot"], "packageRoot");
  assertText(record["version"], "version");
  assertText(record["nodeVersion"], "nodeVersion");
  if (!NODE_VERSION_RE.test(record["nodeVersion"])) {
    throw new Error("promotion receipt nodeVersion is invalid");
  }
  if (
    typeof record["artifactSha256"] !== "string" ||
    !SHA256_RE.test(record["artifactSha256"]) ||
    typeof record["artifactDigest"] !== "string" ||
    !SHA256_RE.test(record["artifactDigest"]) ||
    typeof record["installedTreeDigest"] !== "string" ||
    !SHA256_RE.test(record["installedTreeDigest"]) ||
    typeof record["sourceCommit"] !== "string" ||
    !SOURCE_COMMIT_RE.test(record["sourceCommit"])
  ) {
    throw new Error(
      "promotion receipt contains an invalid digest or source commit",
    );
  }
  assertCount(record["installedTreeEntries"], "installedTreeEntries");
  assertCount(record["installedTreeFiles"], "installedTreeFiles");
  assertCount(record["installedTreeBytes"], "installedTreeBytes");
  if (record["installedTreeFiles"] > record["installedTreeEntries"]) {
    throw new Error("promotion receipt file count exceeds entry count");
  }
}

function canonicalReceiptObject(receipt: PromotionReceipt): PromotionReceipt {
  return {
    schemaVersion: receipt.schemaVersion,
    artifact: receipt.artifact,
    artifactSha256: receipt.artifactSha256,
    artifactDigest: receipt.artifactDigest,
    sourceCommit: receipt.sourceCommit,
    version: receipt.version,
    nodeVersion: receipt.nodeVersion,
    nodeExecutable: receipt.nodeExecutable,
    installedPrefix: receipt.installedPrefix,
    cliPath: receipt.cliPath,
    packageRoot: receipt.packageRoot,
    installedTreeDigest: receipt.installedTreeDigest,
    installedTreeEntries: receipt.installedTreeEntries,
    installedTreeFiles: receipt.installedTreeFiles,
    installedTreeBytes: receipt.installedTreeBytes,
    smoke: receipt.smoke,
  };
}

/** Encode the only accepted receipt representation. Exact bytes are promoted. */
export function encodePromotionReceipt(receipt: PromotionReceipt): Buffer {
  assertPromotionReceipt(receipt);
  return Buffer.from(
    `${JSON.stringify(canonicalReceiptObject(receipt), null, 2)}\n`,
    "utf8",
  );
}

export function promotionReceiptDigest(receiptBytes: Buffer): string {
  return sha256(receiptBytes);
}

/** Feed a regular file to `hash` a buffer at a time; symlinks are refused. */
function hashRegularFile(path: string, hash: Hash, buffer: Buffer): number {
  if (!lstatSync(path).isFile()) throw new Error(`not a regular file: ${path}`);
  const noFollow = process.platform === "win32" ? 0 : constants.O_NOFOLLOW;
  const fd = openSync(path, constants.O_RDONLY | noFollow);
  let bytes = 0;
  try {
    for (;;) {
      const count = readSync(fd, buffer, 0, buffer.byteLength, null);
      if (count === 0) return bytes;
      bytes += count;
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(fd);
  }
}

/** Hash one regular file without holding its content in memory. */
export function digestRegularFile(path: string): { digest: string; bytes: number } {
  const hash = createHash("sha256");
  const bytes = hashRegularFile(path, hash, Buffer.allocUnsafe(STREAM_BUFFER_BYTES));
  return { digest: hash.digest("hex"), bytes };
}

function canonicalRelative(root: string, path: string): string {
  const value = relative(root, path).split("\\").join("/");
  if (value.startsWith("../") || value === ".." || value.startsWith("/")) {
    throw new Error(`installed-tree entry escapes prefix: ${path}`);
  }
  return value;
}

/**
 * Digest every entry of the installed global prefix: names, sizes, link
 * targets and file content. The receipt file is the sole exclusion, so its
 * own write cannot invalidate the tree it attests.
 */
export function digestPromotionInstalledTree(
  prefix: string,
): InstalledTreeDigest {
  const root = realpathSync(prefix);
  if (!lstatSync(root).isDirectory()) {
    throw new Error(`installed prefix is not a directory: ${root}`);
  }
  const hash = createHash("sha256");
  hash.update("echo-context-installed-tree-v1\0");
  const buffer = Buffer.allocUnsafe(STREAM_BUFFER_BYTES);
  const state = { entries: 0, files: 0, bytes: 0 };

  const visit = (directory: string): void => {
    const names: string[] = [];
    const dir = opendirSync(directory);
    try {
      for (;;) {
        const entry = dir.readSync();
        if (entry === null) break;
        if (canonicalRelative(root, join(directory, entry.name)) === PROMOTION_RECEIPT_RELATIVE_PATH) {
          continue;
        }
        state.entries += 1;
        names.push(entry.name);
      }
    } finally {
      dir.closeSync();
    }

    names.sort();
    for (const name of names) {
      const path = join(directory, name);
      const relativePath = canonicalRelative(root, path);
      const stat = lstatSync(path);
      if (stat.isDirectory()) {
        hash.update(`D\0${relativePath}\0`);
        visit(path);
        continue;
      }
      if (stat.isSymbolicLink()) {
        const target = readlinkSync(path);
        const relativeTarget = relative(root, realpathSync(path));
        if (
          relativeTarget === ".." ||
          relativeTarget.startsWith(`..${sep}`) ||
          isAbsolute(relativeTarget)
        ) {
          throw new Error(
            `installed-tree symlink escapes prefix: ${relativePath}`,
          );
        }
        state.files += 1;
        hash.update(`L\0${relativePath}\0${Buffer.byteLength(target)}\0${target}`);
        continue;
      }
      if (!stat.isFile()) {
        throw new Error(`unsupported installed-tree entry: ${path}`);
      }
      state.files += 1;
      hash.update(`F\0${relativePath}\0${stat.size}\0`);
      state.bytes += hashRegularFile(path, hash, buffer);
    }
  };

  visit(root);
  return {
    digest: hash.digest("hex"),
    entries: state.entries,
    files: state.files,
    bytes: state.bytes,
  };
}

export function promotionReceiptPathForPackageRoot(packageRoot: string): {
  prefix: string;
  receiptPath: string;
} {
  const realPackageRoot = realpathSync(packageRoot);
  const prefix = realpathSync(resolve(realPackageRoot, "../../.."));
  const expectedPackageRoot = realpathSync(
    join(prefix, "lib", "node_modules", "echo-context"),
  );
  if (expectedPackageRoot !== realPackageRoot) {
    throw new Error(
      "echo-context package is not in the promoted global-prefix layout",
    );
  }
  return {
    prefix,
    receiptPath: join(prefix, PROMOTION_RECEIPT_RELATIVE_PATH),
  };
}

function parsePromotionReceipt(bytes: Buffer): PromotionReceipt {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("promotion receipt is not valid JSON");
  }
  assertPromotionReceipt(value);
  const canonical = encodePromotionReceipt(value);
  if (!canonical.equals(bytes)) {
    throw new Error("promotion receipt bytes are not canonical");
  }
  return value;
}

function assertRealPath(
  recorded: string,
  expected: string,
  field: string,
): void {
  if (recorded !== expected || realpathSync(recorded) !== recorded) {
    throw new Error(`promotion receipt ${field} realpath mismatch`);
  }
}

/** Verify the release `startPath` belongs to against its promotion receipt:
 * the package's own files, the Node it runs under, every file of the
 * installed prefix and, unless `tarball` is false, the tarball it was
 * installed from. A start leaves the tarball out, so it may be tidied away.
 * `nodeExecutable` is the Node another release runs under, when that release
 * is checked from this one. */
export function verifyPromotionReceipt(input: {
  startPath: string;
  cliPath?: string;
  expectedArtifactDigest: string;
  expectedPromotionReceiptDigest: string;
  tarball?: boolean;
  nodeExecutable?: string;
}): VerifiedPromotionReceipt {
  if (!SHA256_RE.test(input.expectedArtifactDigest)) {
    throw new Error(
      "expected artifact digest must be 64 lowercase hex characters",
    );
  }
  if (!SHA256_RE.test(input.expectedPromotionReceiptDigest)) {
    throw new Error(
      "expected promotion receipt digest must be 64 lowercase hex characters",
    );
  }

  const artifact = verifyRuntimeArtifact(input.startPath);
  const packageRoot = realpathSync(artifact.packageRoot);
  const located = promotionReceiptPathForPackageRoot(packageRoot);
  if (!lstatSync(located.receiptPath).isFile()) {
    throw new Error(`promotion receipt is not a regular file: ${located.receiptPath}`);
  }
  const receiptBytes = readFileSync(located.receiptPath);
  const receiptDigest = promotionReceiptDigest(receiptBytes);
  if (receiptDigest !== input.expectedPromotionReceiptDigest) {
    throw new Error(
      "promotion receipt byte digest does not match expected digest",
    );
  }
  const receipt = parsePromotionReceipt(receiptBytes);

  if (
    artifact.digest !== input.expectedArtifactDigest ||
    receipt.artifactDigest !== input.expectedArtifactDigest ||
    receipt.artifactDigest !== artifact.digest
  ) {
    throw new Error("promotion receipt artifact digest mismatch");
  }
  if (
    receipt.version !== artifact.packageVersion ||
    receipt.sourceCommit !== artifact.sourceCommit
  ) {
    throw new Error("promotion receipt package manifest identity mismatch");
  }
  assertRealPath(receipt.installedPrefix, located.prefix, "installedPrefix");
  assertRealPath(receipt.packageRoot, packageRoot, "packageRoot");
  const installedCli = realpathSync(
    join(located.prefix, "bin", "echo-context"),
  );
  assertRealPath(receipt.cliPath, installedCli, "cliPath");
  if (
    input.cliPath !== undefined &&
    realpathSync(input.cliPath) !== receipt.cliPath
  ) {
    throw new Error("invoked CLI does not match the promotion receipt CLI");
  }
  const nodeExecutable = realpathSync(input.nodeExecutable ?? process.execPath);
  assertRealPath(receipt.nodeExecutable, nodeExecutable, "nodeExecutable");
  const nodeVersion =
    nodeExecutable === realpathSync(process.execPath)
      ? process.versions.node
      : (spawnSync(nodeExecutable, ["-p", "process.versions.node"], { encoding: "utf8" }).stdout ?? "").trim();
  if (receipt.nodeVersion !== nodeVersion) {
    throw new Error(
      "running Node version does not match the promotion receipt",
    );
  }
  if (input.tarball !== false) {
    const artifactPath = realpathSync(receipt.artifact);
    assertRealPath(receipt.artifact, artifactPath, "artifact");
    const artifactFile = digestRegularFile(artifactPath);
    if (artifactFile.digest !== receipt.artifactSha256) {
      throw new Error("promotion receipt package tarball digest mismatch");
    }
  }
  const installedTree = digestPromotionInstalledTree(located.prefix);
  if (
    installedTree.digest !== receipt.installedTreeDigest ||
    installedTree.entries !== receipt.installedTreeEntries ||
    installedTree.files !== receipt.installedTreeFiles ||
    installedTree.bytes !== receipt.installedTreeBytes
  ) {
    throw new Error("installed tree does not match the promotion receipt");
  }
  return {
    receipt,
    receiptPath: located.receiptPath,
    receiptDigest,
    installedTree,
  };
}
