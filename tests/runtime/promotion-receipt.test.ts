import { createHash } from "node:crypto";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROMOTION_RECEIPT_RELATIVE_PATH,
  digestPromotionInstalledTree,
  digestRegularFile,
  encodePromotionReceipt,
  promotionReceiptDigest,
  verifyPromotionReceipt,
  type PromotionReceipt,
} from "../../src/runtime/promotion-receipt.js";
import { programObstacle } from "../../src/runtime/upgrade.js";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

describe("promotion receipt", () => {
  const roots: string[] = [];

  afterEach(() => {
    for (const root of roots.splice(0)) {
      rmSync(root, { recursive: true, force: true });
    }
  });

  function fixture(): {
    prefix: string;
    packageRoot: string;
    cliPath: string;
    receiptPath: string;
    receipt: PromotionReceipt;
    receiptDigest: string;
  } {
    const root = mkdtempSync(join(tmpdir(), "echo-context-promotion-"));
    roots.push(root);
    const prefix = join(root, "prefix");
    const packageRoot = join(prefix, "lib", "node_modules", "echo-context");
    const cliPath = join(packageRoot, "dist", "cli.js");
    mkdirSync(join(packageRoot, "dist"), { recursive: true });
    writeFileSync(cliPath, "export {};\n");
    const manifestBody = {
      schemaVersion: 1,
      packageVersion: "1.2.3-test.1",
      sourceCommit: "a".repeat(40),
      files: [
        {
          path: "dist/cli.js",
          bytes: readFileSync(cliPath).byteLength,
          sha256: sha256(readFileSync(cliPath, "utf8")),
        },
      ],
    };
    writeFileSync(
      join(packageRoot, "dist", "artifact-manifest.json"),
      `${JSON.stringify({
        ...manifestBody,
        digest: sha256(JSON.stringify(manifestBody)),
      })}\n`,
    );
    // A bundled dependency: in the installed tree, not among the package's own files.
    mkdirSync(join(packageRoot, "node_modules", "dependency"), { recursive: true });
    writeFileSync(join(packageRoot, "node_modules", "dependency", "index.js"), "export {};\n");
    mkdirSync(join(prefix, "bin"), { recursive: true });
    symlinkSync(
      "../lib/node_modules/echo-context/dist/cli.js",
      join(prefix, "bin", "echo-context"),
    );
    const receiptPath = join(prefix, PROMOTION_RECEIPT_RELATIVE_PATH);
    mkdirSync(join(prefix, "share", "echo-context"), { recursive: true });
    const artifact = join(root, "echo-context-1.2.3-test.1.tgz");
    writeFileSync(artifact, "exact package tarball bytes\n");
    const tree = digestPromotionInstalledTree(prefix);
    const receipt: PromotionReceipt = {
      schemaVersion: 1,
      artifact: realpathSync(artifact),
      artifactSha256: digestRegularFile(artifact).digest,
      artifactDigest: sha256(JSON.stringify(manifestBody)),
      sourceCommit: manifestBody.sourceCommit,
      version: manifestBody.packageVersion,
      nodeVersion: process.versions.node,
      nodeExecutable: realpathSync(process.execPath),
      installedPrefix: realpathSync(prefix),
      cliPath: realpathSync(join(prefix, "bin", "echo-context")),
      packageRoot: realpathSync(packageRoot),
      installedTreeDigest: tree.digest,
      installedTreeEntries: tree.entries,
      installedTreeFiles: tree.files,
      installedTreeBytes: tree.bytes,
      smoke: "passed",
    };
    const bytes = encodePromotionReceipt(receipt);
    writeFileSync(receiptPath, bytes);
    return {
      prefix,
      packageRoot,
      cliPath,
      receiptPath,
      receipt,
      receiptDigest: promotionReceiptDigest(bytes),
    };
  }

  it("keeps the tree stable across receipt write and verifies every binding", () => {
    const value = fixture();
    const verified = verifyPromotionReceipt({
      startPath: value.cliPath,
      cliPath: value.cliPath,
      expectedArtifactDigest: value.receipt.artifactDigest,
      expectedPromotionReceiptDigest: value.receiptDigest,
    });
    expect(verified.receiptPath).toBe(realpathSync(value.receiptPath));
    expect(verified.receiptDigest).toBe(value.receiptDigest);
    expect(digestPromotionInstalledTree(value.prefix).digest).toBe(
      value.receipt.installedTreeDigest,
    );
  });

  it("rejects a changed installed dependency tree", () => {
    const value = fixture();
    writeFileSync(join(value.prefix, "unexpected.txt"), "mutation\n");
    expect(() =>
      verifyPromotionReceipt({
        startPath: value.cliPath,
        expectedArtifactDigest: value.receipt.artifactDigest,
        expectedPromotionReceiptDigest: value.receiptDigest,
      }),
    ).toThrow(/installed tree/);
  });

  it("rejects a changed package tarball", () => {
    const value = fixture();
    writeFileSync(value.receipt.artifact, "different package bytes\n");
    expect(() =>
      verifyPromotionReceipt({
        startPath: value.cliPath,
        expectedArtifactDigest: value.receipt.artifactDigest,
        expectedPromotionReceiptDigest: value.receiptDigest,
      }),
    ).toThrow(/tarball digest/);
  });

  describe("as a start checks it, without the tarball", () => {
    const atStart = (value: ReturnType<typeof fixture>) => () =>
      verifyPromotionReceipt({
        startPath: value.cliPath,
        expectedArtifactDigest: value.receipt.artifactDigest,
        expectedPromotionReceiptDigest: value.receiptDigest,
        tarball: false,
      });

    it("accepts a release whose tarball was tidied away", () => {
      const value = fixture();
      rmSync(value.receipt.artifact);
      expect(atStart(value)).not.toThrow();
    });

    it("rejects a changed file of a bundled dependency", () => {
      const value = fixture();
      writeFileSync(
        join(value.packageRoot, "node_modules", "dependency", "index.js"),
        "export {};;\n",
      );
      expect(atStart(value)).toThrow(/installed tree/);
    });
  });

  describe("as a return checks the release it goes back to, before it stops anything", () => {
    /** The plist a release was installed with: its Node, its CLI, its two digests. */
    const plistOf = (
      value: ReturnType<typeof fixture>,
      { databaseId = true, node = process.execPath, receiptDigest = value.receiptDigest } = {},
    ): string =>
      `<key>ProgramArguments</key><array><string>${node}</string>` +
      `<string>${value.receipt.cliPath}</string></array>` +
      `<key>ECHO_CONTEXT_ARTIFACT_DIGEST</key><string>${value.receipt.artifactDigest}</string>` +
      `<key>ECHO_CONTEXT_PROMOTION_RECEIPT_DIGEST</key><string>${receiptDigest}</string>` +
      (databaseId ? `<key>ECHO_CONTEXT_DATABASE_ID</key><string>${"1".repeat(32)}</string>` : "");

    it("finds no obstacle in a release that would start", () => {
      const value = fixture();
      expect(programObstacle("label", plistOf(value))).toBeNull();
    });

    it("names what a stray file in the prefix would make the release refuse", () => {
      const value = fixture();
      writeFileSync(join(value.prefix, ".DS_Store"), "x");
      expect(programObstacle("label", plistOf(value))).toMatch(
        /would refuse to start: installed tree does not match the promotion receipt/,
      );
    });

    it("names a changed file of the package itself", () => {
      const value = fixture();
      writeFileSync(value.cliPath, "export {};;\n");
      expect(programObstacle("label", plistOf(value))).toMatch(
        /would refuse to start: runtime artifact (size|content) mismatch/,
      );
    });

    it("asks for the tarball only of a release that checks it at every start", () => {
      const value = fixture();
      rmSync(value.receipt.artifact);
      expect(programObstacle("label", plistOf(value))).toBeNull();
      // A release from before the database id.
      expect(programObstacle("label", plistOf(value, { databaseId: false }))).toMatch(
        /would refuse to start: .*echo-context-1\.2\.3-test\.1\.tgz/,
      );
    });

    it("checks the release against the Node its plist names, not the one running this command", () => {
      const value = fixture();
      const node = join(value.prefix, "..", "node");
      const answers = (version: string): void => {
        writeFileSync(node, `#!/bin/sh\necho ${version}\n`);
        chmodSync(node, 0o755);
      };
      answers("9.9.9");
      const bytes = encodePromotionReceipt({
        ...value.receipt,
        nodeExecutable: realpathSync(node),
        nodeVersion: "9.9.9",
      });
      writeFileSync(value.receiptPath, bytes);
      const plist = plistOf(value, { node, receiptDigest: promotionReceiptDigest(bytes) });

      expect(programObstacle("label", plist)).toBeNull();
      answers("9.9.10");
      expect(programObstacle("label", plist)).toMatch(/would refuse to start: .*Node version/);
      // The plist of this process's Node does not fit that receipt.
      expect(
        programObstacle("label", plistOf(value, { receiptDigest: promotionReceiptDigest(bytes) })),
      ).toMatch(/would refuse to start: .*nodeExecutable/);
    });
  });

  it("rejects unknown receipt fields under a newly supplied byte digest", () => {
    const value = fixture();
    const withUnknownField = Buffer.from(
      `${JSON.stringify({ ...value.receipt, unexpected: true }, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(value.receiptPath, withUnknownField);
    expect(() =>
      verifyPromotionReceipt({
        startPath: value.cliPath,
        expectedArtifactDigest: value.receipt.artifactDigest,
        expectedPromotionReceiptDigest:
          promotionReceiptDigest(withUnknownField),
      }),
    ).toThrow(/missing or unknown fields/);
  });

  it("rejects noncanonical receipt bytes even when their digest is supplied", () => {
    const value = fixture();
    const noncanonical = Buffer.from(JSON.stringify(value.receipt), "utf8");
    writeFileSync(value.receiptPath, noncanonical);
    expect(() =>
      verifyPromotionReceipt({
        startPath: value.cliPath,
        expectedArtifactDigest: value.receipt.artifactDigest,
        expectedPromotionReceiptDigest: promotionReceiptDigest(noncanonical),
      }),
    ).toThrow(/not canonical/);
  });

  it("refuses a tree with a link that leads out of it", () => {
    const root = mkdtempSync(join(tmpdir(), "echo-context-tree-link-"));
    roots.push(root);
    const outsideRoot = mkdtempSync(
      join(tmpdir(), "echo-context-tree-outside-"),
    );
    roots.push(outsideRoot);
    const outside = join(outsideRoot, "outside.txt");
    writeFileSync(outside, "outside tree\n");
    symlinkSync(outside, join(root, "escaping-link"));
    expect(() => digestPromotionInstalledTree(root)).toThrow(
      /symlink escapes prefix/,
    );
  });
});
