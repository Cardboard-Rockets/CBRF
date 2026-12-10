import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const vendor = new URL("./vendor/mysql-grammar/", import.meta.url);
const output = new URL("./src/generated-mysql/", import.meta.url);
const sources = [
  "MySQLLexer.g4",
  "MySQLParser.g4",
  "MySQLLexerBase.ts",
  "MySQLParserBase.ts",
  "SqlMode.ts",
  "SqlModes.ts",
];
const digest = createHash("sha256");
for (const name of sources) {
  digest.update(name + "\0");
  digest.update(await readFile(new URL(name, vendor)));
}
digest.update("antlr-ng@1.0.10");
digest.update(await readFile(new URL(import.meta.url)));
const signature = digest.digest("hex");
const stamp = new URL(".signature", output);
const previous = await readFile(stamp, "utf8").catch(() => undefined);
if (
  signature !== previous ||
  !(await readFile(new URL("MySQLParser.ts", output)).catch(() => undefined))
) {
  await rm(output, { recursive: true, force: true });
  await rm(new URL("./dist/generated-mysql/", import.meta.url), {
    recursive: true,
    force: true,
  });
  await mkdir(output, { recursive: true });
  const cli = new URL("../cli/runner.js", import.meta.resolve("antlr-ng"));
  execFileSync(
    process.execPath,
    [
      fileURLToPath(cli),
      "--define",
      "language=TypeScript",
      "--generate-listener",
      "false",
      "--encoding",
      "utf-8",
      "--output-directory",
      fileURLToPath(output),
      "MySQLLexer.g4",
      "MySQLParser.g4",
    ],
    { cwd: fileURLToPath(vendor), stdio: "inherit" },
  );
  for (const name of sources.filter((name) => name.endsWith(".ts"))) {
    await writeFile(
      new URL(name, output),
      await readFile(new URL(name, vendor)),
    );
  }
  for (const name of await readdir(output)) {
    if (!name.endsWith(".ts")) continue;
    const target = new URL(name, output);
    const text = await readFile(target, "utf8");
    // Upstream generated and support code is not maintained under CBRF's
    // TypeScript dialect settings. Keep all CBRF integration code checked.
    if (!text.startsWith("// @ts-nocheck"))
      await writeFile(target, "// @ts-nocheck\n" + text);
  }
  await writeFile(stamp, signature);
}
