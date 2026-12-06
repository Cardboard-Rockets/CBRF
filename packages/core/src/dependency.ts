import { DependencyDisk, checkDependencyAbort } from "./disk-graph.js";
import {
  CbrfError,
  type Diagnostic,
  type RecordEntry,
  type Span,
} from "./model.js";
import type { Definition, ParsedDocument } from "./parser.js";
import type { DdlNode } from "./ddl.js";
import type { TableMetadata } from "./mysql-schema.js";
import { compareTable } from "./comparator.js";
import { metadataDefinition } from "./dependency-mysql.js";

type Column = Extract<DdlNode, { kind: "column" }>;
type Foreign = Extract<DdlNode, { kind: "foreign" }>;
export interface DependencyResolver {
  readonly server?: { lowerCaseTableNames: number; sqlMode?: string };
  table(name: string, signal?: AbortSignal): Promise<TableMetadata | undefined>;
  dependencyKey(
    table: string,
    columns: string[],
    values: (string | null)[],
    signal?: AbortSignal,
    definition?: Definition,
  ): Promise<string | null>;
  parentExists(
    table: string,
    columns: string[],
    values: (string | null)[],
    signal?: AbortSignal,
  ): Promise<boolean>;
}
export interface DependencyOptions {
  signal?: AbortSignal;
  tempRoot?: string;
}
export interface DependencyResult {
  status: "ready" | "invalid" | "unresolved";
  diagnostics: Diagnostic[];
  chainTruncated: boolean;
  chain: { table: string; span: Span; ordinal?: number }[];
  createOrder: string[];
  records(signal?: AbortSignal): AsyncGenerator<RecordEntry>;
  dispose(): Promise<void>;
}
interface Table {
  definition: Definition;
  exists: boolean;
  columns: Column[];
  foreign: Foreign[];
}
const folded = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
function effective(
  record: RecordEntry,
  table: Table,
  sqlMode = "",
): Map<string, string | null | undefined> {
  const selected =
    record.selection.columns === "*"
      ? table.columns
          .filter((c) => !c.attributes.some((a) => a.kind === "generated"))
          .map((c) => c.name)
      : record.selection.columns;
  const values = new Map<string, string | null | undefined>();
  for (const column of table.columns) {
    const index = selected.findIndex((c) => folded(c) === folded(column.name));
    const input = index < 0 ? undefined : record.values[index];
    let value: string | null | undefined;
    if (column.attributes.some((a) => a.kind === "generated"))
      value = undefined;
    else if (input?.kind === "string") value = input.value;
    else if (input?.kind === "null") value = null;
    else {
      const attr = column.attributes.find((a) => a.kind === "default");
      if (attr?.kind === "default") {
        const def = attr.value;
        value =
          def.kind === "null"
            ? null
            : def.kind === "number" || def.kind === "string"
              ? def.value
              : undefined;
        if (
          typeof value === "string" &&
          [
            "BINARY",
            "VARBINARY",
            "TINYBLOB",
            "BLOB",
            "MEDIUMBLOB",
            "LONGBLOB",
          ].includes(column.type.name) &&
          !("encoding" in def && def.encoding === "base64")
        )
          value = Buffer.from(value, "utf8").toString("base64");
        if (
          typeof value === "string" &&
          column.type.name === "BIT" &&
          /^\d+$/.test(value)
        )
          value = BigInt(value)
            .toString(2)
            .padStart(Number(column.type.parameters[0] ?? 1), "0");
      } else
        value = column.attributes.some((a) => a.kind === "auto-increment")
          ? undefined
          : column.attributes.some(
                (a) => a.kind === "nullability" && !a.nullable,
              ) ||
              column.attributes.some((a) => a.kind === "primary") ||
              table.definition.elements.some(
                (n) =>
                  n.kind === "primary" &&
                  n.columns.some((c) => folded(c.name) === folded(column.name)),
              )
            ? undefined
            : null;
    }
    if (
      column.attributes.some((a) => a.kind === "auto-increment") &&
      (value === null ||
        (value === "0" &&
          !sqlMode.split(",").includes("NO_AUTO_VALUE_ON_ZERO")))
    )
      value = undefined;
    values.set(folded(column.name), value);
  }
  return values;
}
/** Read-only dependency analysis. Result owns a private disk order; caller must dispose it. */
export async function analyzeDependencies(
  document: ParsedDocument,
  resolver: DependencyResolver,
  options: DependencyOptions = {},
): Promise<DependencyResult> {
  const { signal } = options;
  const tkey = (name: string): string =>
    resolver.server?.lowerCaseTableNames ? folded(name) : name;
  checkDependencyAbort(signal);
  const disk = await DependencyDisk.create(options.tempRoot);
  const tables = new Map<string, Table>();
  const definitions = new Map(
    document.definitions.map((d) => [tkey(d.table), d]),
  );
  const diagnostics: Diagnostic[] = [];
  const chain: DependencyResult["chain"] = [];
  const createOrder: string[] = [];
  let status: DependencyResult["status"] = "ready";
  const fail = (code: string, span: Span, unresolved = false) => {
    if (!diagnostics.length) {
      diagnostics.push(new CbrfError(code, span, "semantic").diagnostic);
      status = unresolved ? "unresolved" : "invalid";
    }
  };
  async function load(name: string): Promise<Table | undefined> {
    const key = tkey(name);
    if (tables.has(key)) return tables.get(key);
    const metadata = await resolver.table(name, signal);
    const definition =
      definitions.get(key) ??
      (metadata ? metadataDefinition(metadata) : undefined);
    if (!definition) return undefined;
    if (metadata && definitions.has(key)) {
      const comparison = compareTable(definition, metadata);
      if (!comparison.equivalent)
        fail("TABLE_STRUCTURE_MISMATCH", definition.span);
    }
    const table = {
      definition,
      exists: !!metadata,
      columns: definition.elements.filter(
        (n): n is Column => n.kind === "column",
      ),
      foreign: definition.elements.filter(
        (n): n is Foreign => n.kind === "foreign",
      ),
    };
    tables.set(key, table);
    return table;
  }
  try {
    const identities = new Set<string>();
    for (const d of document.definitions) {
      const key = tkey(d.table);
      if (identities.has(key))
        fail("DUPLICATE_TABLE_DEFINITION", d.nameSpan ?? d.span);
      identities.add(key);
    }
    for (const d of document.definitions) await load(d.table);
    for (const s of document.selections)
      if (!(await load(s.table))) fail("TABLE_NOT_FOUND", s.span);
    // Metadata graphs are bounded by schema, never by record count.
    for (const table of tables.values())
      for (const fk of table.foreign)
        if (!(await load(fk.referencedTable))) fail("TABLE_NOT_FOUND", fk.span);
    const pending = new Set(
      [...tables].filter(([, t]) => !t.exists).map(([k]) => k),
    );
    while (pending.size) {
      checkDependencyAbort(signal);
      let progress = false;
      for (const key of pending) {
        const table = tables.get(key)!;
        if (
          table.foreign.some(
            (f) =>
              tkey(f.referencedTable) !== key &&
              pending.has(tkey(f.referencedTable)),
          )
        )
          continue;
        pending.delete(key);
        createOrder.push(table.definition.table);
        progress = true;
      }
      if (!progress) {
        const walked = new Map<string, number>();
        let key = pending.values().next().value!;
        while (!walked.has(key)) {
          walked.set(key, walked.size);
          const table = tables.get(key)!;
          chain.push({
            table: table.definition.table,
            span: table.definition.span,
          });
          key = tkey(
            table.foreign.find(
              (f) =>
                tkey(f.referencedTable) !== key &&
                pending.has(tkey(f.referencedTable)),
            )!.referencedTable,
          );
        }
        chain.splice(0, walked.get(key)!);
        chain.push(chain[0]!);
        fail("CIRCULAR_DEPENDENCY", chain[0]!.span);
        break;
      }
    }
    // Only referenced key projections are indexed. Tokens come from MySQL semantics.
    const projections = new Map<string, Map<string, string[]>>();
    for (const table of tables.values())
      for (const fk of table.foreign) {
        const key = tkey(fk.referencedTable);
        let p = projections.get(key);
        if (!p) projections.set(key, (p = new Map()));
        const columns = fk.referencedColumns.map((c) => c.name);
        p.set(JSON.stringify(columns.map(folded)), columns);
      }
    for await (const record of document.spool.records(signal)) {
      const table = tables.get(tkey(record.selection.table));
      if (!table) continue;
      disk.append(record);
      const values = effective(record, table, resolver.server?.sqlMode);
      for (const [projection, columns] of projections.get(
        tkey(table.definition.table),
      ) ?? []) {
        const parts = columns.map((c) => values.get(folded(c)));
        if (parts.some((v) => v === undefined)) {
          disk.db
            .prepare("INSERT INTO unknown_keys VALUES(?,?,?)")
            .run(tkey(table.definition.table), projection, record.ordinal);
          continue;
        }
        if (parts.some((v) => v === null)) continue;
        const token = await resolver.dependencyKey(
          table.definition.table,
          columns,
          parts as string[],
          signal,
          table.definition,
        );
        if (token === null) {
          disk.db
            .prepare("INSERT INTO unknown_keys VALUES(?,?,?)")
            .run(tkey(table.definition.table), projection, record.ordinal);
          continue;
        }
        disk.db
          .prepare("INSERT INTO keys VALUES(?,?,?,?)")
          .run(tkey(table.definition.table), projection, token, record.ordinal);
      }
    }
    for await (const record of document.spool.records(signal)) {
      checkDependencyAbort(signal);
      const table = tables.get(tkey(record.selection.table));
      if (!table) continue;
      const values = effective(record, table, resolver.server?.sqlMode);
      for (const fk of table.foreign) {
        const parts = fk.columns.map((c) => values.get(folded(c.name)));
        if (parts.some((v) => v === null)) continue;
        if (parts.some((v) => v === undefined)) {
          fail("DEPENDENCY_VALUE_UNKNOWN", record.span, true);
          continue;
        }
        const parent = tables.get(tkey(fk.referencedTable));
        if (!parent) continue;
        const columns = fk.referencedColumns.map((c) => c.name);
        const projection = JSON.stringify(columns.map(folded));
        if (
          parent.exists &&
          (await resolver.parentExists(
            parent.definition.table,
            columns,
            parts as string[],
            signal,
          ))
        )
          continue;
        const token = await resolver.dependencyKey(
          parent.definition.table,
          columns,
          parts as string[],
          signal,
          parent.definition,
        );
        if (token === null) {
          fail("DEPENDENCY_VALUE_UNKNOWN", record.span, true);
          continue;
        }
        const match = disk.db
          .prepare(
            "SELECT row_id FROM keys WHERE table_name=? AND columns_key=? AND token=? ORDER BY row_id LIMIT 1",
          )
          .get(tkey(parent.definition.table), projection, token);
        if (match) {
          const candidate = disk.db
            .prepare("SELECT body FROM records WHERE id=?")
            .get(Number(match.row_id))!;
          const parentRecord = JSON.parse(
            String(candidate.body),
          ) as RecordEntry;
          if (parentRecord.selection.mode !== "strict")
            fail("DEPENDENCY_VALUE_UNKNOWN", record.span, true);
          else disk.edge(Number(match.row_id), record.ordinal);
        } else if (
          disk.db
            .prepare(
              "SELECT 1 FROM unknown_keys WHERE table_name=? AND columns_key=? LIMIT 1",
            )
            .get(tkey(parent.definition.table), projection)
        )
          fail("DEPENDENCY_VALUE_UNKNOWN", record.span, true);
        else fail("MISSING_PARENT_RECORD", record.span);
      }
    }
    if (status === "ready") {
      const cycle = await disk.sort(signal);
      if (cycle) {
        for (const id of cycle) {
          const row = disk.db
            .prepare("SELECT body FROM records WHERE id=?")
            .get(id)!;
          const record = JSON.parse(String(row.body)) as RecordEntry;
          chain.push({
            table: record.selection.table,
            ordinal: id,
            span: record.span,
          });
        }
        fail("CIRCULAR_DEPENDENCY", chain[0]!.span);
      }
    }
    return {
      status,
      diagnostics,
      chain,
      chainTruncated: chain.length === 64,
      createOrder,
      records: (s) => disk.records(s),
      dispose: () => disk.dispose(),
    };
  } catch (error) {
    await disk.dispose();
    throw error;
  }
}
