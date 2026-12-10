import { randomUUID } from "node:crypto";
import { link, open, rename, rm } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  exportDefinition,
  exportHeader,
  exportRecord,
  exportSelection,
  type ExportValue,
} from "./export-format.js";
import { CbrfError, exportSchemaChanged, pointSpan } from "./model.js";
import type { Definition } from "./parser.js";
import type { FormatVersion } from "./sql-object.js";
import type { SqlObjectReference } from "./mysql-object-metadata.js";
import {
  planSqlObjectExport,
  type SqlExportSource,
} from "./export-sql-plan.js";
import { exportSqlObject } from "./export-sql-object.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const fail = (code: string) => new CbrfError(code, origin, "semantic");
const aborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw fail("CANCELLED");
};
const orderedUnique = (names: readonly string[]) => [...new Set(names)].sort();

export type ExportMode = "structure" | "data" | "both";
export type ExportDependencyPolicy = "include" | "exclude";
export type ExportPhase = "checking" | "exporting" | "publishing";
export interface ExportOptions {
  mode: ExportMode;
  version?: FormatVersion;
  objects?: readonly SqlObjectReference[];
  tables?: readonly string[];
  dependencyPolicy?: ExportDependencyPolicy;
  overwrite?: boolean;
  signal?: AbortSignal;
  beforePublish?: () => Promise<void>;
  onProgress?: (phase: ExportPhase, rows: number) => void;
}

export interface ExportTable {
  name: string;
  dependencies: readonly string[];
  columns: readonly string[];
  fingerprint: string;
  definition?: Definition;
}

/** Dedicated read-only source. Export owns it even if destination preflight fails. */
export interface ExportSource extends SqlExportSource {
  readonly database: string;
  listTables(signal?: AbortSignal): Promise<readonly string[]>;
  inspect(
    name: string,
    structure: boolean,
    signal?: AbortSignal,
  ): Promise<ExportTable>;
  begin(tables: readonly ExportTable[], signal?: AbortSignal): Promise<void>;
  rows(
    table: ExportTable,
    signal?: AbortSignal,
  ): AsyncIterable<readonly ExportValue[]>;
  finish(signal?: AbortSignal): Promise<void>;
  close(): Promise<void>;
}

export type ExportResult =
  | { status: "needs-decision"; missingDependencies: string[] }
  | {
      status: "exported";
      scope: "selected" | "visible-database";
      tables: string[];
      omittedDependencies: string[];
      rows: number;
      tableRows: { name: string; rows: number }[];
      version?: FormatVersion;
      objects?: SqlObjectReference[];
    };

export async function exportFile(
  destination: string,
  source: ExportSource,
  options: ExportOptions,
): Promise<ExportResult> {
  const { signal, mode, version = "1.0" } = options;
  let temporary: string | undefined;
  let handle: FileHandle | undefined;
  let rows = 0;
  const tableRows: { name: string; rows: number }[] = [];
  const notify = (phase: ExportPhase) => {
    try {
      options.onProgress?.(phase, rows);
    } catch {
      /* Observers cannot change export control. */
    }
  };
  try {
    notify("checking");
    aborted(signal);
    if (mode !== "structure" && mode !== "data" && mode !== "both")
      throw fail("EXPORT_OPTIONS_INVALID");
    if (
      options.dependencyPolicy !== undefined &&
      options.dependencyPolicy !== "include" &&
      options.dependencyPolicy !== "exclude"
    )
      throw fail("EXPORT_OPTIONS_INVALID");

    if (version !== "1.0" && version !== "2.0")
      throw fail("EXPORT_OPTIONS_INVALID");
    if (options.objects?.length && (version !== "2.0" || mode === "data"))
      throw fail("EXPORT_OBJECTS_REQUIRE_V2_STRUCTURE");
    const inventory =
      options.tables || (version === "2.0" && options.objects)
        ? undefined
        : await source.listTables(signal);
    const requested = orderedUnique(options.tables ?? inventory ?? []);
    const plan =
      version === "2.0" &&
      mode !== "data" &&
      (options.objects?.length ||
        (options.objects === undefined && options.tables === undefined))
        ? await planSqlObjectExport(
            source,
            options.objects,
            requested,
            options.dependencyPolicy,
            signal,
          )
        : undefined;
    if (!requested.length && !plan?.objects.length)
      throw fail("EXPORT_TABLES_REQUIRED");
    const graph = new Map<string, ExportTable>();
    const pending = new Set([
      ...requested,
      ...(options.dependencyPolicy === "include"
        ? (plan?.moreTables ?? [])
        : []),
    ]);
    while (pending.size) {
      aborted(signal);
      const name = pending.values().next().value!;
      pending.delete(name);
      const table = await source.inspect(name, false, signal);
      if (graph.has(table.name)) continue;
      graph.set(table.name, table);
      for (const needed of table.dependencies)
        if (!graph.has(needed)) pending.add(needed);
    }
    const selected = new Set(requested);
    const missing = orderedUnique([
      ...[...graph.keys()].filter((name) => !selected.has(name)),
      ...(plan?.missing ?? []),
    ]);
    // Case-insensitive sources still require exact canonical names from listTables.
    if (requested.some((name) => !graph.has(name)))
      throw fail("TABLE_NOT_FOUND");
    if (missing.length && !options.dependencyPolicy)
      return { status: "needs-decision", missingDependencies: missing };
    const exportNames =
      options.dependencyPolicy === "include"
        ? orderedUnique([...graph.keys()])
        : requested;
    const tables: ExportTable[] = [];
    for (const name of exportNames) {
      aborted(signal);
      const initial = graph.get(name)!;
      const table =
        mode === "data" ? initial : await source.inspect(name, true, signal);
      if (table.fingerprint !== initial.fingerprint)
        throw exportSchemaChanged("reading-definition", name);
      if (mode !== "data" && !table.definition)
        throw fail("UNSUPPORTED_STRUCTURE_ELEMENT");
      if (mode !== "structure" && !table.columns.length) {
        const error = fail("UNSUPPORTED_STRUCTURE_ELEMENT");
        error.diagnostic.exportRestriction = {
          table: name,
          reason: "no-writable-columns",
        };
        throw error;
      }
      tables.push(table);
    }
    await source.begin(tables, signal);
    if (
      inventory &&
      JSON.stringify(orderedUnique(await source.listTables(signal))) !==
        JSON.stringify(requested)
    )
      throw exportSchemaChanged("checking-inventory");

    const target = resolve(destination);
    const privatePath = join(
      dirname(target),
      `.cbrf-export-${randomUUID()}.tmp`,
    );
    handle = await open(privatePath, "wx", 0o600);
    temporary = privatePath;
    const write = async (chunk: string) => {
      aborted(signal);
      await handle!.writeFile(chunk, "utf8");
    };
    await write(exportHeader(source.database, version));
    if (mode !== "data") {
      for (const table of tables)
        await write(exportDefinition(table.definition!));
      for (const object of plan?.objects ?? [])
        await write(exportSqlObject(object));
    }
    notify("exporting");
    for (const table of tables) {
      let count = 0;
      if (mode !== "structure") {
        await write(exportSelection(table.name, table.columns));
        for await (const row of source.rows(table, signal)) {
          await write(exportRecord(row, table.columns.length));
          rows++;
          count++;
          if (rows % 256 === 0) notify("exporting");
        }
      }
      tableRows.push({ name: table.name, rows: count });
    }
    await plan?.checkFreshness();
    await source.finish(signal);
    await handle.sync();
    await handle.close();
    handle = undefined;
    aborted(signal);
    await options.beforePublish?.();
    aborted(signal);
    notify("publishing");
    // Atomic visibility. link is the no-clobber primitive, not a TOCTOU precheck.
    if (options.overwrite) await rename(temporary, target);
    else await link(temporary, target);
    return {
      status: "exported",
      scope:
        options.tables || options.objects ? "selected" : "visible-database",
      tables: exportNames,
      omittedDependencies:
        options.dependencyPolicy === "exclude" ? missing : [],
      rows,
      tableRows,
      ...(version === "2.0"
        ? {
            version,
            objects: (plan?.objects ?? []).map(({ object }) => object),
          }
        : {}),
    };
  } catch (error) {
    if (signal?.aborted) throw fail("CANCELLED");
    if (error instanceof CbrfError) throw error;
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EEXIST"
    )
      throw fail("EXPORT_DESTINATION_EXISTS");
    throw fail("EXPORT_FAILED");
  } finally {
    await handle?.close().catch(() => {});
    if (temporary) await rm(temporary, { force: true }).catch(() => {});
    await source.close().catch(() => {});
  }
}
