import { URL } from "node:url";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { formatDiagnostic } from "@cbrf-local/i18n";
import { CbrfError } from "../packages/core/dist/model.js";

const catalogue = readFileSync(
  new URL("../docs/specification/diagnostics.md", import.meta.url),
  "utf8",
)
  .split("\n")
  .map((line) => line.split("|").map((part) => part.trim()))
  .filter((parts) => parts.length === 6 && /^[A-Z][A-Z0-9_]*$/.test(parts[1]))
  .map((parts) => ({ code: parts[1], ru: parts[3], en: parts[4] }));

describe("shared diagnostic localisation", () => {
  it.each(catalogue)(
    "$code matches normative Russian and English text",
    ({ code, ru, en }) => {
      expect(formatDiagnostic(code, "ru")).toBe(ru);
      expect(formatDiagnostic(code, "en")).toBe(en);
      expect(formatDiagnostic(code)).toBe(en);
    },
  );
  it("uses English for an unsupported locale", () => {
    expect(formatDiagnostic("INVALID_ENCODING", "de")).toBe(
      formatDiagnostic("INVALID_ENCODING", "en"),
    );
  });
  it.each(["private record secret", "__proto__", "constructor", "toString"])(
    "does not disclose unknown code %s",
    (code) => {
      expect(formatDiagnostic(code)).toBe("CBRF operation failed.");
      expect(formatDiagnostic(code, "ru")).toBe("Ошибка операции CBRF.");
    },
  );
  it("preserves stable code and safe human text on Core errors", () => {
    const position = { line: 1, column: 1, byteOffset: 0 };
    const error = new CbrfError(
      "INVALID_ENCODING",
      { start: position, end: position },
      "encoding",
    );
    expect(error.diagnostic.code).toBe("INVALID_ENCODING");
    expect(error.diagnostic.message).toBe(formatDiagnostic("INVALID_ENCODING"));
    expect(error.message).toBe(error.diagnostic.message);
  });
  it("formats cancellation with the same shared lookup", () => {
    expect(formatDiagnostic("CANCELLED", "ru")).toBe("Операция отменена.");
    expect(formatDiagnostic("CANCELLED")).toBe("Operation cancelled.");
  });
});
