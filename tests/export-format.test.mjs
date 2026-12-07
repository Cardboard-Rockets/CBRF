import { expect, it } from "vitest";
import {
  exportHeader,
  exportDefinition,
  exportSelection,
  exportRecord,
} from "../packages/core/dist/export-format.js";
import { parseBytes } from "../packages/core/dist/parser.js";

it("writes canonical CBRF and round-trips text, binary, exact numbers and NULL", async () => {
  const input = await parseBytes(
    "db\n@t\n|id BIGINT UNSIGNED\n|`text` VARCHAR(50)\n|payload VARBINARY(10)\n|missing INT\n---\n",
  );
  const columns = ["id", "text", "payload", "missing"];
  const output =
    exportHeader("db") +
    exportDefinition(input.definitions[0]) +
    exportSelection("t", columns) +
    exportRecord(
      [
        "18446744073709551615",
        'Здравствуйте 🌱\n"slash\\\u0000',
        Uint8Array.of(0, 255),
        null,
      ],
      columns.length,
    );
  await input.dispose();
  expect(output.startsWith("`db`\n%CBRF 1.0\n")).toBe(true);
  expect(output).toContain("@`t`\n|`id` BIGINT UNSIGNED");
  expect(output).toContain("|`t`|\n|`id`\n|`text`");
  expect(output).toContain('!"AP8="\n!NULL\n---\n');
  expect(output).not.toContain("\r");
  const parsed = await parseBytes(output);
  try {
    const [row] = await Array.fromAsync(parsed.spool.records());
    expect(row.values.map(({ kind, value }) => [kind, value])).toEqual([
      ["string", "18446744073709551615"],
      ["string", 'Здравствуйте 🌱\n"slash\\\u0000'],
      ["string", "AP8="],
      ["null", undefined],
    ]);
  } finally {
    await parsed.dispose();
  }
});

it("rejects malformed Unicode, column count mismatch and unrepresentable types", () => {
  expect(() => exportRecord(["\ud800"], 1)).toThrow();
  expect(() => exportRecord([null], 2)).toThrow();
  expect(() => exportRecord([3], 1)).toThrow();
});
