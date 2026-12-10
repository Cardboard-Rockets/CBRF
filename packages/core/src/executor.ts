import {
  compileCreateSqlObject,
  type CompiledSqlObject,
} from "./sql-object-compiler.js";
import type {
  AvailableSqlObject,
  SqlObjectReference,
} from "./mysql-object-metadata.js";
import { CbrfError, pointSpan, type Diagnostic } from "./model.js";
import type { Definition } from "./parser.js";
import {
  isPreparedImportPlan,
  checkExecutionFreshness,
  type ImportPlan,
  type PlannedRecord,
  type PlannedTable,
  type PlannerAdapter,
} from "./planner.js";
import { generateCreateTable } from "./ddl-generator.js";

export type ImportRowResult = { kind: "skipped" | "updated" | "unchanged" };

export interface ImportSession {
  readonly supportsDuplicateModes?: boolean;
  readonly adapter: PlannerAdapter;
  preflight(tables: readonly PlannedTable[]): Promise<void>;
  createTable(definition: Definition): Promise<void>;
  createSqlObject?(compiled: CompiledSqlObject): Promise<AvailableSqlObject>;
  begin(
    tables: readonly PlannedTable[],
    duplicateLocks?: boolean,
    forbidActiveTriggers?: boolean,
  ): Promise<void>;
  insert(
    record: PlannedRecord,
    definition: Definition,
  ): Promise<number | void | ImportRowResult>;
  commit(): Promise<void>;
  rollback(): Promise<void>;
  cancelActive(): Promise<void>;
  close(): Promise<void>;
}
export type ImportStatus =
  "SUCCESS" | "FAILED" | "CANCELLED" | "OUTCOME_UNKNOWN";
export type ImportPhase =
  | "checking"
  | "creating"
  | "importing"
  | "cancelling"
  | "committing"
  | "creating-triggers"
  | "rolling-back"
  | "complete";
export interface ImportTableOutcome {
  name: string;
  attempted: number;
  inserted: number;
  updated: number;
  skipped: number;
  unchanged: number;
}

export interface ImportProgress {
  phase: ImportPhase;
  processed: number;
}

export interface ImportResult {
  status: ImportStatus;
  transaction: "not-started" | "committed" | "rolled-back" | "unknown";
  attemptedRecords: number;
  insertedRecords: number;
  skippedRecords: number;
  updatedRecords: number;
  unchangedRecords: number;
  persistedRecords: number | null;
  tableStats: ImportTableOutcome[];
  createdTables: string[];
  uncertainCreatedTables: string[];
  createdObjects?: SqlObjectReference[];
  uncertainCreatedObjects?: SqlObjectReference[];
  diagnostics: Diagnostic[];
  warnings: string[];
}
export interface ImportOptions {
  signal?: AbortSignal;
  batchSize?: number;
  onPhase?: (phase: ImportPhase) => void;
  onProgress?: (progress: ImportProgress) => void;
  beforeCreate?: (name: string) => Promise<void>;
  beforeCommit?: () => Promise<void>;
  afterCommitBeforeTriggers?: () => Promise<void>;
}
const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const failure = (code: string) => new CbrfError(code, origin, "semantic");
const lost = (error: unknown): boolean =>
  !!error &&
  typeof error === "object" &&
  "connectionLost" in error &&
  error.connectionLost === true;
/** Owns the supplied operation session and prepared plan, including all error paths. */
export async function executeImport(
  plan: ImportPlan,
  session: ImportSession,
  options: ImportOptions = {},
): Promise<ImportResult> {
  const result: ImportResult = {
    status: "FAILED",
    transaction: "not-started",
    attemptedRecords: 0,
    insertedRecords: 0,
    skippedRecords: 0,
    updatedRecords: 0,
    unchangedRecords: 0,
    persistedRecords: 0,
    tableStats: [],
    createdTables: [],
    uncertainCreatedTables: [],
    diagnostics: [],
    warnings: [],
  };
  let phase: ImportPhase = "checking";
  let cancelling = !!options.signal?.aborted;
  let transaction = false;
  let commitStarted = false;
  let cancellation: Promise<void> | undefined;
  const acknowledged: AvailableSqlObject[] = [];
  let triggersPending = false;
  const notify = (next: ImportPhase) => {
    phase = next;
    try {
      options.onPhase?.(next);
      options.onProgress?.({ phase: next, processed: result.attemptedRecords });
    } catch {
      /* Observers cannot change transaction control. */
    }
  };
  const cancel = () => {
    if (commitStarted || phase === "complete") return;
    cancelling = true;
    notify("cancelling");
    cancellation ??= session.cancelActive().catch(() => {});
  };
  const checkCancelled = () => {
    if (cancelling || (options.signal?.aborted && !commitStarted))
      throw failure("CANCELLED");
  };
  const checkFresh = async () => {
    const freshness = await checkExecutionFreshness(
      plan,
      session.adapter,
      result.createdTables,
      undefined,
      acknowledged,
    );
    if (freshness.status !== "current")
      throw failure(
        freshness.status === "source-changed" ? "INPUT_CHANGED" : "PLAN_STALE",
      );
    checkCancelled();
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    notify("checking");
    checkCancelled();
    const v2 = plan.version === "2.0";
    if (!isPreparedImportPlan(plan) || plan.status !== "ready")
      throw failure("INVALID_IMPORT_PLAN");
    const counts = new Map(
      plan.tables.map((table) => [
        table.name,
        {
          name: table.name,
          attempted: 0,
          inserted: 0,
          updated: 0,
          skipped: 0,
          unchanged: 0,
        },
      ]),
    );
    result.tableStats = [...counts.values()];
    const batchSize = options.batchSize ?? 256;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 4096)
      throw failure("INVALID_IMPORT_PLAN");
    const compiled: CompiledSqlObject[] = [];
    if (v2) {
      if (
        !plan.sqlPhases ||
        !session.createSqlObject ||
        !session.adapter.sqlPlanningContext
      )
        throw failure("CBRF_V2_EXECUTOR_NOT_AVAILABLE");
      const context = await session.adapter.sqlPlanningContext();
      const scheduled = [
        ...plan.sqlPhases.beforeRows,
        ...plan.sqlPhases.afterRows,
      ];
      for (const ref of scheduled) {
        const planned = plan.objects?.find(
          ({ definition, status }) =>
            definition.name === ref.name &&
            definition.kind === ref.kind &&
            status === "missing",
        );
        if (!planned) throw failure("INVALID_IMPORT_PLAN");
        compiled.push(compileCreateSqlObject(planned, context));
      }
      result.warnings.push(...plan.warnings);
      result.createdObjects = [];
      result.uncertainCreatedObjects = [];
    }
    let duplicateLocks = false;
    let hasRows = false;
    for await (const record of plan.records()) {
      checkCancelled();
      hasRows = true;
      const mode = record.selection.mode;
      if (mode === "strict") continue;
      if (
        !session.supportsDuplicateModes ||
        (mode !== "skip" && mode !== "update")
      )
        throw failure("UNSUPPORTED_IMPORT_MODE");
      duplicateLocks = true;
    }
    for (const name of plan.createOrder) {
      const table = plan.tables.find(
        (t) => t.name === name && t.status === "missing",
      );
      if (!table) throw failure("INVALID_IMPORT_PLAN");
      generateCreateTable(session.adapter.database, table.definition);
    }
    await checkFresh();
    if (!v2 || hasRows) await session.preflight(plan.tables);
    checkCancelled();
    for (const name of plan.createOrder) {
      await checkFresh();
      notify("creating");
      await options.beforeCreate?.(name);
      if (v2) await checkFresh();
      else checkCancelled();
      const table = plan.tables.find((t) => t.name === name)!;
      try {
        await session.createTable(table.definition);
        result.createdTables.push(name);
      } catch (error) {
        if (lost(error)) result.uncertainCreatedTables.push(name);
        throw error;
      }
      checkCancelled();
    }
    await checkFresh();
    checkCancelled();
    const createObjects = async (triggers: boolean) => {
      for (const object of compiled) {
        if ((object.ref.kind === "trigger") !== triggers) continue;
        checkCancelled();
        notify(triggers ? "creating-triggers" : "creating");
        await options.beforeCreate?.(object.ref.kind + ":" + object.ref.name);
        await checkFresh();
        try {
          const metadata = await session.createSqlObject!(object);
          acknowledged.push(metadata);
          result.createdObjects!.push(object.ref);
        } catch (error) {
          if (
            lost(error) ||
            (error instanceof CbrfError &&
              error.diagnostic.code === "CBRF_V2_CREATE_UNCERTAIN")
          )
            result.uncertainCreatedObjects!.push(object.ref);
          throw error;
        }
      }
      checkCancelled();
    };
    if (v2) {
      await createObjects(false);
      if (!hasRows) {
        await createObjects(true);
        result.status = "SUCCESS";
        return result;
      }
    }
    // Mark before BEGIN: a lost response must never be treated as proof of no transaction.
    transaction = true;
    if (v2)
      await session.begin(
        plan.tables,
        duplicateLocks,
        !plan.sqlPhases!.allowExistingTriggers,
      );
    else await session.begin(plan.tables, duplicateLocks);
    await checkFresh();
    notify("importing");
    let inBatch = 0;
    for await (const record of plan.records()) {
      checkCancelled();
      const table = plan.tables.find(
        (t) =>
          t.name === record.selection.table ||
          (session.adapter.server?.lowerCaseTableNames &&
            t.name.toLowerCase() === record.selection.table.toLowerCase()),
      );
      if (!table) throw failure("INVALID_IMPORT_PLAN");
      const count = counts.get(table.name)!;
      count.attempted++;
      result.attemptedRecords++;
      const row = await session.insert(record, table.definition);
      if (typeof row !== "object") {
        result.insertedRecords += row ?? 1;
        count.inserted += row ?? 1;
      } else if (row.kind === "skipped") {
        result.skippedRecords++;
        count.skipped++;
      } else if (row.kind === "updated") {
        result.updatedRecords++;
        count.updated++;
      } else if (row.kind === "unchanged") {
        result.unchangedRecords++;
        count.unchanged++;
      } else throw failure("IMPORT_FAILED");
      checkCancelled();
      if (++inBatch === batchSize) {
        inBatch = 0;
        notify("importing");
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    checkCancelled();
    await options.beforeCommit?.();
    checkCancelled();
    if (v2) await checkFresh();
    // No observable cancellation window after commitStarted; callbacks may request abort safely.
    commitStarted = true;
    notify("committing");
    try {
      await session.commit();
    } catch (error) {
      result.status = "OUTCOME_UNKNOWN";
      result.transaction = "unknown";
      result.persistedRecords = null;
      throw error;
    }
    transaction = false;
    result.transaction = "committed";
    result.persistedRecords = result.insertedRecords + result.updatedRecords;
    if (v2 && compiled.some(({ ref }) => ref.kind === "trigger")) {
      commitStarted = false;
      triggersPending = true;
      await options.afterCommitBeforeTriggers?.();
      await createObjects(true);
      triggersPending = false;
    }
    result.status = "SUCCESS";
  } catch (error) {
    if (error instanceof CbrfError) result.diagnostics.push(error.diagnostic);
    else result.diagnostics.push(failure("IMPORT_FAILED").diagnostic);
    if (transaction && !commitStarted) {
      await cancellation;
      notify("rolling-back");
      try {
        await session.rollback();
        transaction = false;
        result.transaction = "rolled-back";
        result.persistedRecords = 0;
        result.status = cancelling ? "CANCELLED" : "FAILED";
      } catch {
        result.status = "OUTCOME_UNKNOWN";
        result.transaction = "unknown";
        result.persistedRecords = null;
      }
    } else if (!commitStarted)
      result.status = cancelling ? "CANCELLED" : "FAILED";
    if (triggersPending)
      result.warnings.push("CBRF_V2_ROWS_COMMITTED_TRIGGERS_INCOMPLETE");
    if (result.status === "OUTCOME_UNKNOWN")
      result.warnings.push("MANUAL_DATABASE_VERIFICATION_REQUIRED");
  } finally {
    options.signal?.removeEventListener("abort", cancel);
    await cancellation;
    try {
      await session.close();
    } catch {
      result.warnings.push("RESOURCE_CLEANUP_FAILED");
    }
    try {
      await plan.dispose();
    } catch {
      result.warnings.push("RESOURCE_CLEANUP_FAILED");
    }
    if (
      result.status !== "SUCCESS" &&
      (result.createdTables.length || result.uncertainCreatedTables.length)
    )
      result.warnings.push("CREATED_TABLES_REMAIN_AFTER_FAILURE");
    if (
      result.status !== "SUCCESS" &&
      (result.createdObjects?.length || result.uncertainCreatedObjects?.length)
    )
      result.warnings.push("CBRF_V2_OBJECTS_REMAIN_AFTER_FAILURE");
    notify("complete");
  }
  return result;
}
