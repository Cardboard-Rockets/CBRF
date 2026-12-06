import { Buffer } from "node:buffer";
import { CbrfError, type Diagnostic, type RecordEntry } from "./model.js";
import type { Definition } from "./parser.js";
import type { DdlNode, DdlType } from "./ddl.js";
type Column = Extract<DdlNode, { kind: "column" }>;
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
const binaryTypes = new Set([
  "BINARY",
  "VARBINARY",
  "TINYBLOB",
  "BLOB",
  "MEDIUMBLOB",
  "LONGBLOB",
]);
const integerBits: Record<string, bigint> = {
  TINYINT: 8n,
  SMALLINT: 16n,
  MEDIUMINT: 24n,
  INT: 32n,
  INTEGER: 32n,
  BIGINT: 64n,
};
function calendar(s: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!match) return false;
  const y = Number(match[1]),
    m = Number(match[2]),
    d = Number(match[3]);
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  return (
    y >= 1000 &&
    y <= 9999 &&
    m >= 1 &&
    m <= 12 &&
    d >= 1 &&
    d <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]!
  );
}
function validJson(s: string): boolean {
  // Validate grammar using a numeric-neutral copy; JSON numbers never become JS Number.
  const tokens =
    /\s+|"(?:[^"\\]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|\{|\}|\[|\]|,|:/gy;
  let offset = 0,
    safe = "";
  while (offset < s.length) {
    tokens.lastIndex = offset;
    const m = tokens.exec(s);
    if (!m) return false;
    safe += /^-?\d/.test(m[0]) ? "0" : m[0];
    offset = tokens.lastIndex;
  }
  try {
    JSON.parse(safe);
    return true;
  } catch {
    return false;
  }
}
function validString(s: string, type: DdlType): boolean {
  const name = type.name,
    args = type.parameters;
  const bits = integerBits[name];
  if (bits) {
    if (!/^[+-]?\d+$/.test(s)) return false;
    const n = BigInt(s),
      min = type.unsigned ? 0n : -(1n << (bits - 1n)),
      max = (1n << (type.unsigned ? bits : bits - 1n)) - 1n;
    return n >= min && n <= max;
  }
  if (name === "DECIMAL" || name === "NUMERIC") {
    const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(s);
    if (!m || !(m[2] || m[3])) return false;
    const precision = BigInt(args[0] ?? 10),
      scale = BigInt(args[1] ?? 0);
    let digits = ((m[2] ?? "") + (m[3] ?? "")).replace(/^0+/, "");
    if (!digits) return true;
    if (type.unsigned && m[1] === "-") return false;
    let exponent = BigInt(m[4] ?? 0) - BigInt((m[3] ?? "").length);
    while (digits.endsWith("0")) {
      digits = digits.slice(0, -1);
      exponent++;
    }
    return (
      BigInt(digits.length) + exponent <= precision - scale &&
      -exponent <= scale
    );
  }
  if (["FLOAT", "DOUBLE", "DOUBLE PRECISION"].includes(name)) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(s))
      return false;
    const n = Number(s);
    return (
      Number.isFinite(n) &&
      (n !== 0 || !/[1-9]/.test(s.split(/[eE]/)[0]!)) &&
      (!type.unsigned || n >= 0) &&
      (name !== "FLOAT" ||
        (Number.isFinite(Math.fround(n)) && (n === 0 || Math.fround(n) !== 0)))
    );
  }
  if (binaryTypes.has(name)) {
    if (Buffer.from(s, "base64").toString("base64") !== s) return false;
    const bytes = Buffer.byteLength(s, "base64");
    const limit =
      name === "BINARY" || name === "VARBINARY"
        ? Number(args[0] ?? 1)
        : ({
            TINYBLOB: 255,
            BLOB: 65535,
            MEDIUMBLOB: 16777215,
            LONGBLOB: 4294967295,
          }[name] ?? 0);
    return bytes <= limit;
  }
  if (name === "BIT")
    return /^[01]+$/.test(s) && s.length === Number(args[0] ?? 1);
  if (name === "DATE") return calendar(s);
  if (name === "YEAR")
    return /^\d{4}$/.test(s) && (s === "0000" || (s >= "1901" && s <= "2155"));
  if (["DATETIME", "TIMESTAMP"].includes(name)) {
    const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(
      s,
    );
    if (
      !m ||
      !calendar(m[1]!) ||
      m[2]! > "23" ||
      m[3]! > "59" ||
      m[4]! > "59" ||
      (m[5]?.length ?? 0) > Number(args[0] ?? 0)
    )
      return false;
    return (
      name !== "TIMESTAMP" ||
      (s.slice(0, 19) >= "1970-01-01 00:00:01" &&
        s.slice(0, 19) <= "2038-01-19 03:14:07")
    );
  }
  if (name === "TIME") {
    const m = /^-?(\d{2,3}):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(s);
    return (
      !!m &&
      Number(m[1]) <= 838 &&
      m[2]! <= "59" &&
      m[3]! <= "59" &&
      (m[4]?.length ?? 0) <= Number(args[0] ?? 0) &&
      !(
        Number(m[1]) === 838 &&
        m[2] === "59" &&
        m[3] === "59" &&
        /[1-9]/.test(m[4] ?? "")
      )
    );
  }
  if (name === "JSON") return validJson(s);
  if (["CHAR", "VARCHAR"].includes(name))
    return [...s].length <= Number(args[0] ?? 1);
  // ENUM/SET membership, text byte limits and charset conversion are server-sensitive.
  return ["TINYTEXT", "TEXT", "MEDIUMTEXT", "LONGTEXT", "ENUM", "SET"].includes(
    name,
  );
}
/** Local checks only; planner must also perform server-sensitive checks. Never converts stored values. */
export function validatePlannedRecord(
  record: RecordEntry,
  definition: Definition,
): Diagnostic[] {
  const errors: Diagnostic[] = [];
  const error = (code: string, span = record.span) => {
    if (!errors.length)
      errors.push(new CbrfError(code, span, "semantic").diagnostic);
  };
  const columns = definition.elements.filter(
    (n): n is Column => n.kind === "column",
  );
  const selected =
    record.selection.columns === "*"
      ? columns
          .filter((c) => !c.attributes.some((a) => a.kind === "generated"))
          .map((c) => c.name)
      : record.selection.columns;
  if (selected.length !== record.values.length)
    error("VALUE_COUNT_MISMATCH", record.terminatorSpan ?? record.span);
  const names = new Set<string>();
  for (const [index, name] of selected.entries()) {
    const column = columns.find((c) => fold(c.name) === fold(name));
    if (names.has(fold(name)))
      error("DUPLICATE_COLUMN_SELECTION", record.selection.span);
    names.add(fold(name));
    if (!column) {
      error("COLUMN_NOT_FOUND", record.selection.span);
      continue;
    }
    if (column.attributes.some((a) => a.kind === "generated"))
      error("GENERATED_COLUMN_SELECTED", record.selection.span);
    const value = record.values[index];
    if (!value) continue;
    const notNull =
      column.attributes.some(
        (a) =>
          a.kind === "primary" || (a.kind === "nullability" && !a.nullable),
      ) ||
      definition.elements.some(
        (n) =>
          n.kind === "primary" &&
          n.columns.some((c) => fold(c.name) === fold(name)),
      );
    const auto = column.attributes.some((a) => a.kind === "auto-increment");
    if (value.kind === "null") {
      if (notNull && !auto) error("VALUE_CONVERSION_ERROR", value.span);
    } else if (value.kind === "default") {
      const fallback = column.attributes.find((a) => a.kind === "default");
      if (
        notNull &&
        fallback?.kind === "default" &&
        fallback.value.kind === "null"
      )
        error("VALUE_CONVERSION_ERROR", value.span);
      if (
        notNull &&
        !auto &&
        !column.attributes.some((a) => a.kind === "default")
      )
        error("VALUE_CONVERSION_ERROR", value.span);
    } else if (
      value.kind === "string" &&
      !validString(value.value, column.type)
    )
      error(
        binaryTypes.has(column.type.name) &&
          Buffer.from(value.value, "base64").toString("base64") !== value.value
          ? "INVALID_BASE64"
          : "VALUE_CONVERSION_ERROR",
        value.span,
      );
  }
  // Omitted NOT NULL columns also need an effective default or AUTO_INCREMENT.
  for (const column of columns)
    if (
      !names.has(fold(column.name)) &&
      !column.attributes.some((a) =>
        ["generated", "default", "auto-increment"].includes(a.kind),
      )
    ) {
      const required =
        column.attributes.some(
          (a) =>
            a.kind === "primary" || (a.kind === "nullability" && !a.nullable),
        ) ||
        definition.elements.some(
          (n) =>
            n.kind === "primary" &&
            n.columns.some((c) => fold(c.name) === fold(column.name)),
        );
      if (required) error("VALUE_CONVERSION_ERROR", record.selection.span);
    }
  for (const check of plannedValueChecks(record, definition)) {
    const column = columns.find((c) => c.name === check.column)!;
    if (!validString(check.value, column.type))
      error("VALUE_CONVERSION_ERROR", record.span);
  }
  return errors;
}

/** Explicit strings and determinable constants, for read-only server-sensitive checks. */
export function plannedValueChecks(
  record: RecordEntry,
  definition: Definition,
): { column: string; value: string }[] {
  const columns = definition.elements.filter(
    (n): n is Column => n.kind === "column",
  );
  const selected =
    record.selection.columns === "*"
      ? columns
          .filter((c) => !c.attributes.some((a) => a.kind === "generated"))
          .map((c) => c.name)
      : record.selection.columns;
  const checks: { column: string; value: string }[] = [];
  for (const column of columns) {
    if (column.attributes.some((a) => a.kind === "generated")) continue;
    const index = selected.findIndex(
      (name) => fold(name) === fold(column.name),
    );
    const value = index < 0 ? undefined : record.values[index];
    if (value?.kind === "string") {
      checks.push({ column: column.name, value: value.value });
      continue;
    }
    if (value?.kind === "null") continue;
    const attr = column.attributes.find((a) => a.kind === "default");
    if (
      attr?.kind !== "default" ||
      (attr.value.kind !== "string" && attr.value.kind !== "number")
    )
      continue;
    const d = attr.value;
    let encoded = d.value;
    if (binaryTypes.has(column.type.name) && d.encoding !== "base64")
      encoded = Buffer.from(encoded, "utf8").toString("base64");
    if (column.type.name === "BIT" && /^\d+$/.test(encoded))
      encoded = BigInt(encoded)
        .toString(2)
        .padStart(Number(column.type.parameters[0] ?? 1), "0");
    checks.push({ column: column.name, value: encoded });
  }
  return checks;
}
