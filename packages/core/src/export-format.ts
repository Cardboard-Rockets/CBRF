import { renderDefinitionLine } from "./ddl-generator.js";
import { quoteIdentifier } from "./mysql.js";
import { CbrfError, pointSpan } from "./model.js";
import type { Definition } from "./parser.js";
import type { FormatVersion } from "./sql-object.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
export type ExportValue = string | Uint8Array | null;

export function exportHeader(
  database: string,
  version: FormatVersion = "1.0",
): string {
  return `${quoteIdentifier(database)}\n%CBRF ${version}\n`;
}

export function exportDefinition(definition: Definition): string {
  try {
    if (!definition.elements.some((item) => item.kind === "column"))
      throw new Error("Missing columns");
    const lines = definition.elements.map((item) => renderDefinitionLine(item));
    if (lines.some((line) => /[\r\n]/.test(line)))
      throw new Error("Multiline definition");
    return `\n@${quoteIdentifier(definition.table)}\n${lines
      .map((line) => "|" + line)
      .join("\n")}\n---\n`;
  } catch {
    throw new CbrfError(
      "UNSUPPORTED_STRUCTURE_ELEMENT",
      definition.span,
      "semantic",
    );
  }
}

export function exportSelection(
  table: string,
  columns: readonly string[],
): string {
  if (!columns.length)
    throw new CbrfError("UNSUPPORTED_STRUCTURE_ELEMENT", origin, "semantic");
  return `\n|${quoteIdentifier(table)}|\n${columns
    .map((column) => "|" + quoteIdentifier(column))
    .join("\n")}\n---\n`;
}

export function exportRecord(
  row: readonly ExportValue[],
  width: number,
): string {
  if (row.length !== width || !width)
    throw new CbrfError("VALUE_COUNT_MISMATCH", origin, "semantic");
  return (
    row
      .map((value) => {
        if (value === null) return "!NULL\n";
        if (value instanceof Uint8Array)
          return `!"${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64")}"\n`;
        if (typeof value !== "string" || /[\uD800-\uDFFF]/u.test(value))
          throw new CbrfError("VALUE_CONVERSION_ERROR", origin, "semantic");
        return `!${JSON.stringify(value)}\n`;
      })
      .join("") + "---\n"
  );
}
