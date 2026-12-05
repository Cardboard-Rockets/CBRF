import { realpathSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, URL } from "node:url";
import { describe, expect, it } from "vitest";
import { CBRF_FORMAT_VERSION, CBRF_NAME } from "@cbrf-local/shared";
import { fallbackLocale, supportedLocales } from "@cbrf-local/i18n";

const root = new URL("../", import.meta.url);
const workspaces = [
  ["apps/cli", "cli", ["core", "i18n"]],
  ["apps/desktop", "desktop", ["core", "i18n", "ui"]],
  ["apps/vscode", "vscode", ["core", "i18n", "ui"]],
  ["packages/core", "core", ["shared", "i18n"]],
  ["packages/i18n", "i18n", []],
  ["packages/shared", "shared", []],
  ["packages/ui", "ui", ["i18n", "shared"]],
];

function workspaceName(name) {
  return `@cbrf-local/${name}`;
}

describe("npm workspace boundaries", () => {
  it.each(workspaces)(
    "%s is private, linked and declares the expected dependencies",
    (path, name, dependencies) => {
      const manifest = JSON.parse(
        readFileSync(new URL(`${path}/package.json`, root), "utf8"),
      );
      const expectedDependencies = Object.fromEntries(
        dependencies.map((dependency) => [workspaceName(dependency), "0.0.0"]),
      );
      if (name === "core") {
        expectedDependencies.mysql2 = "3.26.1";
      }

      expect(manifest.name).toBe(workspaceName(name));
      expect(manifest.private).toBe(true);
      expect(manifest.dependencies ?? {}).toEqual(expectedDependencies);
      expect(realpathSync(new URL(`node_modules/${manifest.name}`, root))).toBe(
        realpathSync(new URL(path, root)),
      );
    },
  );

  it("resolves mysql2 from Core", () => {
    const require = createRequire(
      fileURLToPath(new URL("packages/core/package.json", root)),
    );
    expect(require("mysql2/promise").createConnection).toBeTypeOf("function");
  });
});

describe("compiled workspace exports", () => {
  it("preserves the official project name and format version", () => {
    expect(CBRF_NAME).toBe("CardBoard Rockets Format");
    expect(CBRF_FORMAT_VERSION).toBe("1.0");
  });

  it("declares RU and EN with English as the fallback", () => {
    expect(supportedLocales).toEqual(["en", "ru"]);
    expect(fallbackLocale).toBe("en");
  });
});
