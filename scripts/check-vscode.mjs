import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";
import process from "node:process";
import console from "node:console";

const [binary] = process.argv.slice(2);
if (!binary)
  throw new Error("Usage: node scripts/check-vscode.mjs /path/to/VSCode");
const directory = await mkdtemp(join(tmpdir(), "cbrf-vscode-host-"));
const extension = fileURLToPath(new URL("../apps/vscode", import.meta.url));
try {
  const { stdout } = await promisify(execFile)(
    binary,
    [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-workspace-trust",
      "--skip-release-notes",
      "--skip-welcome",
      "--disable-updates",
      "--user-data-dir",
      join(directory, "user-data"),
      "--extensions-dir",
      join(directory, "extensions"),
      `--extensionDevelopmentPath=${extension}`,
      `--extensionTestsPath=${join(extension, "test", "host.cjs")}`,
    ],
    { env: { ...process.env, CBRF_HOST_TEST_DIR: directory }, timeout: 90000 },
  );
  if (!stdout.includes("CBRF extension-host smoke:"))
    throw new Error(
      "The VS Code extension test runner did not report completion.",
    );
  console.log(
    stdout
      .split("\n")
      .find((line) => line.includes("CBRF extension-host smoke:")),
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
