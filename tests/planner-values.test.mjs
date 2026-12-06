import { describe, it, expect } from "vitest";
import { parseDdl } from "../packages/core/dist/ddl.js";
import { validatePlannedRecord } from "../packages/core/dist/planner-values.js";
const pos = { line: 1, column: 1, byteOffset: 0 },
  span = { start: pos, end: pos };
function validate(type, value, kind = "string") {
  const definition = {
    table: "t",
    elements: [parseDdl("v " + type, pos)],
    span,
  };
  return validatePlannedRecord(
    {
      ordinal: 0,
      selection: { id: 0, table: "t", columns: ["v"], mode: "strict", span },
      values: [kind === "string" ? { kind, value, span } : { kind, span }],
      span,
    },
    definition,
  );
}
describe("planned typed representations preserve exact values", () => {
  it.each([
    ["DECIMAL(5,2)", "1e2"],
    ["DECIMAL(5,2) UNSIGNED", "-0e3"],
    ["BIGINT UNSIGNED", "18446744073709551615"],
    ["BIGINT", "-9223372036854775808"],
    [
      "DECIMAL(65,30)",
      "12345678901234567890123456789012345.123456789012345678901234567890",
    ],
    ["BIT(8)", "00000101"],
    ["BLOB", "/wAA"],
    ["BLOB", ""],
    ["VARCHAR(4)", "😀漢字a"],
    ["TIME(6)", "-838:59:58.999999"],
    ["DATETIME(6)", "2024-02-29 12:34:56.123456"],
    ["TIMESTAMP", "2038-01-19 03:14:07"],
    ["YEAR", "0000"],
    ["JSON", '{"n":123456789012345678901234567890,"x":1e999}'],
  ])("accepts %s exact %s", (type, value) =>
    expect(validate(type, value)).toEqual([]),
  );
  it.each([
    ["BIGINT UNSIGNED", "18446744073709551616"],
    ["TINYINT", "128"],
    ["INT UNSIGNED", "-1"],
    ["DECIMAL(5,2)", "1000"],
    ["DECIMAL(5,2)", "1.001"],
    ["BIT(8)", "101"],
    ["BLOB", "YQ"],
    ["VARBINARY(1)", "YWI="],
    ["DATE", "2023-02-29"],
    ["TIME", "839:00:00"],
    ["TIME(6)", "838:59:59.000001"],
    ["DATETIME", "2024-01-01 24:00:00"],
    ["TIMESTAMP", "2038-01-19 03:14:08"],
    ["YEAR", "1900"],
    ["JSON", '{"n":01}'],
    ["JSON", '{"x":true,}'],
    ["FLOAT", "1e999"],
    ["DOUBLE", "1e-999"],
    ["FLOAT", "1e-99"],
    ["VARCHAR(1)", "ab"],
  ])("rejects %s invalid %s", (type, value) =>
    expect(validate(type, value)).toHaveLength(1),
  );
  it("allows explicit NULL on auto increment but rejects other NOT NULL", () => {
    expect(validate("INT AUTO_INCREMENT", undefined, "null")).toEqual([]);
    expect(validate("INT NOT NULL", undefined, "null")).toHaveLength(1);
    expect(validate("INT NOT NULL", undefined, "default")).toHaveLength(1);
    expect(validate("INT NOT NULL DEFAULT 1", undefined, "default")).toEqual(
      [],
    );
  });
});
