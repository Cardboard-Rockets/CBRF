import { createHash } from "node:crypto";
import { compareTable, normalizeServerLiterals } from "./comparator.js";
import { parseDdl, type DdlNode } from "./ddl.js";
import { parseIdentifier } from "./lexer.js";
import { CbrfError, pointSpan } from "./model.js";
import { quoteIdentifier } from "./mysql.js";
import type { MetadataRow, TableMetadata } from "./mysql-schema.js";
import type { Definition } from "./parser.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const fail = () =>
  new CbrfError("UNSUPPORTED_STRUCTURE_ELEMENT", origin, "semantic");
const plain = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z0-9_]+$/.test(value) ? value : null;
const copyExcept = (row: MetadataRow, keys: readonly string[]) =>
  Object.fromEntries(
    Object.entries(row).filter(([key]) => !keys.includes(key)),
  );

function canonicalCreateHeader(metadata: TableMetadata): string {
  const ddl = metadata.createStatement;
  if (metadata.server.lowerCaseTableNames !== 2) return ddl;
  // MySQL on a case-insensitive filesystem can print the opened table's
  // lowercase name after SELECT takes a metadata lock. Normalize only the
  // CREATE TABLE header, never column names, literals, or referenced tables.
  return ddl.replace(
    /^CREATE TABLE (`(?:[^`]|``)+`)(?= \()/,
    (header, displayed: string) => {
      const expected = quoteIdentifier(metadata.name);
      return displayed.toLowerCase() === expected.toLowerCase()
        ? "CREATE TABLE " + expected
        : header;
    },
  );
}

function showCreateTail(metadata: TableMetadata): {
  lines: string[];
  engine: string;
} {
  const lines = canonicalCreateHeader(metadata).split("\n");
  if (lines.shift() !== `CREATE TABLE ${quoteIdentifier(metadata.name)} (`)
    throw fail();
  const tail = lines.pop() ?? "";
  const match =
    /^\) ENGINE=([A-Za-z0-9_]+)(?: AUTO_INCREMENT=\d+)?(?: DEFAULT CHARSET=([A-Za-z0-9_]+))?(?: COLLATE=([A-Za-z0-9_]+))?$/.exec(
      tail,
    );
  if (!match?.[1] || !lines.length) throw fail();
  return { lines, engine: match[1] };
}

// The server may return INFORMATION_SCHEMA rows in a different order between
// reads. Sort the complete rows (sequence/ordinal values remain in the keys).
const canonicalRow = (row: MetadataRow) =>
  JSON.stringify(
    Object.keys(row)
      .sort()
      .map((key) => [key, row[key]]),
  );
const canonicalRows = (rows: readonly MetadataRow[]) =>
  rows.map(canonicalRow).sort();

function stableCreateStatement(
  ddl: string,
  noBackslashEscapes: boolean,
): string {
  let quote = "";
  let depth = 0;
  let tableClosed = false;
  for (let i = 0; i < ddl.length; i++) {
    const ch = ddl[i];
    if (quote) {
      if (ch === "\\" && quote !== "`" && !noBackslashEscapes) {
        i++;
      } else if (ch === quote) {
        if (ddl[i + 1] === quote) i++;
        else quote = "";
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && ddl[i + 1] === "*") {
      const end = ddl.indexOf("*/", i + 2);
      if (end < 0) return ddl;
      i = end + 1;
      continue;
    }
    if (ch === "(") depth++;
    if (ch === ")" && depth > 0) {
      depth--;
      if (depth === 0) tableClosed = true;
    }
    if (tableClosed && depth === 0 && ch === " ") {
      const counter = /^ AUTO_INCREMENT\s*=\s*\d+(?=\s|$)/i.exec(ddl.slice(i));
      if (counter) return ddl.slice(0, i) + ddl.slice(i + counter[0].length);
    }
  }
  return ddl;
}

export function exportSchemaFingerprint(metadata: TableMetadata): string {
  // SHOW CREATE retains actual DDL options. Only its volatile table counter is
  // excluded, regardless of optional clauses placed before ENGINE.
  const ddl = stableCreateStatement(
    canonicalCreateHeader(metadata),
    metadata.server.sqlMode.split(",").includes("NO_BACKSLASH_ESCAPES"),
  );
  return createHash("sha256")
    .update(
      JSON.stringify({
        database: metadata.database,
        name: metadata.name,
        engine: metadata.table.ENGINE,
        collation: metadata.table.TABLE_COLLATION,
        createOptions: metadata.table.CREATE_OPTIONS,
        comment: metadata.table.TABLE_COMMENT,
        ddl,
        columns: metadata.columns.map(canonicalRow),
        indexes: canonicalRows(
          metadata.indexes.map((row) => copyExcept(row, ["CARDINALITY"])),
        ),
        foreignKeys: canonicalRows(metadata.foreignKeys),
        checks: canonicalRows(metadata.checks),
        partitions: canonicalRows(
          metadata.partitions.map((row) =>
            Object.fromEntries(
              [
                "PARTITION_NAME",
                "PARTITION_ORDINAL_POSITION",
                "PARTITION_METHOD",
                "PARTITION_EXPRESSION",
                "PARTITION_DESCRIPTION",
                "SUBPARTITION_NAME",
                "SUBPARTITION_ORDINAL_POSITION",
                "SUBPARTITION_METHOD",
                "SUBPARTITION_EXPRESSION",
                "TABLESPACE_NAME",
              ].map((key) => [key, row[key] ?? null]),
            ),
          ),
        ),
      }),
    )
    .digest("hex");
}

export function exportMetadataDefinition(metadata: TableMetadata): Definition {
  try {
    const { lines, engine } = showCreateTail(metadata);
    const charset = plain(metadata.table.CHARACTER_SET_NAME);
    const collation = plain(metadata.table.TABLE_COLLATION);
    if (!charset || !collation || engine.toLowerCase() !== "innodb")
      throw fail();
    const noBackslashEscapes = metadata.server.sqlMode
      .split(",")
      .includes("NO_BACKSLASH_ESCAPES");
    const elements: DdlNode[] = [];
    for (const [index, raw] of lines.entries()) {
      if (
        !raw.startsWith("  ") ||
        raw.endsWith(",") !== index < lines.length - 1
      )
        throw fail();
      let text = raw.slice(2).replace(/,$/, "");
      const name = text.startsWith("`")
        ? parseIdentifier(text, origin.start)
        : undefined;
      const column =
        name && metadata.columns.find((row) => row.COLUMN_NAME === name.name);
      const effectiveCharset =
        (column && plain(column.CHARACTER_SET_NAME)) || charset;
      if (name) {
        const nameLiteral = text.slice(0, name.length);
        text =
          nameLiteral +
          text
            .slice(name.length)
            .replace(
              /^(\s+(?:tinyint|smallint|mediumint|int|integer|bigint|year))\(\d+\)/i,
              "$1",
            );
        if (
          column &&
          String(column.DATA_TYPE).toLowerCase() === "bit" &&
          /^b'[01]+'$/i.test(String(column.COLUMN_DEFAULT ?? ""))
        ) {
          const bit = String(column.COLUMN_DEFAULT);
          text = text.replace(
            /\bDEFAULT\s+b'[01]+'/i,
            "DEFAULT " + BigInt("0b" + bit.slice(2, -1)).toString(),
          );
        }
      } else {
        text = text.replace(
          /\s*\/\*!80016 NOT ENFORCED \*\/$/,
          " NOT ENFORCED",
        );
      }
      elements.push(
        parseDdl(
          normalizeServerLiterals(text, effectiveCharset, noBackslashEscapes),
          origin.start,
        ),
      );
    }
    for (const [option, value] of [
      ["engine", engine],
      ["charset", charset],
      ["collation", collation],
    ] as const)
      elements.push({ kind: "table-option", option, value, span: origin });
    const definition = { table: metadata.name, elements, span: origin };
    if (!compareTable(definition, metadata).equivalent) throw fail();
    return definition;
  } catch {
    throw fail();
  }
}
