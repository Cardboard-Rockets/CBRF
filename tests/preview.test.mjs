import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { validateFile } from "../packages/core/dist/preview.js";

it("validates offline and distinguishes data needing server metadata", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-preview-"));
  const file = join(dir, "input.cbrf");
  try {
    await writeFile(file, 'db\n@t\n|id INT\n---\n|t|\n|id\n---\n!"1"\n---\n');
    expect(await validateFile(file)).toMatchObject({
      operation: "validate",
      status: "server-required",
      offlineValid: true,
      recordsChecked: 1,
      diagnostics: [],
    });
    await writeFile(file, 'db\n|t|\n|*\n---\n!"1"\n---\n');
    const unresolved = await validateFile(file);
    expect(unresolved.status).toBe("server-required");
    expect(unresolved.serverRequired.length).toBeGreaterThan(0);
    await writeFile(file, "db\nDROP TABLE private_name\n");
    expect(await validateFile(file)).toMatchObject({
      status: "invalid",
      diagnostics: [{ span: { start: { line: 2 } } }],
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("redacts file paths on errors and honours a pre-aborted validation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-private-preview-"));
  try {
    const file = join(dir, "private_filename.cbrf");
    const missing = await validateFile(file);
    expect(missing).toMatchObject({
      status: "failed",
      diagnostics: [{ code: "VALIDATE_FILE_READ_FAILED" }],
    });
    expect(JSON.stringify(missing)).not.toContain("private_filename");
    const controller = new AbortController();
    controller.abort("secret");
    const aborted = await validateFile(file, { signal: controller.signal });
    expect(aborted).toMatchObject({
      status: "cancelled",
      diagnostics: [{ code: "CANCELLED" }],
    });
    expect(JSON.stringify(aborted)).not.toContain("secret");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
