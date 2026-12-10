import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  parseDocument,
  type ParsedDocument,
  type Definition,
} from "./parser.js";
import { RecordSpool } from "./spool.js";
import { validateParsedDocument } from "./validator.js";
import { compareTable } from "./comparator.js";
import { metadataDefinition } from "./dependency-mysql.js";
import {
  analyzeDependencies,
  type DependencyResolver,
  type DependencyResult,
} from "./dependency.js";
import {
  CbrfError,
  pointSpan,
  type Diagnostic,
  type RecordEntry,
  type Selection,
} from "./model.js";
import type { TableMetadata } from "./mysql-schema.js";
import { validatePlannedRecord, plannedValueChecks } from "./planner-values.js";
import type {
  SqlObjectReference,
  SqlObjectMetadataResult,
} from "./mysql-object-metadata.js";
import {
  planSqlObjects,
  type SqlPlanData,
  type PlannedSqlObject,
  type SqlPlanningContext,
  type SqlPlanningPolicy,
} from "./planner-sql-objects.js";

export interface PlannerAdapter extends DependencyResolver {
  readonly database: string;
  checkDatabase(signal?: AbortSignal): Promise<boolean>;
  sqlPlanningContext?(signal?: AbortSignal): Promise<SqlPlanningContext>;
  checkSqlCreationContext?(
    charset: string,
    collation: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  listSqlObjects?(signal?: AbortSignal): Promise<readonly SqlObjectReference[]>;
  sqlObject?(
    object: SqlObjectReference,
    signal?: AbortSignal,
  ): Promise<SqlObjectMetadataResult>;
  validatePlannedValue(
    table: string,
    name: string,
    value: string,
    definition: Definition,
    signal?: AbortSignal,
  ): Promise<boolean>;
}
export interface PlannerOptions {
  signal?: AbortSignal;
  tempRoot?: string;
  expectedSourceSha256?: string;
  sqlObjectPolicy?: SqlPlanningPolicy;
}
export interface PlannedRecord extends RecordEntry {
  sourceSelection: Selection;
}
export interface PlannedTable {
  name: string;
  status: "missing" | "equivalent" | "incompatible";
  definition: Definition;
}
export interface PlanFreshness {
  status: "current" | "source-changed" | "schema-changed" | "unverifiable";
}
export interface ImportPlan {
  readonly version?: "2.0";
  readonly objects?: readonly PlannedSqlObject[];
  readonly sqlPhases?: {
    readonly beforeRows: readonly SqlObjectReference[];
    readonly afterRows: readonly SqlObjectReference[];
  };
  readonly id: string;
  readonly status: "ready" | "invalid" | "unresolved";
  readonly diagnostics: readonly Diagnostic[];
  readonly warnings: readonly string[];
  readonly tables: readonly PlannedTable[];
  readonly createOrder: readonly string[];
  records(signal?: AbortSignal): AsyncGenerator<PlannedRecord>;
  checkFreshness(
    adapter?: PlannerAdapter,
    signal?: AbortSignal,
  ): Promise<PlanFreshness>;
  dispose(): Promise<void>;
}
const executionPlans = new WeakMap<
  ImportPlan,
  (
    adapter: PlannerAdapter,
    created: readonly string[],
    signal?: AbortSignal,
  ) => Promise<PlanFreshness>
>();
const sqlSourceChecks = new WeakMap<
  ImportPlan,
  (signal?: AbortSignal) => Promise<boolean>
>();
export async function checkSqlPlanSource(
  plan: ImportPlan,
  signal?: AbortSignal,
): Promise<boolean> {
  const prove = sqlSourceChecks.get(plan);
  return prove ? prove(signal) : false;
}
/** Executor boundary: objects imitating a ready plan are never accepted. */
export function isPreparedImportPlan(plan: ImportPlan): boolean {
  return executionPlans.has(plan);
}
export async function checkExecutionFreshness(
  plan: ImportPlan,
  adapter: PlannerAdapter,
  created: readonly string[],
  signal?: AbortSignal,
): Promise<PlanFreshness> {
  const verify = executionPlans.get(plan);
  return verify ? verify(adapter, created, signal) : { status: "unverifiable" };
}
const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const fold = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());
function abort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CbrfError("CANCELLED", origin, "semantic");
}
function frozen<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) frozen(child);
    Object.freeze(value);
  }
  return value;
}
async function fileHash(path: string, signal?: AbortSignal): Promise<string> {
  abort(signal);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, signal ? { signal } : {})) {
    abort(signal);
    hash.update(chunk);
  }
  return hash.digest("hex");
}
async function recordsHash(
  records: AsyncIterable<RecordEntry>,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  for await (const record of records) {
    abort(signal);
    hash.update(JSON.stringify(record) + "\n");
  }
  return hash.digest("hex");
}
/** Excludes changing row estimates and AUTO_INCREMENT counters; includes structural defaults/settings. */
function schemaHash(metadata: TableMetadata | undefined): string {
  if (!metadata) return "missing";
  const tableKeys = [
    "TABLE_TYPE",
    "ENGINE",
    "TABLE_COLLATION",
    "CHARACTER_SET_NAME",
    "DATABASE_CHARACTER_SET",
    "DATABASE_COLLATION",
    "CHARACTER_SET_DEFAULT_COLLATION",
    "TABLE_COMMENT",
    "CREATE_OPTIONS",
  ];
  const table = Object.fromEntries(
    tableKeys.map((key) => [key, metadata.table[key] ?? null]),
  );
  const partitions = metadata.partitions.map((row) =>
    Object.fromEntries(
      Object.entries(row).filter(
        ([key]) =>
          ![
            "TABLE_ROWS",
            "AVG_ROW_LENGTH",
            "DATA_LENGTH",
            "MAX_DATA_LENGTH",
            "INDEX_LENGTH",
            "DATA_FREE",
            "CREATE_TIME",
            "UPDATE_TIME",
            "CHECK_TIME",
            "CHECKSUM",
          ].includes(key),
      ),
    ),
  );
  const indexes = metadata.indexes.map((row) =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) => key !== "CARDINALITY"),
    ),
  );
  return createHash("sha256")
    .update(
      JSON.stringify({
        database: metadata.database,
        name: metadata.name,
        table,
        columns: metadata.columns,
        indexes,
        foreignKeys: metadata.foreignKeys,
        checks: metadata.checks,
        partitions,
      }),
    )
    .digest("hex");
}
/** Owns all disk state. No executable SQL or connection secrets are retained in the plan model. */
export async function planImportFile(
  path: string,
  adapter: PlannerAdapter,
  options: PlannerOptions = {},
): Promise<ImportPlan> {
  const { signal } = options;
  abort(signal);
  let document: ParsedDocument | undefined;
  let sqlObjects: SqlPlanData | undefined;
  let resolved: RecordSpool | undefined;
  let dependency: DependencyResult | undefined;
  let disposed = false;
  const id = randomUUID();
  const tables: PlannedTable[] = [];
  const diagnostics: Diagnostic[] = [];
  const warnings = [
    "CONCURRENT_CHANGES_POSSIBLE",
    "SERVER_CONSTRAINTS_DEFERRED",
  ];
  const snapshots = new Map<string, string>();
  let status: ImportPlan["status"] = "ready";
  const dispose = async () => {
    if (disposed) return;
    await dependency?.dispose();
    await resolved?.dispose();
    await document?.dispose();
    disposed = true;
  };
  const fail = (code: string, span = origin) => {
    if (!diagnostics.length)
      diagnostics.push(new CbrfError(code, span, "semantic").diagnostic);
    status = "invalid";
  };
  try {
    if (!(await adapter.checkDatabase(signal))) {
      fail("DATABASE_NOT_FOUND");
    }
    if (status !== "ready") return invalid();
    const sourceHash = createHash("sha256");
    async function* source() {
      for await (const chunk of createReadStream(
        path,
        signal ? { signal } : {},
      )) {
        abort(signal);
        sourceHash.update(chunk);
        yield chunk as Buffer;
      }
    }
    document = await parseDocument(source(), options);
    const sourceFingerprint = sourceHash.digest("hex");
    if (
      options.expectedSourceSha256 !== undefined &&
      sourceFingerprint !== options.expectedSourceSha256
    ) {
      fail("INPUT_CHANGED");
      await dispose();
      return invalid();
    }
    if (document.version === "2.0") {
      sqlObjects = await planSqlObjects(
        document,
        adapter,
        options.sqlObjectPolicy,
        signal,
      );
      diagnostics.push(...sqlObjects.diagnostics);
      warnings.push(...sqlObjects.warnings);
      if (sqlObjects.status !== "ready") {
        status = sqlObjects.status;
        await dispose();
        return invalid();
      }
    }
    const database = adapter.database;
    const settings = JSON.stringify(adapter.server);
    const tableKey = (name: string) =>
      adapter.server?.lowerCaseTableNames ? fold(name) : name;
    // The target selected by the caller is authoritative; never select/create the source's named DB.
    const local = new Map(
      document.definitions.map((d) => [tableKey(d.table), d]),
    );
    const definitions = new Map<string, Definition>();
    const metadataCache = new Map<string, TableMetadata | undefined>();
    const recordDefinitions = new Map<string, Definition>();
    async function load(name: string): Promise<Definition | undefined> {
      const key = tableKey(name);
      if (definitions.has(key)) return definitions.get(key);
      const metadata = await adapter.table(name, signal);
      metadataCache.set(key, metadata);
      snapshots.set(metadata?.name ?? name, schemaHash(metadata));
      const definition = local.get(key);
      if (!metadata && !definition) {
        fail("TABLE_NOT_FOUND");
        return undefined;
      }
      if (metadata && !definition)
        compareTable(metadataDefinition(metadata), metadata);
      if (metadata && definition) {
        const comparison = compareTable(definition, metadata);
        tables.push({
          name,
          status: comparison.equivalent ? "equivalent" : "incompatible",
          definition: structuredClone(definition),
        });
        if (!comparison.equivalent)
          fail("TABLE_STRUCTURE_MISMATCH", definition.span);
      } else
        tables.push({
          name,
          status: metadata ? "equivalent" : "missing",
          definition: structuredClone(
            definition ?? metadataDefinition(metadata!),
          ),
        });
      const effectiveDefinition = metadata
        ? metadataDefinition(metadata)
        : definition!;
      definitions.set(key, definition ?? effectiveDefinition);
      recordDefinitions.set(key, effectiveDefinition);
      return effectiveDefinition;
    }
    for (const definition of document.definitions) await load(definition.table);
    for (const selection of document.selections) await load(selection.table);
    // Cover transitive external parents in freshness, not just tables selected for writing.
    for (const definition of definitions.values())
      for (const node of definition.elements)
        if (node.kind === "foreign") await load(node.referencedTable);
    if (status !== "ready") {
      await dispose();
      return invalid();
    }
    const selections = new Map<number, Selection>();
    for (const selection of document.selections) {
      const definition = recordDefinitions.get(tableKey(selection.table))!;
      const columns = definition.elements.filter((n) => n.kind === "column");
      selections.set(selection.id, {
        ...structuredClone(selection),
        columns:
          selection.columns === "*"
            ? columns
                .filter(
                  (c) => !c.attributes.some((a) => a.kind === "generated"),
                )
                .map((c) => c.name)
            : [...selection.columns],
      });
    }
    for (const selection of document.selections) {
      const metadata = metadataCache.get(tableKey(selection.table));
      const definition = recordDefinitions.get(tableKey(selection.table))!;
      const engine = definition.elements.find(
        (n) => n.kind === "table-option" && n.option === "engine",
      );
      if (
        (metadata &&
          String(metadata.table.ENGINE).toLowerCase() !== "innodb") ||
        (engine?.kind === "table-option" &&
          engine.value.toLowerCase() !== "innodb")
      )
        fail("UNSUPPORTED_STRUCTURE_ELEMENT", selection.span);
    }
    resolved = await RecordSpool.create(options.tempRoot);
    const validationDocument: ParsedDocument = {
      ...document,
      definitions: [
        ...document.definitions,
        ...[...recordDefinitions]
          .filter(([key]) => !local.has(key))
          .map(([, definition]) => definition),
      ],
      selections: [...selections.values()],
      spool: resolved,
      dispose: async () => {},
    };
    const validated = await validateParsedDocument(validationDocument, signal);
    if (validated.status === "invalid") {
      diagnostics.push(...validated.diagnostics);
      status = "invalid";
    }
    if (status !== "ready") {
      await dispose();
      return invalid();
    }
    for await (const record of document.spool.records(signal)) {
      abort(signal);
      const planned: PlannedRecord = {
        ...record,
        selection: selections.get(record.selection.id)!,
        sourceSelection: record.selection,
      };
      const found = validatePlannedRecord(
        planned,
        recordDefinitions.get(tableKey(record.selection.table))!,
      );
      if (found.length) {
        diagnostics.push(found[0]!);
        status = "invalid";
        break;
      }
      const definition = recordDefinitions.get(
        tableKey(record.selection.table),
      )!;
      for (const check of plannedValueChecks(planned, definition)) {
        if (
          !(await adapter.validatePlannedValue(
            planned.selection.table,
            check.column,
            check.value,
            definition,
            signal,
          ))
        ) {
          fail("VALUE_CONVERSION_ERROR", planned.span);
          break;
        }
      }
      if (status !== "ready") break;
      await resolved.append(planned, signal);
    }
    if (status !== "ready") {
      await dispose();
      return invalid();
    }
    const dependencyDocument: ParsedDocument = {
      ...document,
      selections: [...selections.values()],
      spool: resolved,
      dispose: async () => {},
    };
    // Cache metadata from this planning observation; freshness rereads every dependency separately.
    const resolver: DependencyResolver = {
      ...(adapter.server ? { server: adapter.server } : {}),
      table: async (name) => {
        const key = tableKey(name);
        if (!metadataCache.has(key)) {
          const m = await adapter.table(name, signal);
          metadataCache.set(key, m);
          snapshots.set(m?.name ?? name, schemaHash(m));
        }
        return metadataCache.get(key);
      },
      dependencyKey: (...args) => adapter.dependencyKey(...args),
      parentExists: (...args) => adapter.parentExists(...args),
    };
    dependency = await analyzeDependencies(
      dependencyDocument,
      resolver,
      options,
    );
    if (dependency.status !== "ready") {
      status = dependency.status;
      diagnostics.push(...dependency.diagnostics);
      await dispose();
      return invalid();
    }
    if (dependency.createOrder.length)
      warnings.push("CREATED_TABLES_REMAIN_AFTER_FAILURE");
    const spoolFingerprint = await recordsHash(
      document.spool.records(signal),
      signal,
    );
    const resolvedFingerprint = await recordsHash(
      resolved.records(signal),
      signal,
    );
    const orderedFingerprint = await recordsHash(
      dependency.records(signal),
      signal,
    );
    if ((await fileHash(path, signal)) !== sourceFingerprint) {
      fail("INPUT_CHANGED");
      await dispose();
      return invalid();
    }
    const readyDependency = dependency;
    const readyDocument = document;
    const readyResolved = resolved;
    const createOrder = frozen([...dependency.createOrder]);
    async function verifyFreshness(
      current: PlannerAdapter,
      created: readonly string[],
      s?: AbortSignal,
    ): Promise<PlanFreshness> {
      abort(s);
      if (disposed) return { status: "unverifiable" };
      try {
        if ((await fileHash(path, s)) !== sourceFingerprint)
          return { status: "source-changed" };
        if (
          (await recordsHash(readyDocument.spool.records(s), s)) !==
            spoolFingerprint ||
          (await recordsHash(readyResolved.records(s), s)) !==
            resolvedFingerprint ||
          (await recordsHash(readyDependency.records(s), s)) !==
            orderedFingerprint
        )
          return { status: "source-changed" };
        if (
          current.database !== database ||
          JSON.stringify(current.server) !== settings ||
          !(await current.checkDatabase(s))
        )
          return { status: "schema-changed" };
        const expected = new Set(created.map(tableKey));
        for (const [name, fingerprint] of snapshots) {
          abort(s);
          const metadata = await current.table(name, s);
          if (expected.has(tableKey(name))) {
            const planned = tables.find(
              (t) => tableKey(t.name) === tableKey(name),
            );
            if (
              fingerprint !== "missing" ||
              !planned ||
              planned.status !== "missing" ||
              !metadata ||
              !compareTable(planned.definition, metadata).equivalent
            )
              return { status: "schema-changed" };
            expected.delete(tableKey(name));
          } else if (schemaHash(metadata) !== fingerprint)
            return { status: "schema-changed" };
        }
        if (expected.size) return { status: "schema-changed" };
        if (sqlObjects) {
          const fresh = await planSqlObjects(
            readyDocument,
            current,
            options.sqlObjectPolicy,
            s,
          );
          if (
            fresh.status !== "ready" ||
            fresh.fingerprint !== sqlObjects.fingerprint
          )
            return { status: "schema-changed" };
        }
        return { status: "current" };
      } catch {
        abort(s);
        return { status: "unverifiable" };
      }
    }
    const plan: ImportPlan = {
      id,
      ...(sqlObjects
        ? {
            version: "2.0" as const,
            objects: frozen(sqlObjects.objects),
            sqlPhases: frozen({
              beforeRows: sqlObjects.beforeRows,
              afterRows: sqlObjects.afterRows,
            }),
          }
        : {}),
      status: "ready",
      diagnostics: frozen([]),
      warnings: frozen([...warnings]),
      tables: frozen(tables),
      createOrder,
      async *records(s) {
        abort(s);
        if (disposed) throw new Error("CBRF plan is disposed.");
        for await (const record of readyDependency.records(s))
          yield record as PlannedRecord;
      },
      async checkFreshness(current = adapter, s) {
        return verifyFreshness(current, [], s);
      },
      dispose,
    };
    executionPlans.set(plan, verifyFreshness);
    if (sqlObjects)
      sqlSourceChecks.set(
        plan,
        async (signal) =>
          !disposed && (await fileHash(path, signal)) === sourceFingerprint,
      );
    return Object.freeze(plan);
  } catch (error) {
    await dispose();
    abort(signal);
    if (error instanceof CbrfError) {
      diagnostics.push(error.diagnostic);
      status = "invalid";
      return invalid();
    }
    fail("PLAN_RESOURCE_UNAVAILABLE");
    return invalid();
  }
  function invalid(): ImportPlan {
    return Object.freeze({
      id,
      ...(sqlObjects
        ? { version: "2.0" as const, objects: frozen(sqlObjects.objects) }
        : {}),
      status,
      diagnostics: frozen(diagnostics),
      warnings: frozen([...warnings]),
      tables: frozen(tables),
      createOrder: frozen([]),
      records(): AsyncGenerator<PlannedRecord> {
        throw new Error("CBRF plan is not ready.");
      },
      async checkFreshness(): Promise<PlanFreshness> {
        return { status: "unverifiable" };
      },
      dispose,
    });
  }
}
