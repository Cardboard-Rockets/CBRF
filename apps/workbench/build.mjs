import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
const dir = resolve(root, "dist");
await build({
  configFile: false,
  root,
  logLevel: "warn",
  ssr: { noExternal: true },
  build: {
    ssr: "bridge.mjs",
    target: "node24",
    outDir: dir,
    minify: false,
    rolldownOptions: {
      output: {
        format: "cjs",
        codeSplitting: false,
        entryFileNames: "bridge.cjs",
      },
    },
  },
});
const bridge = await readFile(resolve(dir, "bridge.cjs"));
const version = "2.0.0";
const payload = gzipSync(bridge)
  .toString("base64")
  .match(/.{1,96}/gu)
  .join("\n");
const template = await readFile(resolve(root, "cbrf_grt.py"), "utf8");
const manifest = await readFile(
  resolve(root, "../vscode/dist/THIRD_PARTY_NOTICES.txt"),
  "utf8",
);
const license = await readFile(resolve(root, "../../LICENSE"), "utf8");
const notices = (license + "\n" + manifest)
  .split("\n")
  .map((line) => "# " + line)
  .join("\n");
await mkdir(dir, { recursive: true });
await writeFile(
  resolve(dir, "cbrf_grt.py"),
  template
    .replace("__CBRF_ENGINE_PAYLOAD__", payload)
    .replace(
      "__CBRF_ENGINE_SHA256__",
      createHash("sha256").update(bridge).digest("hex"),
    )
    .replace("__CBRF_PLUGIN_VERSION__", JSON.stringify(version)) +
    "\n\n" +
    notices +
    "\n",
);
