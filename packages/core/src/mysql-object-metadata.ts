import type { MetadataRow, ServerSettings } from "./mysql-schema.js";
import { quoteIdentifier } from "./mysql.js";
import { CbrfError } from "./model.js";
import type { ServerCreate } from "./sql-object-validator.js";
import type { SqlObjectKind } from "./sql-object.js";

export interface SqlObjectReference {
  kind: SqlObjectKind;
  name: string;
}

export type SqlObjectMetadataResult =
  | {
      status: "unavailable";
      object: SqlObjectReference;
      reason:
        | "hidden-definition"
        | "insufficient-context"
        | "unsupported-create"
        | "identity-mismatch";
    }
  | {
      status: "available";
      object: SqlObjectReference;
      definition: ServerCreate;
      context: {
        sqlMode?: string;
        characterSetClient: string;
        collationConnection: string;
        databaseCollation?: string;
        actionOrder?: number;
        event?: string;
        timing?: string;
        table?: string;
      };
    };

type ReadRows = (
  sql: string,
  values: string[],
  signal?: AbortSignal,
  showCreate?: boolean,
) => Promise<MetadataRow[]>;
export type AvailableSqlObject = Extract<
  SqlObjectMetadataResult,
  { status: "available" }
>;

const nameSort = (a: SqlObjectReference, b: SqlObjectReference): number =>
  a.kind < b.kind
    ? -1
    : a.kind > b.kind
      ? 1
      : a.name < b.name
        ? -1
        : a.name > b.name
          ? 1
          : 0;
const words = {
  view: "VIEW",
  trigger: "TRIGGER",
  procedure: "PROCEDURE",
  function: "FUNCTION",
} as const;
const ddlFields = {
  view: "Create View",
  trigger: "SQL Original Statement",
  procedure: "Create Procedure",
  function: "Create Function",
} as const;
function value(
  row: MetadataRow | undefined,
  field: string,
): string | undefined {
  const found = row?.[field];
  return typeof found === "string" ? found : undefined;
}

export async function listSqlObjects(
  rows: ReadRows,
  database: string,
  signal?: AbortSignal,
): Promise<SqlObjectReference[]> {
  const result = await rows(
    "SELECT 'view' AS kind, TABLE_NAME AS name FROM INFORMATION_SCHEMA.VIEWS WHERE BINARY TABLE_SCHEMA = BINARY ? " +
      "UNION ALL SELECT 'trigger', TRIGGER_NAME FROM INFORMATION_SCHEMA.TRIGGERS WHERE BINARY TRIGGER_SCHEMA = BINARY ? " +
      "UNION ALL SELECT LOWER(ROUTINE_TYPE), ROUTINE_NAME FROM INFORMATION_SCHEMA.ROUTINES WHERE BINARY ROUTINE_SCHEMA = BINARY ?",
    [database, database, database],
    signal,
  );
  return result
    .flatMap((row): SqlObjectReference[] => {
      const kind = row.kind;
      return (kind === "view" ||
        kind === "trigger" ||
        kind === "procedure" ||
        kind === "function") &&
        typeof row.name === "string"
        ? [{ kind, name: row.name }]
        : [];
    })
    .sort(nameSort);
}

export async function readSqlObject(
  rows: ReadRows,
  database: string,
  server: ServerSettings,
  object: SqlObjectReference,
  signal?: AbortSignal,
): Promise<SqlObjectMetadataResult> {
  const unavailable = (
    reason: Extract<
      SqlObjectMetadataResult,
      { status: "unavailable" }
    >["reason"],
  ): SqlObjectMetadataResult => ({ status: "unavailable", object, reason });
  if (!Object.hasOwn(words, object.kind))
    return unavailable("unsupported-create");
  const name = quoteIdentifier(database) + "." + quoteIdentifier(object.name);
  let row: MetadataRow | undefined;
  try {
    [row] = await rows(
      "SHOW CREATE " + words[object.kind] + " " + name,
      [],
      signal,
      true,
    );
  } catch (error) {
    if (
      error instanceof CbrfError &&
      error.diagnostic.code === "MYSQL_OBJECT_DEFINITION_UNAVAILABLE"
    )
      return unavailable("hidden-definition");
    throw error;
  }
  const ddl = value(row, ddlFields[object.kind]);
  if (!ddl) return unavailable("hidden-definition");
  const characterSetClient = value(row, "character_set_client");
  const collationConnection = value(row, "collation_connection");
  const sqlMode = object.kind === "view" ? undefined : value(row, "sql_mode");
  const databaseCollation =
    object.kind === "view" ? undefined : value(row, "Database Collation");
  if (
    !characterSetClient ||
    !collationConnection ||
    (object.kind !== "view" && (sqlMode === undefined || !databaseCollation))
  )
    return unavailable("insufficient-context");
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(server.version);
  if (!version) return unavailable("insufficient-context");
  const number =
    Number(version[1]) * 10000 + Number(version[2]) * 100 + Number(version[3]);
  const { extractServerCreate } = await import("./sql-object-validator.js");
  const definition = extractServerCreate(
    object.kind,
    ddl,
    number,
    sqlMode ?? server.sqlMode,
  );
  if (!definition) return unavailable("unsupported-create");
  // Inventory references carry canonical spellings, not user-supplied aliases.
  // Case-dependent mismatches are unresolved rather than normalized in the client.
  if (
    definition.name !== object.name ||
    (definition.schema !== undefined && definition.schema !== database)
  )
    return unavailable("identity-mismatch");
  const context: AvailableSqlObject["context"] = {
    characterSetClient,
    collationConnection,
    ...(sqlMode === undefined ? {} : { sqlMode }),
    ...(databaseCollation === undefined ? {} : { databaseCollation }),
  };
  if (object.kind === "trigger") {
    const [item] = await rows(
      "SELECT ACTION_ORDER AS actionOrder, EVENT_MANIPULATION AS event, ACTION_TIMING AS timing, EVENT_OBJECT_TABLE AS targetTable " +
        "FROM INFORMATION_SCHEMA.TRIGGERS WHERE BINARY TRIGGER_SCHEMA = BINARY ? AND BINARY TRIGGER_NAME = BINARY ?",
      [database, object.name],
      signal,
    );
    const actionOrder = Number(item?.actionOrder);
    const event = value(item, "event"),
      timing = value(item, "timing"),
      table = value(item, "targetTable");
    if (
      !Number.isSafeInteger(actionOrder) ||
      actionOrder < 1 ||
      !event ||
      !timing ||
      !table
    )
      return unavailable("insufficient-context");
    Object.assign(context, { actionOrder, event, timing, table });
  }
  return { status: "available", object, definition, context };
}

export function compareSqlObjectMetadata(
  left: SqlObjectMetadataResult,
  right: SqlObjectMetadataResult,
): "equivalent" | "incompatible" | "unresolved" {
  if (left.status !== "available" || right.status !== "available")
    return "unresolved";
  if (
    left.object.kind !== right.object.kind ||
    left.object.name !== right.object.name
  )
    return "incompatible";
  const a = left.definition,
    b = right.definition;
  if (
    a.definerUser !== b.definerUser ||
    a.definerHost !== b.definerHost ||
    a.algorithm !== b.algorithm ||
    a.security !== b.security
  )
    return "incompatible";
  const fields: Array<keyof AvailableSqlObject["context"]> = [
    "sqlMode",
    "characterSetClient",
    "collationConnection",
    "databaseCollation",
    "actionOrder",
    "event",
    "timing",
    "table",
  ];
  for (const field of fields) {
    if (field === "sqlMode") {
      const mode = (item: string | undefined) =>
        item?.split(",").sort().join(",");
      if (mode(left.context.sqlMode) !== mode(right.context.sqlMode))
        return "incompatible";
    } else if (left.context[field] !== right.context[field])
      return "incompatible";
  }
  // Different SQL tokens are not claimed to have the same behavior. Some
  // differences (for example lexical aliases) need a stronger comparator.
  return a.tokenSignature === b.tokenSignature ? "equivalent" : "unresolved";
}
