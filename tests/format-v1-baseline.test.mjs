import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import {
  exportDefinition,
  exportHeader,
  exportRecord,
  exportSelection,
} from "../packages/core/dist/export-format.js";
import { parseBytes } from "../packages/core/dist/parser.js";

it("preserves the historical CBRF 1.0 wildcard in a quoted single-column selection", async () => {
  const document = await parseBytes(
    "\uFEFFfixture_db\r\n|fixture|?\r\n|\x60*\x60\r\n---\r\n!DEFAULT\r\n---",
  );
  try {
    expect(document.version).toBe("1.0");
    const [selection] = document.selections;
    expect(selection).toMatchObject({ columns: "*", mode: "skip" });
    const [row] = await Array.fromAsync(document.spool.records());
    expect(row.values[0].kind).toBe("default");
    expect(row.span.start.line).toBe(5);
  } finally {
    await document.dispose();
  }
});

it("retains the released CBRF 1.0 writer's exact bytes", async () => {
  const expected = await readFile(
    new URL("./fixtures/baseline-v1/canonical-export.cbrf", import.meta.url),
  );
  const document = await parseBytes(
    "fixture_db\n@fixture\n|id BIGINT UNSIGNED\n|payload VARBINARY(8)\n|note VARCHAR(80)\n|missing INT\n|PRIMARY KEY (id)\n---\n",
  );
  try {
    const actual =
      exportHeader("fixture_db") +
      exportDefinition(document.definitions[0]) +
      exportSelection("fixture", ["id", "payload", "note", "missing"]) +
      exportRecord(
        ["18446744073709551615", Uint8Array.of(0, 255), 'строка\n"\\', null],
        4,
      );
    expect(Buffer.from(actual)).toEqual(expected);
  } finally {
    await document.dispose();
  }
});
