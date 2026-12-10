import { fileURLToPath, URL } from "node:url";
import { isBuiltin } from "node:module";
import { build } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
await build({
  configFile: false,
  root,
  logLevel: "warn",
  ssr: { noExternal: true, external: ["vscode"] },
  build: {
    ssr: "src/extension.mjs",
    target: "node24",
    outDir: "dist",
    minify: false,
    sourcemap: false,
    rolldownOptions: {
      external: (id) => id === "vscode" || isBuiltin(id),
      output: {
        format: "cjs",
        codeSplitting: false,
        entryFileNames: "extension.cjs",
      },
    },
  },
});

// Preserve notices for the packages that are bundled into the extension host.
const { readFile, readdir, writeFile } = await import("node:fs/promises");
const { dirname, join, relative } = await import("node:path");
const { createRequire } = await import("node:module");
const repository = fileURLToPath(new URL("../..", import.meta.url));
const bundled = new Set();
const notices = [];
async function collect(name, from) {
  const request = createRequire(from);
  let directory = dirname(request.resolve(name));
  for (;;) {
    const manifestPath = join(directory, "package.json");
    const text = await readFile(manifestPath, "utf8").catch(() => undefined);
    const manifest = text ? JSON.parse(text) : undefined;
    if (manifest?.name === name) {
      const key = `${name}@${manifest.version}`;
      if (bundled.has(key)) return;
      bundled.add(key);
      const files = (await readdir(directory))
        .filter((file) => /^(LICENSE|COPYING|NOTICE)(?:[._-]|$)/i.test(file))
        .sort();
      if (!files.length) throw new Error(`Missing notice for ${name}`);
      const body = await Promise.all(
        files.map((file) => readFile(join(directory, file), "utf8")),
      );
      notices.push(
        `${key} (${manifest.license ?? "see license"})\n\n${body.join("\n\n").trim()}`,
      );
      for (const dependency of Object.keys(manifest.dependencies ?? {}).sort())
        await collect(dependency, manifestPath);
      return;
    }
    const parent = dirname(directory);
    if (parent === directory || relative(repository, parent).startsWith(".."))
      throw new Error(
        `Could not locate manifest for bundled dependency ${name}`,
      );
    directory = parent;
  }
}
await collect(
  "mysql2",
  fileURLToPath(new URL("../../packages/core/package.json", import.meta.url)),
);
await collect(
  "antlr4ng",
  fileURLToPath(new URL("../../packages/core/package.json", import.meta.url)),
);
notices.push(
  "Oracle MySQL grammar (BSD-3-Clause)\n\n" +
    (
      await readFile(
        new URL(
          "../../packages/core/vendor/mysql-grammar/LICENSE-ORACLE.txt",
          import.meta.url,
        ),
        "utf8",
      )
    ).trim(),
);
await writeFile(
  join(root, "dist", "THIRD_PARTY_NOTICES.txt"),
  "Notices for dependencies bundled with CBRF for VS Code\n\n" +
    notices.sort().join("\n\n----------------\n\n") +
    "\n",
  "utf8",
);
