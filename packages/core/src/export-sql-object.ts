import { quoteIdentifier } from "./mysql.js";
import type { SqlObjectMetadataResult } from "./mysql-object-metadata.js";
import { CbrfError, pointSpan } from "./model.js";

type AvailableSqlObject = Extract<
  SqlObjectMetadataResult,
  { status: "available" }
>;

export function exportSqlObject(object: AvailableSqlObject): string {
  const { kind, name } = object.object;
  const { definition: ddl, context } = object;
  if (
    !ddl.tail ||
    ddl.tail.includes("\r") ||
    ddl.tail.split("\n").some((line) => line.startsWith("%"))
  )
    throw new CbrfError(
      "UNSUPPORTED_STRUCTURE_ELEMENT",
      pointSpan({ line: 1, column: 1, byteOffset: 0 }),
      "semantic",
    );
  if (ddl.kind !== kind || ddl.name !== name)
    throw new CbrfError(
      "UNSUPPORTED_STRUCTURE_ELEMENT",
      pointSpan({ line: 1, column: 1, byteOffset: 0 }),
      "semantic",
    );
  const metadata: Array<[string, string | number | undefined]> = [
    ["ALGORITHM", ddl.algorithm],
    ["SQL_SECURITY", ddl.security],
    ["DEFINER_USER", ddl.definerUser],
    ["DEFINER_HOST", ddl.definerHost],
    ["CHARACTER_SET_CLIENT", context.characterSetClient],
    ["COLLATION_CONNECTION", context.collationConnection],
    ["SQL_MODE", context.sqlMode],
    ["DATABASE_COLLATION", context.databaseCollation],
    ["ACTION_ORDER", context.actionOrder],
  ];
  const lines = [
    "",
    kind + "@" + quoteIdentifier(name),
    ...metadata.flatMap(([key, value]) =>
      value === undefined ? [] : ["|%" + key + " " + JSON.stringify(value)],
    ),
    ...ddl.tail.split("\n").map((line) => "|" + line),
    "---",
    "",
  ];
  return lines.join("\n");
}
