import type {
  SqlObjectReference,
  SqlObjectMetadataResult,
} from "./mysql-object-metadata.js";
import type { Connection, RowDataPacket } from "mysql2";
import {
  exportMetadataDefinition,
  exportSchemaFingerprint,
} from "./export-mysql-metadata.js";
import type { ExportSource, ExportTable } from "./exporter.js";
import type { ExportValue } from "./export-format.js";
import {
  CbrfError,
  exportSchemaChanged,
  pointSpan,
  type ExportRestriction,
} from "./model.js";
import { MySQLAdapter, quoteIdentifier, type MySQLOptions } from "./mysql.js";
import type { MetadataRow, TableMetadata } from "./mysql-schema.js";

const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
const fail = (code: string) => new CbrfError(code, origin, "semantic");
const restriction = (table: string, reason: ExportRestriction) => {
  const error = fail("UNSUPPORTED_STRUCTURE_ELEMENT");
  error.diagnostic.exportRestriction = { table, reason };
  return error;
};
const binary = /^(binary|varbinary|tinyblob|blob|mediumblob|longblob)$/i;
const columnName = (column: MetadataRow) => {
  if (typeof column.COLUMN_NAME !== "string")
    throw fail("UNSUPPORTED_STRUCTURE_ELEMENT");
  return column.COLUMN_NAME;
};
const writable = (metadata: TableMetadata) =>
  metadata.columns.filter((column) => !column.GENERATION_EXPRESSION);
const rowsOf = (input: unknown) => (Array.isArray(input) ? input : []);
const metadataWith = (metadata: TableMetadata) => ({
  name: metadata.name,
  dependencies: [
    ...new Set(
      metadata.foreignKeys.map((row) => {
        if (
          row.REFERENCED_TABLE_SCHEMA !== metadata.database ||
          typeof row.REFERENCED_TABLE_NAME !== "string"
        )
          throw restriction(metadata.name, "external-reference");
        return row.REFERENCED_TABLE_NAME;
      }),
    ),
  ],
  columns: writable(metadata).map(columnName),
  fingerprint: exportSchemaFingerprint(metadata),
});

export class MySQLExportSession implements ExportSource {
  readonly database: string;
  #open = true;
  #active = false;
  #locked = new Map<string, TableMetadata>();

  constructor(
    private readonly adapter: MySQLAdapter,
    private readonly connection: Connection,
  ) {
    this.database = adapter.database;
  }
  static connect(
    options: MySQLOptions,
    signal?: AbortSignal,
  ): Promise<MySQLExportSession> {
    return MySQLAdapter.openExportSession(options, signal);
  }
  async #query(
    sql: string,
    values: readonly string[],
    signal?: AbortSignal,
  ): Promise<RowDataPacket[]> {
    if (signal?.aborted) throw fail("CANCELLED");
    if (!this.#open) throw fail("MYSQL_CONNECTION_ERROR");
    const abort = () => this.connection.destroy();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const [rows] = values.length
        ? await this.connection
            .promise()
            .execute<RowDataPacket[]>(sql, [...values])
        : await this.connection.promise().query<RowDataPacket[]>(sql);
      if (signal?.aborted) throw fail("CANCELLED");
      return rowsOf(rows);
    } catch {
      throw fail(signal?.aborted ? "CANCELLED" : "EXPORT_MYSQL_READ_FAILED");
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  async initialize(signal?: AbortSignal): Promise<void> {
    await this.#query("SET SESSION time_zone = '+00:00'", [], signal);
    await this.#query("SET SESSION sql_quote_show_create = 1", [], signal);
  }
  async listSqlObjects(signal?: AbortSignal): Promise<SqlObjectReference[]> {
    return this.adapter.listSqlObjects(signal);
  }
  async sqlObject(
    object: SqlObjectReference,
    signal?: AbortSignal,
  ): Promise<SqlObjectMetadataResult> {
    return this.adapter.sqlObject(object, signal);
  }
  async listTables(signal?: AbortSignal): Promise<readonly string[]> {
    const rows = await this.#query(
      "SELECT TABLE_NAME FROM information_schema.TABLES WHERE BINARY TABLE_SCHEMA=BINARY ? AND TABLE_TYPE='BASE TABLE' ORDER BY BINARY TABLE_NAME",
      [this.database],
      signal,
    );
    return rows.map((row) => {
      if (typeof row.TABLE_NAME !== "string")
        throw fail("UNSUPPORTED_STRUCTURE_ELEMENT");
      return row.TABLE_NAME;
    });
  }
  async #metadata(name: string, signal?: AbortSignal): Promise<TableMetadata> {
    const metadata = await this.adapter.table(name, signal);
    if (!metadata) throw fail("TABLE_NOT_FOUND");
    if (
      metadata.table.TABLE_TYPE !== "BASE TABLE" ||
      String(metadata.table.ENGINE).toLowerCase() !== "innodb"
    )
      throw restriction(name, "non-innodb");
    return metadata;
  }
  async inspect(
    name: string,
    structure: boolean,
    signal?: AbortSignal,
  ): Promise<ExportTable> {
    const metadata = await this.#metadata(name, signal);
    const plan = metadataWith(metadata);
    if (!structure) return plan;
    try {
      return { ...plan, definition: exportMetadataDefinition(metadata) };
    } catch (error) {
      if (
        error instanceof CbrfError &&
        error.diagnostic.code === "UNSUPPORTED_STRUCTURE_ELEMENT"
      )
        throw restriction(name, "ddl-outside-profile");
      throw error;
    }
  }
  async begin(
    tables: readonly ExportTable[],
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.#active) throw fail("EXPORT_MYSQL_READ_FAILED");
    await this.#query(
      "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ",
      [],
      signal,
    );
    await this.#query(
      "START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY",
      [],
      signal,
    );
    this.#active = true;
    for (const table of tables) {
      const target = `${quoteIdentifier(this.database)}.${quoteIdentifier(table.name)}`;
      // This ordinary read holds the table's metadata lock until ROLLBACK.
      await this.#query(`SELECT 1 FROM ${target} LIMIT 0`, [], signal);
      const metadata = await this.#metadata(table.name, signal);
      if (table.fingerprint !== exportSchemaFingerprint(metadata))
        throw exportSchemaChanged("locking-table", table.name);
      this.#locked.set(table.name, metadata);
    }
  }
  async *rows(
    table: ExportTable,
    signal?: AbortSignal,
  ): AsyncGenerator<readonly ExportValue[]> {
    if (signal?.aborted) throw fail("CANCELLED");
    const metadata = this.#locked.get(table.name);
    if (
      !this.#active ||
      !metadata ||
      table.fingerprint !== exportSchemaFingerprint(metadata)
    )
      throw exportSchemaChanged("reading-rows", table.name);
    const columns = writable(metadata);
    const projected: string[] = [];
    const checks: string[] = [];
    for (const column of columns) {
      const name = quoteIdentifier(columnName(column));
      const type = String(column.DATA_TYPE);
      if (binary.test(type)) {
        projected.push(name);
        continue;
      }
      if (type.toLowerCase() === "bit") {
        const match = /^bit\(([1-9]\d?)\)$/i.exec(String(column.COLUMN_TYPE));
        const count = Number(match?.[1]);
        if (!match || count > 64) throw fail("UNSUPPORTED_STRUCTURE_ELEMENT");
        projected.push(`LPAD(BIN(CAST(${name} AS UNSIGNED)), ${count}, '0')`);
        continue;
      }
      const text = `CAST(${name} AS CHAR CHARACTER SET utf8mb4)`;
      projected.push(text);
      if (
        column.CHARACTER_SET_NAME !== null &&
        column.CHARACTER_SET_NAME !== undefined
      ) {
        const charset = column.CHARACTER_SET_NAME;
        if (typeof charset !== "string" || !/^[A-Za-z0-9_]+$/.test(charset))
          throw fail("UNSUPPORTED_STRUCTURE_ELEMENT");
        checks.push(
          `CAST(${name} AS BINARY) <=> CAST(CONVERT(${text} USING ${charset}) AS BINARY)`,
        );
      }
    }
    if (!projected.length) throw fail("UNSUPPORTED_STRUCTURE_ELEMENT");
    const target = `${quoteIdentifier(this.database)}.${quoteIdentifier(table.name)}`;
    const sql = `SELECT ${[...projected, ...checks].join(", ")} FROM ${target}`;
    const stream = this.connection
      .query({ sql, rowsAsArray: true })
      .stream({ highWaterMark: 1 });
    const abort = () => {
      stream.destroy(fail("CANCELLED"));
      this.connection.destroy();
    };
    signal?.addEventListener("abort", abort, { once: true });
    let completed = false;
    try {
      if (signal?.aborted) abort();
      for await (const row of stream) {
        if (
          !Array.isArray(row) ||
          row.length !== projected.length + checks.length
        )
          throw fail("VALUE_CONVERSION_ERROR");
        if (row.slice(projected.length).some((value) => Number(value) !== 1))
          throw fail("VALUE_CONVERSION_ERROR");
        const values = row.slice(0, projected.length);
        if (
          values.some(
            (value, i) =>
              value !== null &&
              (binary.test(String(columns[i]?.DATA_TYPE))
                ? !Buffer.isBuffer(value)
                : typeof value !== "string"),
          )
        )
          throw fail("VALUE_CONVERSION_ERROR");
        yield values;
      }
      if (signal?.aborted) throw fail("CANCELLED");
      const warnings = await this.#query("SHOW WARNINGS", [], signal);
      if (warnings.some((row) => row.Level !== "Note"))
        throw fail("VALUE_CONVERSION_ERROR");
      completed = true;
    } catch (error) {
      if (signal?.aborted) throw fail("CANCELLED");
      if (error instanceof CbrfError) throw error;
      throw fail("EXPORT_MYSQL_READ_FAILED");
    } finally {
      signal?.removeEventListener("abort", abort);
      // A caller which stops consuming cannot leave a streaming SQL command open.
      if (!completed) this.connection.destroy();
    }
  }
  async finish(signal?: AbortSignal): Promise<void> {
    if (!this.#active) throw fail("EXPORT_MYSQL_READ_FAILED");
    await this.#query("ROLLBACK", [], signal);
    this.#active = false;
    this.#locked.clear();
  }
  async close(): Promise<void> {
    if (!this.#open) return;
    this.#open = false;
    this.#locked.clear();
    if (this.#active) this.connection.destroy();
    this.#active = false;
    await this.adapter.close();
  }
}
