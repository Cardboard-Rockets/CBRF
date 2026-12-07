import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { isAbsolute } from "node:path";
import { stdin, stdout, versions } from "node:process";
import {
  FileOperationJournal,
  MySQLAdapter,
  MySQLExportSession,
  connectionFromProfile,
  formatOperationReport,
  runOperation,
} from "@cbrf-local/core";
import { formatDiagnostic } from "@cbrf-local/i18n";

let locale = "en";
const extension = /\.cbrf$/iu;

async function request() {
  let total = 0;
  const chunks = [];
  for await (const chunk of stdin) {
    total += chunk.byteLength;
    if (total > 65536) throw new Error("REQUEST_SIZE");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function string(value, limit, required = true) {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    (required && !value) ||
    !value.isWellFormed() ||
    value.includes("\0")
  )
    throw new Error("INVALID_REQUEST");
  return value;
}

async function connection(options, database) {
  const { host, port, user, password, tls, caFile } = options;
  if (
    typeof tls !== "boolean" ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error("INVALID_REQUEST");
  if (caFile && !isAbsolute(caFile)) throw new Error("INVALID_REQUEST");
  return connectionFromProfile(
    {
      id: "00000000-0000-0000-0000-000000000001",
      name: "Workbench",
      host: string(host, 253),
      port,
      user: string(user, 128),
      transport: tls
        ? { mode: "tls", ...(caFile ? { caFile: string(caFile, 4096) } : {}) }
        : { mode: "local-plaintext" },
    },
    { database: string(database, 64), password: string(password, 4096, false) },
  );
}

async function digest(file) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(file)) hash.update(part);
  return hash.digest("hex");
}

function exportDetail(report) {
  const details = {
    en: {
      "non-innodb":
        "CBRF exports InnoDB base tables only. Choose a supported table.",
      "external-reference":
        "A foreign key points outside this database; CBRF cannot package that dependency.",
      "ddl-outside-profile":
        "The table definition is outside the CBRF DDL profile. Try Data only if the destination table already exists.",
      "no-writable-columns": "The table has no writable columns to export.",
    },
    ru: {
      "non-innodb":
        "CBRF экспортирует только таблицы InnoDB. Выбери поддерживаемую таблицу.",
      "external-reference":
        "Внешний ключ ссылается на другую базу; CBRF не может включить эту зависимость.",
      "ddl-outside-profile":
        "Структура таблицы не поддерживается CBRF. Если целевая таблица уже есть, попробуй режим «Data only».",
      "no-writable-columns":
        "В таблице нет записываемых столбцов для экспорта.",
    },
  };
  const stages = {
    en: {
      "reading-definition": "checking the table definition",
      "locking-table": "locking the table for the read-only snapshot",
      "checking-inventory": "rechecking the database table list",
      "reading-rows": "reading table rows",
    },
    ru: {
      "reading-definition": "проверка структуры таблицы",
      "locking-table": "получение блокировки схемы для снимка",
      "checking-inventory": "повторная проверка списка таблиц базы",
      "reading-rows": "чтение строк таблицы",
    },
  };
  const safeName = (name) =>
    JSON.stringify(name).replace(/[\x7f-\x9f\u2028\u2029]/gu, " ");
  const tableLabel = locale === "ru" ? "Таблица " : "Table ";
  return report.diagnostics
    .flatMap(({ exportRestriction, exportSchemaChange }) => {
      if (exportSchemaChange) {
        const { phase, table } = exportSchemaChange;
        const subject =
          table === undefined ? "" : `${tableLabel}${safeName(table)}. `;
        return [
          "\n" +
            subject +
            (locale === "ru" ? "Этап: " : "Stage: ") +
            stages[locale][phase] +
            ".\n",
        ];
      }
      if (!exportRestriction) return [];
      const { table, reason } = exportRestriction;
      // Do not display raw SHOW CREATE statements or MySQL error strings.
      return [
        "\n" +
          tableLabel +
          safeName(table) +
          ": " +
          details[locale][reason] +
          "\n",
      ];
    })
    .join("");
}

async function handle(input) {
  if (Number(versions.node.split(".")[0]) < 24)
    return { error: "Node.js 24+ is required." };
  if (input.locale === "ru") locale = "ru";
  if (input.operation === "ping") return { protocol: 1 };
  const operation = input.operation;
  if (operation === "databases") {
    const adapter = await MySQLAdapter.connect(
      await connection(input.connection, "information_schema"),
    );
    try {
      return { databases: await adapter.listDatabases() };
    } finally {
      await adapter.close();
    }
  }
  if (operation === "tables") {
    const source = await MySQLExportSession.connect(
      await connection(input.connection, input.connection.database),
    );
    try {
      return { tables: await source.listTables() };
    } finally {
      await source.close();
    }
  }
  if (!["validate", "dry-run", "import", "export"].includes(operation))
    throw new Error("INVALID_REQUEST");
  const file = string(input.file, 4096);
  if (!isAbsolute(file) || !extension.test(file))
    throw new Error("INVALID_REQUEST");
  const config =
    operation === "validate"
      ? undefined
      : await connection(
          input.connection,
          operation === "export"
            ? input.connection.database
            : "information_schema",
        );
  const options = {};
  if (input.journal !== undefined) {
    const path = string(input.journal, 4096);
    if (!isAbsolute(path)) throw new Error("INVALID_REQUEST");
    options.journal = new FileOperationJournal(path);
  }
  const op = { operation, file };
  if (config) op.connection = config;
  if (operation === "dry-run" || operation === "import")
    op.databaseFromFile = true;
  let source;
  if (operation === "dry-run" && input.preparing === true)
    source = await digest(file);
  if (operation === "import") {
    if (
      input.confirmed !== true ||
      !/^[0-9a-f]{64}$/.test(input.sha ?? "") ||
      !options.journal
    )
      throw new Error("IMPORT_NOT_CONFIRMED");
    Object.assign(op, { confirmed: true, expectedSourceSha256: input.sha });
  }
  if (operation === "export") {
    if (!["both", "structure", "data"].includes(input.mode))
      throw new Error("INVALID_REQUEST");
    const tables = input.tables;
    if (tables !== undefined && (!Array.isArray(tables) || tables.length !== 1))
      throw new Error("INVALID_REQUEST");
    op.export = {
      mode: input.mode,
      overwrite: input.overwrite === true,
      ...(tables
        ? {
            tables: tables.map((name) => string(name, 64)),
            dependencyPolicy: "include",
          }
        : {}),
    };
  }
  const report = await runOperation(op, options);
  if (source && report.status === "success" && (await digest(file)) !== source)
    throw new Error("SOURCE_CHANGED");
  return {
    status: report.status,
    database: report.database,
    planned: report.counts.planned,
    ...(report.status === "success" && source ? { sha: source } : {}),
    text: (formatOperationReport(report, locale) + exportDetail(report)).slice(
      0,
      100000,
    ),
  };
}

async function main() {
  try {
    const result = await handle(await request());
    stdout.write(JSON.stringify(result));
  } catch (error) {
    const code = error?.diagnostic?.code;
    const fallback =
      locale === "ru"
        ? "Операция CBRF не выполнена. Проверь параметры и доступ к файлу."
        : "CBRF could not finish. Check the settings and file access.";
    stdout.write(
      JSON.stringify({
        error: code ? formatDiagnostic(code, locale) : fallback,
      }),
    );
  }
}
void main();
