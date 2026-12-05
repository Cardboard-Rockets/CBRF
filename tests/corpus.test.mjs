import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";

const root = new URL("./fixtures/grammar/", import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", root), "utf8"),
);

describe("Stage 02 corpus integrity (parser conformance starts at Stage 03)", () => {
  it("has unique IDs and accounts for every byte fixture", () => {
    expect(new Set(manifest.cases.map((entry) => entry.id)).size).toBe(
      manifest.cases.length,
    );
    expect(manifest.cases.map((entry) => entry.file).sort()).toEqual(
      readdirSync(root)
        .filter((file) => file.endsWith(".cbrf"))
        .sort(),
    );
  });

  it.each(manifest.cases)(
    "$id preserves bytes and a traceable expected outcome",
    (entry) => {
      expect(entry.file).toMatch(/^[a-z0-9-]+\.cbrf$/);
      const bytes = readFileSync(new URL(entry.file, root));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(
        entry.sha256,
      );
      expect(entry.requirements.length).toBeGreaterThan(0);
      expect(
        entry.requirements.every(
          (id) => Number.isInteger(id) && id >= 1 && id <= 51,
        ),
      ).toBe(true);
      expect(typeof entry.requiresMySQL).toBe("boolean");
      if (entry.expected.status === "valid") {
        expect(entry.expected.model).toBeTypeOf("object");
        expect(entry.expected.diagnostic).toBeNull();
      } else {
        expect(entry.expected.status).toBe("invalid");
        expect(entry.expected.diagnostic.code).toMatch(/^[A-Z][A-Z0-9_]*$/);
        expect(entry.expected.diagnostic.line).toBeGreaterThan(0);
        expect(entry.expected.diagnostic.column).toBeGreaterThan(0);
        expect(entry.expected.diagnostic.severity).toBe("error");
        expect(["encoding", "syntax", "semantic"]).toContain(
          entry.expected.diagnostic.category,
        );
      }
    },
  );
});
