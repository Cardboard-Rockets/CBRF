import {
  compareSqlObjectMetadata,
  type SqlObjectMetadataResult,
  type SqlObjectReference,
} from "./mysql-object-metadata.js";
import { CbrfError, pointSpan } from "./model.js";

export type AvailableSqlObject = Extract<
  SqlObjectMetadataResult,
  { status: "available" }
>;
export interface SqlExportSource {
  readonly database: string;
  listSqlObjects?(signal?: AbortSignal): Promise<readonly SqlObjectReference[]>;
  sqlObject?(
    object: SqlObjectReference,
    signal?: AbortSignal,
  ): Promise<SqlObjectMetadataResult>;
  listTables(signal?: AbortSignal): Promise<readonly string[]>;
}
const fail = (code: string) =>
  new CbrfError(
    code,
    pointSpan({ line: 1, column: 1, byteOffset: 0 }),
    "semantic",
  );
const keyOf = ({ kind, name }: SqlObjectReference) => kind + ":" + name;
const privateCompare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export async function planSqlObjectExport(
  source: SqlExportSource,
  requested: readonly SqlObjectReference[] | undefined,
  tableRequests: readonly string[],
  policy: "include" | "exclude" | undefined,
  signal?: AbortSignal,
): Promise<{
  objects: AvailableSqlObject[];
  missing: string[];
  moreTables: string[];
  checkFreshness(): Promise<void>;
}> {
  if (!source.listSqlObjects || !source.sqlObject)
    throw fail("EXPORT_OPTIONS_INVALID");
  const inventory = [...(await source.listSqlObjects(signal))];
  const tables = new Set(await source.listTables(signal));
  const tableSelection = new Set(tableRequests);
  const known = new Map(inventory.map((ref) => [keyOf(ref), ref]));
  const selected = new Set((requested ?? inventory).map(keyOf));
  const queue = [...selected];
  const objects = new Map<string, AvailableSqlObject>();
  const edges = new Map<string, Set<string>>();
  const missing = new Set<string>();
  const moreTables = new Set<string>();

  while (queue.length) {
    signal?.throwIfAborted();
    const key = queue.shift()!;
    if (objects.has(key)) continue;
    const ref = known.get(key);
    if (!ref) throw fail("MYSQL_OBJECT_DEFINITION_UNAVAILABLE");
    const result = await source.sqlObject(ref, signal);
    if (result.status !== "available")
      throw fail("MYSQL_OBJECT_DEFINITION_UNAVAILABLE");
    objects.set(key, result);
    const needs = new Set<string>();
    edges.set(key, needs);
    if (result.definition.dynamicDependencies) {
      missing.add("unresolved:" + key);
      if (policy === "include")
        throw fail("EXPORT_UNRESOLVED_OBJECT_DEPENDENCY");
    }
    const dependencies = [...result.definition.dependencies];
    if (result.context.table)
      dependencies.push({ kind: "relation", name: result.context.table });
    for (const dependency of dependencies) {
      const { name, kind, schema } = dependency;
      if (schema !== undefined && schema !== source.database) {
        missing.add("external:" + schema + "." + name);
        if (policy === "include")
          throw fail("EXPORT_UNRESOLVED_OBJECT_DEPENDENCY");
        continue;
      }
      if (kind === "relation" && tables.has(name)) {
        if (!tableSelection.has(name)) {
          missing.add(name);
          moreTables.add(name);
        }
        continue;
      }
      const dependencyKey = (kind === "relation" ? "view" : kind) + ":" + name;
      if (known.has(dependencyKey)) {
        needs.add(dependencyKey);
        if (!selected.has(dependencyKey)) {
          missing.add(dependencyKey);
          if (policy === "include") queue.push(dependencyKey);
        }
      } else {
        // A generic unqualified function might be built in. Until resolved,
        // never claim this inventory includes all of its implementation.
        missing.add("unresolved:" + dependencyKey);
        if (policy === "include")
          throw fail("EXPORT_UNRESOLVED_OBJECT_DEPENDENCY");
      }
    }
  }

  const order: AvailableSqlObject[] = [];
  const left = new Set(objects.keys());
  while (left.size) {
    const keys = [...left].sort((a, b) => {
      const x = objects.get(a)!,
        y = objects.get(b)!;
      if (x.object.kind === "trigger" && y.object.kind === "trigger") {
        const grouping = privateCompare(
          JSON.stringify([x.context.table, x.context.event, x.context.timing]),
          JSON.stringify([y.context.table, y.context.event, y.context.timing]),
        );
        if (grouping) return grouping;
        const order =
          (x.context.actionOrder ?? 0) - (y.context.actionOrder ?? 0);
        if (order) return order;
      }
      return privateCompare(a, b);
    });
    const ready = keys.filter((key) =>
      [...(edges.get(key) ?? [])].every((dependency) => !left.has(dependency)),
    );
    // Mutually dependent routine definitions are representable; the importer
    // determines whether they can be scheduled on its chosen server.
    for (const key of ready.length ? ready : [keys[0]!]) {
      order.push(objects.get(key)!);
      left.delete(key);
    }
  }
  return {
    objects: order,
    missing: [...missing].sort(privateCompare),
    moreTables: [...moreTables].sort(privateCompare),
    async checkFreshness() {
      if (requested === undefined) {
        const second = await source.listSqlObjects!(signal);
        if (
          JSON.stringify(second.map(keyOf).sort()) !==
          JSON.stringify(inventory.map(keyOf).sort())
        )
          throw fail("EXPORT_OBJECTS_CHANGED");
      }
      for (const previous of order) {
        signal?.throwIfAborted();
        const latest = await source.sqlObject!(previous.object, signal);
        if (
          compareSqlObjectMetadata(previous, latest) !== "equivalent" ||
          latest.status !== "available" ||
          latest.definition.tail !== previous.definition.tail
        )
          throw fail("EXPORT_OBJECTS_CHANGED");
      }
    },
  };
}
