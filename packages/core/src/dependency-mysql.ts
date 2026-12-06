import { parseDdl, type DdlNode, type DdlType } from "./ddl.js";
import { CbrfError, pointSpan } from "./model.js";
import type { Definition } from "./parser.js";
import type { TableMetadata } from "./mysql-schema.js";
const span = pointSpan({ line: 1, column: 1, byteOffset: 0 });
export function metadataDefinition(metadata: TableMetadata): Definition {
  const elements: DdlNode[] = metadata.columns.map((row) => {
    const node = parseDdl(
      "`" +
        String(row.COLUMN_NAME).replaceAll("`", "``") +
        "` " +
        String(row.COLUMN_TYPE),
      span.start,
    );
    if (node.kind !== "column")
      throw new CbrfError("UNSUPPORTED_STRUCTURE_ELEMENT", span, "semantic");
    node.attributes.push({
      kind: "nullability",
      nullable: row.IS_NULLABLE === "YES",
    });
    if (
      /DEFAULT_GENERATED/i.test(String(row.EXTRA)) &&
      row.COLUMN_DEFAULT !== null
    )
      node.attributes.push({
        kind: "default",
        value: { kind: "expression", expression: { postfix: [], span } },
      });
    else if (row.COLUMN_DEFAULT !== null) {
      let literal = String(row.COLUMN_DEFAULT);
      if (node.type.name === "BIT" && /^b'[01]+'$/i.test(literal))
        literal = BigInt("0b" + literal.slice(2, -1)).toString();
      if (
        /BINARY|BLOB/.test(node.type.name) &&
        /^0x(?:[a-f0-9]{2})*$/i.test(literal)
      ) {
        const bytes = Buffer.from(literal.slice(2), "hex");
        node.attributes.push({
          kind: "default",
          value: {
            kind: "string",
            value: bytes.toString("base64"),
            encoding: "base64",
          },
        });
      } else
        node.attributes.push({
          kind: "default",
          value: { kind: "string", value: literal },
        });
    }
    if (/auto_increment/i.test(String(row.EXTRA)))
      node.attributes.push({ kind: "auto-increment" });
    if (row.GENERATION_EXPRESSION)
      node.attributes.push({
        kind: "generated",
        expression: { postfix: [], span },
        storage: /STORED/i.test(String(row.EXTRA)) ? "STORED" : "VIRTUAL",
      });
    for (const [key, kind] of [
      ["CHARACTER_SET_NAME", "charset"],
      ["COLLATION_NAME", "collation"],
    ] as const)
      if (row[key]) node.attributes.push({ kind, value: String(row[key]) });
    return node;
  });
  const groups = new Map<string, typeof metadata.foreignKeys>();
  for (const row of metadata.foreignKeys) {
    const name = String(row.CONSTRAINT_NAME);
    const list = groups.get(name) ?? [];
    list.push(row);
    groups.set(name, list);
  }
  for (const [name, rows] of groups)
    elements.push({
      kind: "foreign",
      name,
      constraintName: name,
      columns: rows.map((r) => ({
        name: String(r.COLUMN_NAME),
        prefix: null,
        direction: null,
      })),
      referencedTable: String(rows[0]!.REFERENCED_TABLE_NAME),
      referencedColumns: rows.map((r) => ({
        name: String(r.REFERENCED_COLUMN_NAME),
        prefix: null,
        direction: null,
      })),
      onDelete: String(rows[0]!.DELETE_RULE),
      onUpdate: String(rows[0]!.UPDATE_RULE),
      span,
    });
  return { table: metadata.name, elements, span };
}
/** Only grammar-selected cast targets; no SQL from a file is interpolated. */
export function dependencyCast(type: DdlType): string {
  if (
    [
      "TINYINT",
      "SMALLINT",
      "MEDIUMINT",
      "INT",
      "INTEGER",
      "BIGINT",
      "BIT",
      "YEAR",
    ].includes(type.name)
  )
    return type.unsigned || type.name === "BIT" ? "UNSIGNED" : "SIGNED";
  if (["DECIMAL", "NUMERIC"].includes(type.name)) {
    const p = type.parameters[0] ?? "10",
      s = type.parameters[1] ?? "0";
    if (
      !/^\d+$/.test(p) ||
      !/^\d+$/.test(s) ||
      Number(p) > 65 ||
      Number(s) > 30 ||
      Number(s) > Number(p)
    )
      throw new CbrfError("UNSUPPORTED_STRUCTURE_ELEMENT", span, "semantic");
    return `DECIMAL(${p},${s})`;
  }
  if (["FLOAT", "DOUBLE", "DOUBLE PRECISION"].includes(type.name))
    return type.name === "FLOAT" ? "FLOAT" : "DOUBLE";
  if (["DATE", "TIME", "DATETIME", "TIMESTAMP"].includes(type.name)) {
    const name = type.name === "TIMESTAMP" ? "DATETIME" : type.name;
    return name === "DATE" ? name : `${name}(6)`;
  }
  throw new CbrfError("UNSUPPORTED_STRUCTURE_ELEMENT", span, "semantic");
}
