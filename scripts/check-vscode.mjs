import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { promisify } from "node:util";
import process from "node:process";
import console from "node:console";

const [binary, vsix, cli = binary] = process.argv.slice(2);
if (!binary)
  throw new Error(
    "Usage: node scripts/check-vscode.mjs /path/to/VSCode [package.vsix] [path/to/code-cli]",
  );
const directory = await mkdtemp(join(tmpdir(), "cbrf-vscode-host-"));
const extension = fileURLToPath(new URL("../apps/vscode", import.meta.url));
const run = promisify(execFile);
const shared = [
  "--no-sandbox",
  "--disable-gpu",
  "--user-data-dir",
  join(directory, "user-data"),
  "--extensions-dir",
  join(directory, "extensions"),
];
try {
  let tested = extension;
  if (vsix) {
    await run(cli, [...shared, "--install-extension", resolve(vsix)], {
      timeout: 60000,
    });
    const names = (await readdir(join(directory, "extensions"))).filter(
      (name) => /^cardboard-rockets\.cbrf-[0-9]/.test(name),
    );
    if (names.length !== 1)
      throw new Error("The isolated VSIX install was not found.");
    tested = join(directory, "extensions", names[0]);
  }
  const { stdout } = await run(
    binary,
    [
      ...shared,
      "--disable-workspace-trust",
      "--skip-release-notes",
      "--skip-welcome",
      "--disable-updates",
      `--extensionDevelopmentPath=${tested}`,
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
