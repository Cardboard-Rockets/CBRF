import type {
  PlannedSqlObject,
  SqlPlanningContext,
} from "./planner-sql-objects.js";
import type { SqlObjectReference } from "./mysql-object-metadata.js";
import { objectSql } from "./sql-object.js";
import { checkSqlObject, checkComposedCreate } from "./sql-object-validator.js";
import { CbrfError } from "./model.js";

export interface CompiledSqlObject {
  readonly ref: SqlObjectReference;
  readonly sql: string;
  readonly sqlMode: string;
  readonly characterSetClient: string;
  readonly collationConnection: string;
  readonly databaseCollation: string;
  readonly definerUser?: string;
  readonly definerHost?: string;
  readonly algorithm?: string;
  readonly security?: string;
  readonly actionOrder?: number;
}

const prepared = new WeakSet<CompiledSqlObject>();
export const isCompiledSqlObject = (value: CompiledSqlObject): boolean =>
  prepared.has(value);
const q = (name: string) =>
  "\x60" + name.replaceAll("\x60", "\x60\x60") + "\x60";

export function compileCreateSqlObject(
  entry: PlannedSqlObject,
  context: SqlPlanningContext,
): CompiledSqlObject {
  const { definition: object } = entry;
  const fail = (): never => {
    throw new CbrfError(
      "CBRF_V2_CREATE_UNSUPPORTED",
      object.nameSpan,
      "semantic",
    );
  };
  if (entry.status !== "missing") return fail();
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(context.serverVersion);
  if (!version) return fail();
  const serverVersion =
    Number(version[1]) * 10000 + Number(version[2]) * 100 + Number(version[3]);
  const get = (key: string) =>
    object.metadata.find((entry) => entry.key === key)?.value;
  const sqlMode = String(get("SQL_MODE") ?? context.sqlMode);
  if (checkSqlObject(object, { serverVersion, sqlMode }).status !== "checked")
    return fail();
  const charset = String(
    get("CHARACTER_SET_CLIENT") ?? context.characterSetClient,
  );
  const collation = String(
    get("COLLATION_CONNECTION") ?? context.collationConnection,
  );
  const databaseCollation = String(
    get("DATABASE_COLLATION") ?? context.databaseCollation,
  );
  if (context.databaseCollation !== databaseCollation || !charset || !collation)
    return fail();
  const user = entry.definer === "preserve" ? get("DEFINER_USER") : undefined;
  const host = entry.definer === "preserve" ? get("DEFINER_HOST") : undefined;
  if ((user === undefined) !== (host === undefined)) return fail();
  if (
    user !== undefined &&
    (typeof user !== "string" ||
      typeof host !== "string" ||
      /[\0\r\n]/.test(user) ||
      /[\0\r\n]/.test(host))
  )
    return fail();
  const parts: string[] = ["CREATE"];
  if (object.kind === "view") {
    const algorithm = get("ALGORITHM");
    if (algorithm !== undefined) {
      if (
        algorithm !== "UNDEFINED" &&
        algorithm !== "MERGE" &&
        algorithm !== "TEMPTABLE"
      )
        return fail();
      parts.push("ALGORITHM=" + algorithm);
    }
  }
  if (typeof user === "string" && typeof host === "string")
    parts.push("DEFINER=" + q(user) + "@" + q(host));
  if (object.kind === "view") {
    const security = get("SQL_SECURITY");
    if (security !== undefined) {
      if (security !== "DEFINER" && security !== "INVOKER") return fail();
      parts.push("SQL SECURITY " + security);
    }
  }
  parts.push(object.kind.toUpperCase(), q(object.name), objectSql(object));
  const sql = parts.join(" ");
  if (!checkComposedCreate(object.kind, sql, serverVersion, sqlMode))
    return fail();
  const algorithm = get("ALGORITHM"),
    security = get("SQL_SECURITY"),
    actionOrder = get("ACTION_ORDER");
  const result: CompiledSqlObject = Object.freeze({
    ref: Object.freeze({ kind: object.kind, name: object.name }),
    sql,
    sqlMode,
    characterSetClient: charset,
    collationConnection: collation,
    databaseCollation,
    ...(typeof algorithm === "string" ? { algorithm } : {}),
    ...(typeof security === "string" ? { security } : {}),
    ...(typeof actionOrder === "number" ? { actionOrder } : {}),
    ...(typeof user === "string" && typeof host === "string"
      ? { definerUser: user, definerHost: host }
      : {}),
  });
  prepared.add(result);
  return result;
}
