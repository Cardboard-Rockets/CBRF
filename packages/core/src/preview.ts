import { readFileChunks } from "./reader.js";
import {
  CbrfError,
  pointSpan,
  type Diagnostic,
  type Selection,
} from "./model.js";
import {
  planImportFile,
  type ImportPlan,
  type PlannedTable,
  type PlannerAdapter,
  type PlannerOptions,
} from "./planner.js";
import { validateDocument, type ValidationResult } from "./validator.js";
import { MySQLAdapter, type MySQLOptions } from "./mysql.js";
import type { PlannedSqlObject } from "./planner-sql-objects.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const diagnostic = (code: string) =>
  new CbrfError(code, origin, "semantic").diagnostic;
const cancelled = (error: unknown, signal?: AbortSignal) =>
  signal?.aborted ||
  (error instanceof CbrfError && error.diagnostic.code === "CANCELLED");
const safeDiagnostic = (error: unknown, fallback: string) =>
  error instanceof CbrfError ? error.diagnostic : diagnostic(fallback);

export type ValidateFileResult = Omit<ValidationResult, "status"> & {
  operation: "validate";
  offlineValid: boolean;
  status: ValidationResult["status"] | "failed" | "cancelled";
};

/** No MySQL connection or adapter is accepted by Validate. */
export async function validateFile(
  path: string,
  options: PlannerOptions = {},
): Promise<ValidateFileResult> {
  const { signal } = options;
  try {
    if (signal?.aborted) throw new CbrfError("CANCELLED", origin, "semantic");
    const result = await validateDocument(
      readFileChunks(path, signal),
      options,
    );
    return {
      operation: "validate",
      offlineValid: result.status !== "invalid",
      ...result,
    };
  } catch (error) {
    const stopped = cancelled(error, signal);
    return {
      operation: "validate",
      offlineValid: false,
      status: stopped ? "cancelled" : "failed",
      diagnostics: [
        stopped
          ? diagnostic("CANCELLED")
          : safeDiagnostic(error, "VALIDATE_FILE_READ_FAILED"),
      ],
      serverRequired: [],
      checked: [],
      recordsChecked: 0,
    };
  }
}

export interface DryRunTable {
  name: string;
  status: PlannedTable["status"];
  plannedRecords: number;
  modes: Record<Selection["mode"], number>;
}

interface SqlObjectPreview {
  kind: string;
  name: string;
  status: string;
  dependencies: string[];
  definer?: string;
  security?: "DEFINER" | "INVOKER";
}

export function previewSqlObjects(
  objects: readonly PlannedSqlObject[] = [],
): SqlObjectPreview[] {
  return objects.map(
    ({ definition, status, dependencies, effectiveDefiner, sqlSecurity }) => ({
      kind: definition.kind,
      name: definition.name,
      status,
      dependencies: [...dependencies],
      ...(effectiveDefiner === undefined ? {} : { definer: effectiveDefiner }),
      ...(sqlSecurity === undefined ? {} : { security: sqlSecurity }),
    }),
  );
}

export interface DryRunResult {
  version?: "2.0";
  objects?: readonly SqlObjectPreview[];
  sqlPhases?: ImportPlan["sqlPhases"];

  operation: "dry-run";
  status: "ready" | "invalid" | "unresolved" | "stale" | "failed" | "cancelled";
  diagnostics: readonly Diagnostic[];
  warnings: readonly string[];
  createOrder: readonly string[];
  tables: readonly DryRunTable[];
  plannedRecords: number;
}

const dryFailure = (error: unknown, signal?: AbortSignal): DryRunResult => {
  const stopped = cancelled(error, signal);
  return {
    operation: "dry-run",
    status: stopped ? "cancelled" : "failed",
    diagnostics: [
      stopped
        ? diagnostic("CANCELLED")
        : safeDiagnostic(error, "DRY_RUN_FAILED"),
    ],
    warnings: [],
    createOrder: [],
    tables: [],
    plannedRecords: 0,
  };
};

/** Returns a detached, value-free preview and always disposes the executable plan. */
export async function dryRunFile(
  path: string,
  adapter: PlannerAdapter,
  options: PlannerOptions = {},
): Promise<DryRunResult> {
  let plan: ImportPlan | undefined;
  try {
    plan = await planImportFile(path, adapter, options);
    const tables: DryRunTable[] = plan.tables.map((table) => ({
      name: table.name,
      status: table.status,
      plannedRecords: 0,
      modes: { strict: 0, skip: 0, update: 0 },
    }));
    const result: DryRunResult = {
      operation: "dry-run",
      status: plan.status,
      ...(plan.version
        ? {
            version: plan.version,
            objects: previewSqlObjects(plan.objects),
            ...(plan.sqlPhases ? { sqlPhases: plan.sqlPhases } : {}),
          }
        : {}),
      diagnostics: [...plan.diagnostics],
      warnings: [...plan.warnings],
      createOrder: [...plan.createOrder],
      tables,
      plannedRecords: 0,
    };
    if (
      plan.diagnostics.some(
        ({ code }) => code === "INPUT_CHANGED" || code === "PLAN_STALE",
      )
    )
      return { ...result, status: "stale", createOrder: [], tables: [] };
    if (plan.status !== "ready") return result;
    const tableKey = (name: string) =>
      adapter.server?.lowerCaseTableNames ? name.toLowerCase() : name;
    const index = new Map(tables.map((table) => [tableKey(table.name), table]));
    let plannedRecords = 0;
    for await (const row of plan.records(options.signal)) {
      const table = index.get(tableKey(row.selection.table));
      if (!table)
        throw new CbrfError("INVALID_IMPORT_PLAN", origin, "semantic");
      table.plannedRecords++;
      table.modes[row.selection.mode]++;
      plannedRecords++;
    }
    const freshness = await plan.checkFreshness(adapter, options.signal);
    if (options.signal?.aborted)
      throw new CbrfError("CANCELLED", origin, "semantic");
    if (freshness.status !== "current")
      return {
        ...result,
        status: "stale",
        plannedRecords: 0,
        createOrder: [],
        tables: [],
        diagnostics: [
          ...result.diagnostics,
          diagnostic(
            freshness.status === "source-changed"
              ? "INPUT_CHANGED"
              : "PLAN_STALE",
          ),
        ],
      };
    return { ...result, plannedRecords };
  } catch (error) {
    return dryFailure(error, options.signal);
  } finally {
    await plan?.dispose();
  }
}

/** Opens only the existing read-only metadata adapter, never an import session. */
export async function dryRunMySQLFile(
  path: string,
  connection: MySQLOptions,
  options: PlannerOptions = {},
): Promise<DryRunResult> {
  let adapter: MySQLAdapter | undefined;
  try {
    adapter = await MySQLAdapter.connect(connection, options.signal);
    return await dryRunFile(path, adapter, options);
  } catch (error) {
    return dryFailure(error, options.signal);
  } finally {
    await adapter?.close();
  }
}
