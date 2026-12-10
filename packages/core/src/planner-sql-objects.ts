import type { ParsedDocument } from "./parser.js";
import type { PlannerAdapter } from "./planner.js";
import type {
  AvailableSqlObject,
  SqlObjectReference,
  SqlObjectMetadataResult,
} from "./mysql-object-metadata.js";
import type { SqlObjectDefinition } from "./sql-object.js";
import { objectSql } from "./sql-object.js";
import { CbrfError, pointSpan, type Diagnostic } from "./model.js";
import { createHash } from "node:crypto";
import { exportSchemaFingerprint } from "./export-mysql-metadata.js";

export interface SqlPlanningContext {
  account: string;
  serverVersion: string;
  databaseCollation: string;
  characterSetClient: string;
  collationConnection: string;
  sqlMode: string;
  /** Direct privilege evidence; unknown or inherited-only privileges are not assumed. */
  globalPrivileges: string[];
  schemaPrivileges: string[];
}

export interface SqlPlanningPolicy {
  definer?: "preserve" | "current-user";
  allowForeignDefiner?: boolean;
  allowDynamicDependencies?: boolean;
  allowExistingTriggers?: boolean;
}

export interface PlannedSqlObject {
  definition: SqlObjectDefinition;
  status: "missing" | "equivalent" | "incompatible" | "unresolved";
  dependencies: string[];
  definer: "preserve" | "current-user";
  effectiveDefiner?: string;
  sqlSecurity?: "DEFINER" | "INVOKER";
}

export interface SqlPlanData {
  status: "ready" | "invalid" | "unresolved";
  diagnostics: Diagnostic[];
  warnings: string[];
  objects: PlannedSqlObject[];
  beforeRows: SqlObjectReference[];
  afterRows: SqlObjectReference[];
  fingerprint?: string;
}

const keyOf = ({ kind, name }: SqlObjectReference) => kind + ":" + name;
const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const upper = (kind: SqlObjectDefinition["kind"]) => kind.toUpperCase();
const q = (name: string) =>
  "\x60" + name.replaceAll("\x60", "\x60\x60") + "\x60";
function versionNumber(version: string | undefined): number | undefined {
  const match = version && /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match
    ? Number(match[1]) * 10000 + Number(match[2]) * 100 + Number(match[3])
    : undefined;
}

function fingerprint(input: unknown): string {
  return createHash("sha256").update(JSON.stringify(input)).digest("hex");
}
function normalizeMode(mode: string): string {
  return mode.split(",").sort().join(",");
}

export async function planSqlObjects(
  document: ParsedDocument,
  adapter: PlannerAdapter,
  policy: SqlPlanningPolicy = {},
  signal?: AbortSignal,
  created: readonly AvailableSqlObject[] = [],
): Promise<SqlPlanData> {
  const result: SqlPlanData = {
    status: "ready",
    diagnostics: [],
    warnings: [],
    objects: [],
    beforeRows: [],
    afterRows: [],
  };
  const problem = (
    code: string,
    object?: SqlObjectDefinition,
    unresolved = false,
  ) => {
    const diagnostic = new CbrfError(
      code,
      object?.nameSpan ?? document.versionSpan ?? origin,
      "semantic",
    ).diagnostic;
    if (object)
      diagnostic.sqlObject = {
        formatVersion: "2.0",
        kind: object.kind,
        name: object.name,
      };
    result.diagnostics.push(diagnostic);
    if (!unresolved) result.status = "invalid";
    else if (result.status === "ready") result.status = "unresolved";
  };
  if (document.database !== adapter.database) {
    problem("CBRF_V2_TARGET_MISMATCH");
    return result;
  }
  const touched = new Set<string>();
  for await (const row of document.spool.records(signal))
    touched.add(row.selection.table);
  const items = document.objects ?? [];
  if (!items.length && !touched.size) return result;
  if (
    !adapter.sqlPlanningContext ||
    !adapter.listSqlObjects ||
    !adapter.sqlObject
  ) {
    problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", undefined, true);
    return result;
  }
  const context = await adapter.sqlPlanningContext(signal);
  const mysqlVersion = versionNumber(context.serverVersion);
  if (!mysqlVersion || !context.account || !context.databaseCollation) {
    problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", undefined, true);
    return result;
  }
  const inventory = [...(await adapter.listSqlObjects(signal))];
  const byKey = new Map(inventory.map((ref) => [keyOf(ref), ref]));
  const acknowledged = new Set<string>();
  for (const acquired of created) {
    const key = keyOf(acquired.object);
    const ref = byKey.get(key);
    if (
      !ref ||
      fingerprint(await adapter.sqlObject(ref, signal)) !==
        fingerprint(acquired)
    ) {
      problem("CBRF_V2_OBJECT_INCOMPATIBLE", undefined, true);
      return result;
    }
    acknowledged.add(key);
  }
  // Match the original inventory without losing evidence about our own writes.
  const objectInventory = inventory.filter(
    (ref) => !acknowledged.has(keyOf(ref)),
  );
  const existing = new Map(
    objectInventory.map((object) => [keyOf(object), object]),
  );
  const source = new Map(items.map((item) => [keyOf(item), item]));
  const persistentTables = new Set(
    document.definitions.map(({ table }) => table),
  );
  const evidence = new Set([
    ...context.schemaPrivileges,
    ...context.globalPrivileges,
  ]);
  const snapshots = new Map<string, SqlObjectMetadataResult>();
  const tableSnapshots = new Map<string, string>();
  const readExisting = async (ref: SqlObjectReference) => {
    const key = keyOf(ref);
    if (!snapshots.has(key))
      snapshots.set(key, await adapter.sqlObject!(ref, signal));
    return snapshots.get(key)!;
  };

  if (touched.size) {
    if (!evidence.has("TRIGGER"))
      problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", undefined, true);
    else {
      for (const ref of objectInventory.filter(
        ({ kind }) => kind === "trigger",
      )) {
        const previous = await readExisting(ref);
        if (previous.status === "unavailable") {
          problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", undefined, true);
        } else if (
          previous.context.table &&
          [...touched].some(
            (table) =>
              table === previous.context.table ||
              (!!adapter.server?.lowerCaseTableNames &&
                table.toLowerCase() === previous.context.table!.toLowerCase()),
          ) &&
          (previous.context.event === "INSERT" ||
            previous.context.event === "UPDATE")
        ) {
          if (!policy.allowExistingTriggers)
            problem("CBRF_V2_EXISTING_TRIGGERS");
          else if (!result.warnings.includes("CBRF_V2_EXISTING_TRIGGERS"))
            result.warnings.push("CBRF_V2_EXISTING_TRIGGERS");
        }
      }
    }
  }

  const graph = new Map<string, Set<string>>();
  const { checkSqlObject, extractServerCreate } =
    await import("./sql-object-validator.js");
  for (const item of items) {
    signal?.throwIfAborted();
    const key = keyOf(item),
      requires = new Set<string>();
    graph.set(key, requires);
    const out: PlannedSqlObject = {
      definition: item,
      status: "unresolved",
      dependencies: [],
      definer: policy.definer ?? "preserve",
    };
    result.objects.push(out);
    const get = (key: string) =>
      item.metadata.find((entry) => entry.key === key)?.value;
    const sqlMode = String(get("SQL_MODE") ?? context.sqlMode);
    const check = checkSqlObject(item, {
      serverVersion: mysqlVersion,
      sqlMode,
    });
    if (check.status === "invalid") {
      result.diagnostics.push(check.diagnostic);
      result.status = "invalid";
      continue;
    }
    if (check.status !== "checked") {
      problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
      continue;
    }
    const candidate = extractServerCreate(
      item.kind,
      "CREATE DEFINER=\x60cbrf\x60@\x60localhost\x60 " +
        upper(item.kind) +
        " " +
        q(item.name) +
        " " +
        objectSql(item),
      mysqlVersion,
      sqlMode,
    );
    if (!candidate) {
      problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
      continue;
    }
    out.effectiveDefiner =
      out.definer === "preserve" && get("DEFINER_USER") !== undefined
        ? String(get("DEFINER_USER")) + "@" + String(get("DEFINER_HOST"))
        : context.account;
    out.sqlSecurity =
      item.kind === "view"
        ? get("SQL_SECURITY") === "INVOKER"
          ? "INVOKER"
          : "DEFINER"
        : (candidate.routineSecurity ?? "DEFINER");
    const clientCharset = String(
      get("CHARACTER_SET_CLIENT") ?? context.characterSetClient,
    );
    const connectionCollation = String(
      get("COLLATION_CONNECTION") ?? context.collationConnection,
    );
    if (
      (get("CHARACTER_SET_CLIENT") !== undefined ||
        get("COLLATION_CONNECTION") !== undefined) &&
      (clientCharset !== context.characterSetClient ||
        connectionCollation !== context.collationConnection) &&
      (!adapter.checkSqlCreationContext ||
        !(await adapter.checkSqlCreationContext(
          clientCharset,
          connectionCollation,
          signal,
        )))
    ) {
      problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
      continue;
    }
    const metaCollation = get("DATABASE_COLLATION");
    if (
      metaCollation !== undefined &&
      metaCollation !== context.databaseCollation
    ) {
      out.status = "incompatible";
      problem("CBRF_V2_OBJECT_INCOMPATIBLE", item);
      continue;
    }
    const foreign =
      get("DEFINER_USER") !== undefined &&
      String(get("DEFINER_USER")) + "@" + String(get("DEFINER_HOST")) !==
        context.account;
    if (out.definer === "current-user" && foreign)
      result.warnings.push("CBRF_V2_DEFINER_CHANGED");
    if (
      out.definer === "preserve" &&
      foreign &&
      (!policy.allowForeignDefiner ||
        !context.globalPrivileges.some((privilege) =>
          ["SUPER", "SET_USER_ID", "SET_ANY_DEFINER"].includes(privilege),
        ))
    ) {
      problem("CBRF_V2_DEFINER_UNCONFIRMED", item, true);
      continue;
    }

    const existingRef = existing.get(key);
    if (
      !existingRef &&
      objectInventory.some(
        (ref) =>
          ref.kind === item.kind &&
          ref.name.toLowerCase() === item.name.toLowerCase(),
      )
    ) {
      problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
      continue;
    }
    if (!existingRef && item.kind === "view" && !acknowledged.has(key)) {
      const collision = await adapter.table(item.name, signal);
      if (collision) {
        problem("CBRF_V2_OBJECT_INCOMPATIBLE", item);
        out.status = "incompatible";
        continue;
      }
    }
    if (existingRef) {
      const current = await readExisting(existingRef);
      if (current.status !== "available") {
        problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
      } else {
        const definer =
          out.definer === "preserve" && get("DEFINER_USER") !== undefined
            ? String(get("DEFINER_USER")) + "@" + String(get("DEFINER_HOST"))
            : context.account;
        const equalContext =
          current.definition.definerUser +
            "@" +
            current.definition.definerHost ===
            definer &&
          (item.kind !== "view" ||
            (current.definition.algorithm ===
              (get("ALGORITHM") ?? "UNDEFINED") &&
              current.definition.security ===
                (get("SQL_SECURITY") ?? "DEFINER"))) &&
          (item.kind === "view" ||
            normalizeMode(current.context.sqlMode ?? "") ===
              normalizeMode(sqlMode)) &&
          current.context.characterSetClient ===
            (get("CHARACTER_SET_CLIENT") ?? context.characterSetClient) &&
          current.context.collationConnection ===
            (get("COLLATION_CONNECTION") ?? context.collationConnection) &&
          (get("ACTION_ORDER") === undefined ||
            current.context.actionOrder === get("ACTION_ORDER"));
        if (!equalContext) {
          out.status = "incompatible";
          problem("CBRF_V2_OBJECT_INCOMPATIBLE", item);
        } else if (
          current.definition.tokenSignature !== candidate.tokenSignature
        ) {
          problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
        } else out.status = "equivalent";
      }
    } else {
      const create =
        item.kind === "view"
          ? "CREATE VIEW"
          : item.kind === "trigger"
            ? "TRIGGER"
            : "CREATE ROUTINE";
      const proofOfVisibility =
        item.kind === "view"
          ? evidence.has("SHOW VIEW")
          : item.kind === "trigger"
            ? evidence.has("TRIGGER")
            : context.globalPrivileges.some(
                (p) => p === "SHOW_ROUTINE" || p === "SELECT",
              );
      if (!evidence.has(create) || !proofOfVisibility)
        problem("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE", item, true);
      else out.status = "missing";
    }
    if (candidate.dynamicDependencies) {
      if (!policy.allowDynamicDependencies)
        problem("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED", item, true);
      else result.warnings.push("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED");
    }
    for (const dependency of candidate.dependencies) {
      const { kind, name, schema } = dependency;
      if (schema && schema !== document.database) {
        problem("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED", item, true);
        continue;
      }
      const dependencyKey = (kind === "relation" ? "view" : kind) + ":" + name;
      if (source.has(dependencyKey)) {
        requires.add(dependencyKey);
        continue;
      }
      if (persistentTables.has(name) && kind === "relation") {
        out.dependencies.push("table:" + name);
        continue;
      }
      const ref = existing.get(dependencyKey);
      if (ref) {
        const check = await readExisting(ref);
        if (check.status !== "available")
          problem("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED", item, true);
        out.dependencies.push(dependencyKey);
      } else if (kind === "relation") {
        const found = await adapter.table(name, signal);
        if (found) {
          tableSnapshots.set(name, exportSchemaFingerprint(found));
          out.dependencies.push("table:" + name);
        } else problem("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED", item, true);
      } else if (!policy.allowDynamicDependencies) {
        problem("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED", item, true);
      } else result.warnings.push("CBRF_V2_OBJECT_DEPENDENCY_UNRESOLVED");
    }
    out.dependencies = [...new Set([...out.dependencies, ...requires])].sort();
  }

  const actions = result.objects.filter(({ status }) => status === "missing");
  const order = new Set(actions.map(({ definition }) => keyOf(definition)));
  while (order.size) {
    const keys = [...order].sort();
    const ready = keys.filter((key) =>
      [...(graph.get(key) ?? [])].every((required) => !order.has(required)),
    );
    if (!ready.length) {
      if (
        keys.every(
          (key) => key.startsWith("procedure:") || key.startsWith("function:"),
        )
      ) {
        ready.push(keys[0]!);
        result.warnings.push("CBRF_V2_DEFERRED_ROUTINE_ORDER");
      } else {
        problem("CBRF_V2_OBJECT_DEPENDENCY_CYCLE");
        break;
      }
    }
    for (const key of ready) {
      const { kind, name } = source.get(key)!;
      const ref = { kind, name };
      if (kind === "trigger") result.afterRows.push(ref);
      else if (
        [...(graph.get(key) ?? [])].some((item) => item.startsWith("trigger:"))
      )
        problem("CBRF_V2_OBJECT_DEPENDENCY_CYCLE", source.get(key));
      else result.beforeRows.push(ref);
      order.delete(key);
    }
  }
  result.afterRows.sort((a, b) => {
    const order = (ref: SqlObjectReference) =>
      Number(
        source
          .get(keyOf(ref))
          ?.metadata.find(({ key }) => key === "ACTION_ORDER")?.value ?? 0,
      );
    const delta = order(a) - order(b);
    return delta || (keyOf(a) < keyOf(b) ? -1 : keyOf(a) > keyOf(b) ? 1 : 0);
  });
  result.warnings = [...new Set(result.warnings)];
  result.fingerprint = fingerprint({
    context,
    objectInventory,
    snapshots: [...snapshots],
    tables: [...tableSnapshots],
    touched: [...touched],
  });
  return result;
}
