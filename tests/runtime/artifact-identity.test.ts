import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifyRuntimeArtifact } from "../../src/runtime/artifact-identity.js";

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

describe("the package's own files against its artifact manifest", () => {
  let packageRoot: string;
  let cliPath: string;

  beforeEach(() => {
    packageRoot = mkdtempSync(join(tmpdir(), "echo-artifact-manifest-"));
    mkdirSync(join(packageRoot, "dist"));
    cliPath = join(packageRoot, "dist", "cli.js");
    writeFileSync(cliPath, "the reviewed code\n");
    const body = {
      schemaVersion: 1,
      packageVersion: "1.2.3",
      sourceCommit: "c".repeat(40),
      files: [{ path: "dist/cli.js", bytes: 18, sha256: sha256("the reviewed code\n") }],
    };
    writeFileSync(
      join(packageRoot, "dist", "artifact-manifest.json"),
      JSON.stringify({ ...body, digest: sha256(JSON.stringify(body)) }),
    );
  });

  afterEach(() => {
    rmSync(packageRoot, { recursive: true, force: true });
  });

  it("gives the digest and version of files that are as the manifest lists them", () => {
    expect(verifyRuntimeArtifact(cliPath)).toMatchObject({
      packageVersion: "1.2.3",
      digest: expect.stringMatching(/^[a-f0-9]{64}$/) as unknown,
    });
  });

  it("refuses a file whose content is not the one listed, at the same size", () => {
    writeFileSync(cliPath, "the modified code\n");
    expect(() => verifyRuntimeArtifact(cliPath)).toThrow(
      /runtime artifact content mismatch: dist\/cli\.js/,
    );
  });
});
