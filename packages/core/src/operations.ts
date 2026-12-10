import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import { CBRF_FORMAT_VERSION } from "@cbrf-local/shared";
import { formatDiagnostic, type Locale } from "@cbrf-local/i18n";
import { publishTextFile } from "./atomic-text.js";
import {
  executeImport,
  type ImportResult,
  type ImportTableOutcome,
} from "./executor.js";
import { exportFile, type ExportOptions } from "./exporter.js";
import { MySQLExportSession } from "./export-mysql.js";
import { CbrfError, pointSpan, type Diagnostic } from "./model.js";
import { MySQLImportSession, type MySQLOptions } from "./mysql.js";
import type {
  JournalPhase,
  OperationJournal,
  OperationKind,
} from "./operation-journal.js";
import { readCbrfDatabase } from "./parser.js";
import { planImportFile, type PlannerOptions } from "./planner.js";
import { dryRunMySQLFile, validateFile } from "./preview.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const fail = (code: string) => new CbrfError(code, origin, "semantic");

export interface UserSqlObjectPolicy {
  definer?: "preserve" | "current-user";
  allowExistingTriggers?: boolean;
}

/** Only explicitly exposed import options cross the tools boundary. */
function policyFromRequest(input: UserSqlObjectPolicy | undefined) {
  if (input === undefined) return undefined;
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (key) => key !== "definer" && key !== "allowExistingTriggers",
    ) ||
    (input.definer !== undefined &&
      input.definer !== "preserve" &&
      input.definer !== "current-user") ||
    (input.allowExistingTriggers !== undefined &&
      typeof input.allowExistingTriggers !== "boolean")
  )
    throw fail("CBRF_V2_POLICY_INVALID");
  return {
    ...(input.definer === undefined ? {} : { definer: input.definer }),
    ...(input.allowExistingTriggers === undefined
      ? {}
      : { allowExistingTriggers: input.allowExistingTriggers }),
  };
}

export type OperationRequest =
  | { operation: "validate"; file: string }
  | {
      operation: "dry-run";
      file: string;
      connection: MySQLOptions;
      databaseFromFile?: true;
      sqlObjectPolicy?: UserSqlObjectPolicy;
    }
  | {
      operation: "import";
      file: string;
      connection: MySQLOptions;
      databaseFromFile?: true;
      sqlObjectPolicy?: UserSqlObjectPolicy;
      confirmed?: boolean;
      expectedSourceSha256?: string;
    }
  | {
      operation: "export";
      file: string;
      connection: MySQLOptions;
      export: Omit<ExportOptions, "signal" | "beforePublish" | "onProgress">;
    };

export interface OperationProgress {
  id: string;
  operation: OperationKind;
  phase: string;
  elapsedMs: number;
  processed: number;
  canCancel: boolean;
}
export interface OperationOptions {
  signal?: AbortSignal;
  journal?: OperationJournal;
  onProgress?: (progress: OperationProgress) => void;
}

type ReportStatus =
  | "success"
  | "needs-server"
  | "needs-confirmation"
  | "needs-dependency-choice"
  | "failed"
  | "cancelled"
  | "outcome-unknown";

export interface OperationTableStats extends ImportTableOutcome {
  checked: boolean;
  planned: number;
  exported: number;
  persisted: number | null;
}

export interface OperationReport {
  plannedObjects?: NonNullable<import("./preview.js").DryRunResult["objects"]>;
  createdObjects?: import("./mysql-object-metadata.js").SqlObjectReference[];
  uncertainCreatedObjects?: import("./mysql-object-metadata.js").SqlObjectReference[];
  exportedObjects?: import("./mysql-object-metadata.js").SqlObjectReference[];
  id: string;
  operation: OperationKind;
  status: ReportStatus;
  startedAt: string;
  elapsedMs: number;
  version: string;
  file: string;
  database: string | null;
  transaction: ImportResult["transaction"];
  tables: OperationTableStats[];
  createdTables: string[];
  uncertainCreatedTables: string[];
  remainingTables: string[];
  warnings: string[];
  diagnostics: Diagnostic[];
  missingDependencies: string[];
  counts: Omit<OperationTableStats, "name" | "checked"> & { validated: number };
}

const emptyCounters = () => ({
  attempted: 0,
  inserted: 0,
  updated: 0,
  skipped: 0,
  unchanged: 0,
  planned: 0,
  exported: 0,
  persisted: 0 as number | null,
});
const clean = (text: string) =>
  Array.from(text, (part) => {
    const code = part.codePointAt(0)!;
    return code < 32 ||
      (code >= 127 && code <= 159) ||
      code === 0x2028 ||
      code === 0x2029
      ? " "
      : part;
  }).join("");

export async function runOperation(
  request: OperationRequest,
  options: OperationOptions = {},
): Promise<OperationReport> {
  const { signal, onProgress, journal } = options;
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const start = performance.now();
  const operation = request.operation;
  const report: OperationReport = {
    id,
    operation,
    status: "failed",
    startedAt,
    elapsedMs: 0,
    version: CBRF_FORMAT_VERSION,
    file: clean(basename(request.file)),
    database:
      "connection" in request &&
      !("databaseFromFile" in request && request.databaseFromFile)
        ? clean(request.connection.database)
        : null,
    transaction: "not-started",
    tables: [],
    createdTables: [],
    uncertainCreatedTables: [],
    remainingTables: [],
    warnings: [],
    diagnostics: [],
    missingDependencies: [],
    counts: { ...emptyCounters(), validated: 0 },
  };
  const emit = (phase: string, processed = 0, canCancel = true) => {
    try {
      onProgress?.({
        id,
        operation,
        phase,
        processed,
        canCancel,
        elapsedMs: Math.round(performance.now() - start),
      });
    } catch {
      /* Observers cannot change a transaction. */
    }
  };
  let journalStarted = false;
  const save = async (phase: JournalPhase) => {
    if (!journal) return;
    try {
      await journal.write({ id, operation, startedAt, phase });
    } catch {
      throw fail("OPERATION_JOURNAL_ERROR");
    }
  };
  try {
    const policy =
      request.operation === "dry-run" || request.operation === "import"
        ? policyFromRequest(request.sqlObjectPolicy)
        : undefined;
    const plannerOptions: PlannerOptions = {
      ...(signal ? { signal } : {}),
      ...(policy === undefined ? {} : { sqlObjectPolicy: policy }),
    };
    await save("running");
    journalStarted = !!journal;
    if (signal?.aborted) throw fail("CANCELLED");
    const importConnection = async (
      input: Extract<OperationRequest, { operation: "dry-run" | "import" }>,
    ): Promise<MySQLOptions> => {
      if (!input.databaseFromFile) return input.connection;
      const database = await readCbrfDatabase(input.file, signal).catch(
        (error: unknown) => {
          if (error instanceof CbrfError || signal?.aborted) throw error;
          throw fail("VALIDATE_FILE_READ_FAILED");
        },
      );
      report.database = clean(database);
      return { ...input.connection, database };
    };
    switch (request.operation) {
      case "validate": {
        emit("validating");
        const result = await validateFile(request.file, plannerOptions);
        report.status =
          result.status === "cancelled"
            ? "cancelled"
            : result.status === "valid"
              ? "success"
              : result.status === "server-required"
                ? "needs-server"
                : "failed";
        report.database = result.database ? clean(result.database) : null;
        if (result.version) report.version = result.version;
        report.diagnostics = [...result.diagnostics];
        report.warnings = result.serverRequired.map((item) => item.check);
        report.counts.validated = result.recordsChecked;
        break;
      }
      case "dry-run": {
        emit("planning");
        const result = await dryRunMySQLFile(
          request.file,
          await importConnection(request),
          plannerOptions,
        );
        report.status =
          result.status === "cancelled"
            ? "cancelled"
            : result.status === "ready"
              ? "success"
              : "failed";
        report.diagnostics = [...result.diagnostics];
        report.warnings = [...result.warnings];
        report.counts.planned = result.plannedRecords;
        if (result.version) report.version = result.version;
        if (result.objects) report.plannedObjects = result.objects;
        report.tables = result.tables.map((table) => ({
          ...emptyCounters(),
          name: table.name,
          checked: table.status !== "incompatible",
          planned: table.plannedRecords,
        }));
        break;
      }
      case "import": {
        if (
          request.confirmed !== true ||
          (request.databaseFromFile &&
            !/^[0-9a-f]{64}$/.test(request.expectedSourceSha256 ?? ""))
        ) {
          report.status = "needs-confirmation";
          break;
        }
        emit("planning");
        const session = await MySQLImportSession.connect(
          await importConnection(request),
          signal,
        );
        let handedOff = false;
        try {
          const plan = await planImportFile(request.file, session.adapter, {
            ...plannerOptions,
            ...(request.expectedSourceSha256
              ? { expectedSourceSha256: request.expectedSourceSha256 }
              : {}),
          });
          try {
            if (plan.version) {
              report.version = plan.version;
              report.plannedObjects =
                plan.objects?.map(({ definition, status, dependencies }) => ({
                  kind: definition.kind,
                  name: definition.name,
                  status,
                  dependencies: [...dependencies],
                })) ?? [];
            }
            if (plan.status !== "ready") {
              report.diagnostics = [...plan.diagnostics];
              report.warnings = [...plan.warnings];
              break;
            }
            await save("write-pending");
            handedOff = true;
            const result = await executeImport(plan, session, {
              ...plannerOptions,
              beforeCommit: () => save("commit-pending"),
              afterCommitBeforeTriggers: () =>
                save("post-commit-triggers-pending"),
              onProgress: ({ phase, processed }) =>
                emit(
                  phase === "complete" ? "finalizing" : phase,
                  processed,
                  !["committing", "rolling-back", "complete"].includes(phase),
                ),
            });
            report.status = (
              {
                SUCCESS: "success",
                FAILED: "failed",
                CANCELLED: "cancelled",
                OUTCOME_UNKNOWN: "outcome-unknown",
              } as const
            )[result.status];
            report.transaction = result.transaction;
            report.createdTables = result.createdTables;
            if (result.createdObjects)
              report.createdObjects = result.createdObjects;
            if (result.uncertainCreatedObjects)
              report.uncertainCreatedObjects = result.uncertainCreatedObjects;
            report.uncertainCreatedTables = result.uncertainCreatedTables;
            report.remainingTables =
              result.status === "SUCCESS" ? [] : [...result.createdTables];
            report.diagnostics = [...result.diagnostics];
            report.warnings = [...result.warnings];
            report.counts.attempted = result.attemptedRecords;
            report.counts.inserted = result.insertedRecords;
            report.counts.updated = result.updatedRecords;
            report.counts.skipped = result.skippedRecords;
            report.counts.unchanged = result.unchangedRecords;
            report.counts.persisted = result.persistedRecords;
            report.tables = result.tableStats.map((table) => ({
              ...emptyCounters(),
              ...table,
              checked: true,
              persisted:
                result.transaction === "unknown"
                  ? null
                  : result.transaction === "committed"
                    ? table.inserted + table.updated
                    : 0,
            }));
          } finally {
            if (!handedOff) await plan.dispose();
          }
        } finally {
          if (!handedOff) await session.close();
        }
        break;
      }
      case "export": {
        if (request.export.version !== undefined)
          report.version = request.export.version;
        emit("connecting");
        const source = await MySQLExportSession.connect(
          request.connection,
          signal,
        );
        const result = await exportFile(request.file, source, {
          ...request.export,
          ...plannerOptions,
          beforePublish: () => save("publish-pending"),
          onProgress: (phase, rows) =>
            emit(phase, rows, phase !== "publishing"),
        });
        if (result.status === "needs-decision") {
          report.status = "needs-dependency-choice";
          report.missingDependencies = result.missingDependencies;
          break;
        }
        report.status = "success";
        report.counts.exported = result.rows;
        report.missingDependencies = result.omittedDependencies;
        if (result.omittedDependencies.length)
          report.warnings.push("EXPORT_DEPENDENCIES_OMITTED");
        if (result.scope === "visible-database" && result.version !== "2.0")
          report.warnings.push("EXPORT_VISIBLE_BASE_TABLES_ONLY");
        if (result.version === "2.0") {
          report.exportedObjects = result.objects ?? [];
          if (result.scope === "visible-database")
            report.warnings.push("EXPORT_VISIBLE_OBJECTS_ONLY");
        }
        report.tables = result.tableRows.map((table) => ({
          ...emptyCounters(),
          name: table.name,
          checked: true,
          exported: table.rows,
        }));
        break;
      }
    }
  } catch (error) {
    const stopped =
      signal?.aborted ||
      (error instanceof CbrfError && error.diagnostic.code === "CANCELLED");
    report.status = stopped ? "cancelled" : "failed";
    report.diagnostics.push(
      stopped
        ? fail("CANCELLED").diagnostic
        : error instanceof CbrfError
          ? error.diagnostic
          : fail("OPERATION_FAILED").diagnostic,
    );
  } finally {
    if (journalStarted && report.status !== "outcome-unknown") {
      try {
        await save("finished");
      } catch {
        report.warnings.push("OPERATION_JOURNAL_ERROR");
      }
    }
    report.elapsedMs = Math.round(performance.now() - start);
    emit(
      "complete",
      report.counts.attempted +
        report.counts.exported +
        report.counts.planned +
        report.counts.validated,
      false,
    );
  }
  return report;
}

export function formatOperationReport(
  report: OperationReport,
  locale: Locale = "en",
): string {
  const labels =
    locale === "ru"
      ? {
          date: "Дата и время",
          duration: "Продолжительность (мс)",
          version: "Версия CBRF",
          operation: "Операция",
          status: "Результат",
          file: "Файл",
          database: "База данных",
          transaction: "Транзакция",
          created: "Созданные таблицы",
          remaining: "Таблицы после ошибки",
          unknown: "Создание не подтверждено",
          missing: "Не включённые зависимости",
          tables: "Таблицы",
          counts:
            "Проверено / Запланировано / Попыток / Добавлено / Обновлено / Пропущено / Без изменений / Экспортировано / Сохранено",
          tableCounts:
            "Запланировано / Попыток / Добавлено / Обновлено / Пропущено / Без изменений / Экспортировано / Сохранено",
          warnings: "Предупреждения",
          errors: "Ошибки",
          line: "Строка",
          yes: "проверена",
          no: "не проверена",
          uncertain: "неизвестно",
        }
      : {
          date: "Date and time",
          duration: "Duration (ms)",
          version: "CBRF version",
          operation: "Operation",
          status: "Status",
          file: "File",
          database: "Database",
          transaction: "Transaction",
          created: "Created tables",
          remaining: "Tables left after failure",
          unknown: "Table creation not confirmed",
          missing: "Omitted dependencies",
          tables: "Tables",
          counts:
            "Validated / Planned / Attempted / Inserted / Updated / Skipped / Unchanged / Exported / Persisted",
          tableCounts:
            "Planned / Attempted / Inserted / Updated / Skipped / Unchanged / Exported / Persisted",
          warnings: "Warnings",
          errors: "Errors",
          line: "Line",
          yes: "checked",
          no: "not checked",
          uncertain: "unknown",
        };
  const list = (items: readonly string[]) =>
    items.length ? items.map(clean).join(", ") : "—";
  const statusText = (status: string) => {
    if (locale !== "ru") return clean(status);
    switch (status) {
      case "missing":
        return "будет создан";
      case "equivalent":
        return "уже существует";
      case "incompatible":
        return "несовместим";
      case "unresolved":
        return "не подтверждён";
      default:
        return clean(status);
    }
  };
  const renderedWarnings =
    report.version === "2.0"
      ? report.warnings.map((code) =>
          code.startsWith("CBRF_V2_") || code === "EXPORT_VISIBLE_OBJECTS_ONLY"
            ? `${clean(code)}: ${formatDiagnostic(code, locale)}`
            : clean(code),
        )
      : report.warnings;
  const values = (count: Omit<OperationTableStats, "name" | "checked">) =>
    [
      count.planned,
      count.attempted,
      count.inserted,
      count.updated,
      count.skipped,
      count.unchanged,
      count.exported,
      count.persisted ?? labels.uncertain,
    ].join(" / ");
  return (
    [
      `${labels.date}: ${clean(report.startedAt)}`,
      `${labels.duration}: ${report.elapsedMs}`,
      `${labels.version}: ${clean(report.version)}`,
      `${labels.operation}: ${report.operation}`,
      `${labels.status}: ${report.status}`,
      `${labels.file}: ${clean(report.file)}`,
      `${labels.database}: ${report.database === null ? "—" : clean(report.database)}`,
      `${labels.transaction}: ${report.transaction}`,
      `${labels.created}: ${list(report.createdTables)}`,
      `${labels.remaining}: ${list(report.remainingTables)}`,
      `${labels.unknown}: ${list(report.uncertainCreatedTables)}`,
      ...(report.plannedObjects?.length
        ? [
            locale === "ru"
              ? "Предпросмотр SQL-объектов:"
              : "SQL object preview:",
            ...report.plannedObjects.map(
              ({ kind, name, status, dependencies }) =>
                `  ${clean(kind)}:${clean(name)} (${statusText(status)})${dependencies.length ? " → " + list(dependencies) : ""}`,
            ),
          ]
        : []),
      ...(report.exportedObjects
        ? [
            (locale === "ru"
              ? "Экспортированные SQL-объекты: "
              : "Exported SQL objects: ") +
              list(
                report.exportedObjects.map(
                  ({ kind, name }) => kind + ":" + name,
                ),
              ),
          ]
        : []),
      ...(report.createdObjects
        ? [
            (locale === "ru"
              ? "Созданные SQL-объекты: "
              : "Created SQL objects: ") +
              list(
                report.createdObjects.map(
                  ({ kind, name }) => kind + ":" + name,
                ),
              ),
          ]
        : []),
      ...(report.uncertainCreatedObjects?.length
        ? [
            (locale === "ru"
              ? "SQL-объекты без подтверждения: "
              : "Unconfirmed SQL objects: ") +
              list(
                report.uncertainCreatedObjects.map(
                  ({ kind, name }) => kind + ":" + name,
                ),
              ),
          ]
        : []),
      `${labels.missing}: ${list(report.missingDependencies)}`,
      `${labels.counts}: ${report.counts.validated} / ${values(report.counts)}`,
      `${labels.tables} (${labels.tableCounts}):`,
      ...report.tables.map(
        (table) =>
          `  ${clean(table.name)} (${table.checked ? labels.yes : labels.no}): ${values(table)}`,
      ),
      `${labels.warnings}: ${list(renderedWarnings)}`,
      `${labels.errors}:`,
      ...(report.diagnostics.length
        ? report.diagnostics.map(
            ({ code, span }) =>
              `  ${clean(code)}: ${formatDiagnostic(code, locale)} (${labels.line}: ${span.start.line}, ${span.start.column})`,
          )
        : ["  —"]),
    ].join("\n") + "\n"
  );
}

export async function writeOperationLog(
  path: string,
  report: OperationReport,
  options: { locale?: Locale; overwrite?: boolean } = {},
): Promise<void> {
  try {
    await publishTextFile(
      path,
      formatOperationReport(report, options.locale),
      options.overwrite,
    );
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EEXIST"
    )
      throw fail("EXPORT_DESTINATION_EXISTS");
    throw fail("OPERATION_LOG_WRITE_FAILED");
  }
}
