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

function showCreateTail(metadata: TableMetadata): {
  lines: string[];
  engine: string;
} {
  const lines = metadata.createStatement.split("\n");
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

export function exportSchemaFingerprint(metadata: TableMetadata): string {
  const { lines, engine } = showCreateTail(metadata);
  return createHash("sha256")
    .update(
      JSON.stringify({
        database: metadata.database,
        name: metadata.name,
        engine,
        collation: metadata.table.TABLE_COLLATION,
        createOptions: metadata.table.CREATE_OPTIONS,
        comment: metadata.table.TABLE_COMMENT,
        ddl: lines,
        columns: metadata.columns,
        indexes: metadata.indexes.map((row) =>
          copyExcept(row, ["CARDINALITY"]),
        ),
        foreignKeys: metadata.foreignKeys,
        checks: metadata.checks,
        partitions: metadata.partitions.map((row) =>
          Object.fromEntries(
            [
              "PARTITION_NAME",
              "PARTITION_METHOD",
              "PARTITION_EXPRESSION",
              "PARTITION_DESCRIPTION",
              "TABLESPACE_NAME",
            ].map((key) => [key, row[key]]),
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
