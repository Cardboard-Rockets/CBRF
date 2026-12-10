import { randomUUID } from "node:crypto";
import { duplicatePredicate, readUniqueKeys } from "./duplicate-keys.js";
import type { ImportRowResult } from "./executor.js";
import { dependencyCast, metadataDefinition } from "./dependency-mysql.js";
import { MySQLExportSession } from "./export-mysql.js";
import type { Definition } from "./parser.js";
import type { DdlNode } from "./ddl.js";
import type { SqlPlanningContext } from "./planner-sql-objects.js";
import {
  isCompiledSqlObject,
  type CompiledSqlObject,
} from "./sql-object-compiler.js";
import {
  listSqlObjects,
  readSqlObject,
  type AvailableSqlObject,
  type SqlObjectReference,
  type SqlObjectMetadataResult,
} from "./mysql-object-metadata.js";
import type { PlannedTable, PlannedRecord } from "./planner.js";
import { generateCreateTable } from "./ddl-generator.js";
import mysql, {
  type Connection,
  type ConnectionOptions,
  type RowDataPacket,
  type ResultSetHeader,
} from "mysql2";
import { TLSSocket, checkServerIdentity } from "node:tls";
import { CbrfError, pointSpan } from "./model.js";
import type {
  TableMetadata,
  MetadataRow,
  ServerSettings,
} from "./mysql-schema.js";
export interface MySQLOptions {
  host?: string;
  port?: number;
  socketPath?: string;
  user: string;
  password?: string;
  database: string;
  allowLocalPlaintext?: boolean;
  tls?: { ca?: string; cert?: string; key?: string; serverName?: string };
}
const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
function failure(code: string): CbrfError {
  return new CbrfError(code, origin, "semantic");
}
function terminate(connection: Connection): void {
  connection.destroy();
  // mysql2.destroy() only ends the writable side; cancel must also release a stalled socket.
  const transport = connection as unknown as { stream: { destroy(): void } };
  transport.stream.destroy();
}
export function quoteIdentifier(name: string): string {
  if (
    !name ||
    name.includes("\0") ||
    [...name].some((c) => c.codePointAt(0)! > 0xffff)
  )
    throw failure("INVALID_IDENTIFIER");
  return "`" + name.replace(/`/g, "``") + "`";
}
export function supportedMySQL(version: string): boolean {
  return (
    /^(?:8\.(?:0|4)|9\.\d+)\.\d+(?:\.\d+)?(?:[-+][\w.+-]+)?$/.test(version) &&
    !/mariadb|tidb|percona/i.test(version)
  );
}
export function connectionOptions(options: MySQLOptions): ConnectionOptions {
  const host = options.host ?? "localhost";
  const local =
    Boolean(options.socketPath) ||
    ["localhost", "127.0.0.1", "::1"].includes(host);
  if (options.allowLocalPlaintext && (!local || options.tls))
    throw failure("TLS_ERROR");
  return {
    host,
    port: options.port ?? 3306,
    user: options.user,
    password: options.password ?? "",
    ...(options.socketPath ? { socketPath: options.socketPath } : {}),
    connectTimeout: 10000,
    multipleStatements: false,
    debug: false,
    trace: false,
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    jsonStrings: true,
    decimalNumbers: false,
    ...(options.allowLocalPlaintext
      ? {}
      : {
          ssl: {
            rejectUnauthorized: true,
            verifyIdentity: false,
            minVersion: "TLSv1.2",
            ...(options.tls?.ca ? { ca: options.tls.ca } : {}),
            ...(options.tls?.cert ? { cert: options.tls.cert } : {}),
            ...(options.tls?.key ? { key: options.tls.key } : {}),
          },
        }),
  };
}
/** Identity is checked before mysql2 invokes its authentication continuation, also for IP hosts. */
function identityGuard(connection: Connection, hostname: string): void {
  const transport = connection as unknown as {
    startTLS: (callback: (error?: Error) => void) => void;
    stream: unknown;
  };
  const startTLS = transport.startTLS.bind(connection);
  transport.startTLS = (callback) =>
    startTLS((error) => {
      if (error) {
        callback(error);
        return;
      }
      if (!(transport.stream instanceof TLSSocket)) {
        callback(new Error("TLS transport unavailable"));
        return;
      }
      const mismatch = checkServerIdentity(
        hostname,
        transport.stream.getPeerCertificate(true),
      );
      callback(mismatch);
    });
}
export class MySQLAdapter {
  readonly server: ServerSettings;
  readonly database: string;
  #connection: Connection;
  #closed = false;
  private constructor(
    connection: Connection,
    database: string,
    server: ServerSettings,
  ) {
    this.#connection = connection;
    this.database = database;
    this.server = server;
  }
  static async connect(
    options: MySQLOptions,
    signal?: AbortSignal,
  ): Promise<MySQLAdapter> {
    if (signal?.aborted) throw failure("CANCELLED");
    const config = connectionOptions(options);
    let connection: Connection | undefined;
    try {
      connection = mysql.createConnection(config);
      if (config.ssl)
        identityGuard(
          connection,
          options.tls?.serverName ?? options.host ?? "localhost",
        );
      const raw = connection;
      await new Promise<void>((resolve, reject) => {
        const abort = () => {
          terminate(raw);
          reject(failure("CANCELLED"));
        };
        signal?.addEventListener("abort", abort, { once: true });
        raw.connect((error) => {
          signal?.removeEventListener("abort", abort);
          if (error)
            reject(
              failure(
                error.errno === 1049
                  ? "DATABASE_NOT_FOUND"
                  : config.ssl
                    ? "TLS_ERROR"
                    : "MYSQL_CONNECTION_ERROR",
              ),
            );
          else resolve();
        });
        if (signal?.aborted) abort();
      });
      const provisional = new MySQLAdapter(connection, options.database, {
        version: "",
        lowerCaseTableNames: 0,
        sqlMode: "",
        charset: "",
        collation: "",
      });
      const settings = (
        await provisional.#rows(
          "SELECT VERSION() AS version, @@lower_case_table_names AS lowerCaseTableNames, @@sql_mode AS sqlMode, @@character_set_server AS charset, @@collation_server AS collation",
          [],
          signal,
        )
      )[0]!;
      if (!supportedMySQL(String(settings.version)))
        throw failure("UNSUPPORTED_MYSQL_VERSION");
      const server: ServerSettings = {
        version: String(settings.version),
        lowerCaseTableNames: Number(settings.lowerCaseTableNames),
        sqlMode: String(settings.sqlMode),
        charset: String(settings.charset),
        collation: String(settings.collation),
      };
      const adapter = new MySQLAdapter(connection, options.database, server);
      const schemas = await adapter.#rows(
        server.lowerCaseTableNames === 0
          ? "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE BINARY SCHEMA_NAME = BINARY ?"
          : "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE LOWER(SCHEMA_NAME) = LOWER(?)",
        [options.database],
        signal,
      );
      if (!schemas.length) throw failure("DATABASE_NOT_FOUND");
      return new MySQLAdapter(
        connection,
        String(schemas[0]!.SCHEMA_NAME),
        server,
      );
    } catch (error) {
      if (connection) terminate(connection);
      if (error instanceof CbrfError) throw error;
      throw failure(config.ssl ? "TLS_ERROR" : "MYSQL_CONNECTION_ERROR");
    }
  }
  async listDatabases(signal?: AbortSignal): Promise<string[]> {
    const rows = await this.#rows(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME",
      [],
      signal,
    );
    return rows.map(({ SCHEMA_NAME }) => String(SCHEMA_NAME));
  }

  static async openExportSession(
    options: MySQLOptions,
    signal?: AbortSignal,
  ): Promise<MySQLExportSession> {
    const adapter = await MySQLAdapter.connect(options, signal);
    const session = new MySQLExportSession(adapter, adapter.#connection);
    try {
      await session.initialize(signal);
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }

  static async openImportSession(
    options: MySQLOptions,
    signal?: AbortSignal,
  ): Promise<MySQLImportSession> {
    const adapter = await MySQLAdapter.connect(options, signal);
    const session = new MySQLImportSession(
      adapter,
      adapter.#connection,
      options,
    );
    try {
      if (signal?.aborted) throw failure("CANCELLED");
      await session.initialize();
      if (signal?.aborted) throw failure("CANCELLED");
      return session;
    } catch (error) {
      await session.close();
      throw error;
    }
  }
  async #rows(
    sql: string,
    parameters: string[],
    signal?: AbortSignal,
    conversion = false,
    showObject = false,
  ): Promise<MetadataRow[]> {
    if (this.#closed) throw failure("MYSQL_CONNECTION_ERROR");
    if (signal?.aborted) throw failure("CANCELLED");
    let rejectAbort: ((reason: CbrfError) => void) | undefined;
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const abort = () => {
      this.#closed = true;
      terminate(this.#connection);
      rejectAbort!(failure("CANCELLED"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const [rows] = await Promise.race([
        sql === "SHOW WARNINGS" || showObject
          ? this.#connection.promise().query<RowDataPacket[]>(sql)
          : this.#connection
              .promise()
              .execute<RowDataPacket[]>(sql, parameters),
        cancelled,
      ]);
      if (signal?.aborted) throw failure("CANCELLED");
      return rows.map((row) => {
        const safe: MetadataRow = {};
        for (const [key, value] of Object.entries(row) as [string, unknown][]) {
          if (
            value !== null &&
            typeof value !== "string" &&
            typeof value !== "number"
          )
            throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
          safe[key] = value;
        }
        return safe;
      });
    } catch (error) {
      if (signal?.aborted) throw failure("CANCELLED");
      if (error instanceof CbrfError) throw error;
      if (
        showObject &&
        typeof error === "object" &&
        error !== null &&
        "errno" in error &&
        [1142, 1227, 1305, 1356, 1360, 1370].includes(Number(error.errno))
      )
        throw failure("MYSQL_OBJECT_DEFINITION_UNAVAILABLE");
      if (
        conversion &&
        typeof error === "object" &&
        error !== null &&
        "errno" in error &&
        [1264, 1265, 1292, 1300, 1366, 3854, 3988].includes(Number(error.errno))
      )
        throw failure("VALUE_CONVERSION_ERROR");
      throw failure("MYSQL_METADATA_ERROR");
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  async checkSqlCreationContext(
    charset: string,
    collation: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const rows = await this.#rows(
      "SELECT COLLATION_NAME FROM INFORMATION_SCHEMA.COLLATIONS WHERE BINARY CHARACTER_SET_NAME = BINARY ? AND BINARY COLLATION_NAME = BINARY ?",
      [charset, collation],
      signal,
    );
    return rows.length === 1;
  }
  async sqlPlanningContext(signal?: AbortSignal): Promise<SqlPlanningContext> {
    const [context] = await this.#rows(
      "SELECT CURRENT_USER() AS account, DEFAULT_COLLATION_NAME AS databaseCollation, @@character_set_client AS characterSetClient, @@collation_connection AS collationConnection FROM information_schema.SCHEMATA WHERE BINARY SCHEMA_NAME = BINARY ?",
      [this.database],
      signal,
    );
    const account = String(context?.account ?? "");
    const split = account.lastIndexOf("@");
    if (split < 0) throw failure("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE");
    const accountLiteral = (part: string) =>
      "'" + part.replaceAll("'", "''") + "'";
    const grantee =
      accountLiteral(account.slice(0, split)) +
      "@" +
      accountLiteral(account.slice(split + 1));
    const grants = await this.#rows(
      "SELECT 'global' AS grantScope, PRIVILEGE_TYPE AS privilege FROM INFORMATION_SCHEMA.USER_PRIVILEGES WHERE BINARY GRANTEE = BINARY ? " +
        "UNION ALL SELECT 'schema', PRIVILEGE_TYPE FROM INFORMATION_SCHEMA.SCHEMA_PRIVILEGES WHERE BINARY GRANTEE = BINARY ? AND BINARY TABLE_SCHEMA = BINARY ?",
      [grantee, grantee, this.database],
      signal,
    );
    const extract = (scope: string) =>
      grants
        .filter((row) => row.grantScope === scope)
        .map((row) => String(row.privilege))
        .sort();
    return {
      account,
      serverVersion: this.server.version,
      databaseCollation: String(context?.databaseCollation ?? ""),
      characterSetClient: String(context?.characterSetClient ?? ""),
      collationConnection: String(context?.collationConnection ?? ""),
      // The import session adds safety modes for row DML after connection.
      // Objects without explicit SQL_MODE use the original target context,
      // identical to dry-run, not those executor-only overrides.
      sqlMode: this.server.sqlMode,
      globalPrivileges: extract("global"),
      schemaPrivileges: extract("schema"),
    };
  }
  async listSqlObjects(signal?: AbortSignal): Promise<SqlObjectReference[]> {
    return listSqlObjects(
      (sql, values, activeSignal) => this.#rows(sql, values, activeSignal),
      this.database,
      signal,
    );
  }
  async sqlObject(
    object: SqlObjectReference,
    signal?: AbortSignal,
  ): Promise<SqlObjectMetadataResult> {
    return readSqlObject(
      (sql, values, activeSignal, showObject) =>
        this.#rows(sql, values, activeSignal, false, showObject),
      this.database,
      this.server,
      object,
      signal,
    );
  }
  async checkDatabase(signal?: AbortSignal): Promise<boolean> {
    const rows = await this.#rows(
      "SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE BINARY SCHEMA_NAME = BINARY ?",
      [this.database],
      signal,
    );
    return rows.length === 1;
  }
  async table(
    name: string,
    signal?: AbortSignal,
  ): Promise<TableMetadata | undefined> {
    quoteIdentifier(name);
    const matching =
      this.server.lowerCaseTableNames === 0
        ? "BINARY t.TABLE_NAME = BINARY ?"
        : "LOWER(t.TABLE_NAME) = LOWER(?)";
    const tables = await this.#rows(
      `SELECT t.*, c.CHARACTER_SET_NAME, s.DEFAULT_CHARACTER_SET_NAME AS DATABASE_CHARACTER_SET, s.DEFAULT_COLLATION_NAME AS DATABASE_COLLATION, cs.DEFAULT_COLLATE_NAME AS CHARACTER_SET_DEFAULT_COLLATION FROM information_schema.TABLES t LEFT JOIN information_schema.COLLATION_CHARACTER_SET_APPLICABILITY c ON c.COLLATION_NAME=t.TABLE_COLLATION LEFT JOIN information_schema.CHARACTER_SETS cs ON cs.CHARACTER_SET_NAME=c.CHARACTER_SET_NAME JOIN information_schema.SCHEMATA s ON s.SCHEMA_NAME=t.TABLE_SCHEMA WHERE BINARY t.TABLE_SCHEMA = BINARY ? AND ${matching}`,
      [this.database, name],
      signal,
    );
    if (!tables.length) return undefined;
    const table = tables[0]!;
    const actual = String(table.TABLE_NAME);
    const params = [this.database, actual];
    const columns = await this.#rows(
      "SELECT c.*, cs.DEFAULT_COLLATE_NAME AS CHARACTER_SET_DEFAULT_COLLATION FROM information_schema.COLUMNS c LEFT JOIN information_schema.CHARACTER_SETS cs ON cs.CHARACTER_SET_NAME=c.CHARACTER_SET_NAME WHERE BINARY c.TABLE_SCHEMA = BINARY ? AND BINARY c.TABLE_NAME = BINARY ? ORDER BY c.ORDINAL_POSITION",
      params,
      signal,
    );
    const indexes = await this.#rows(
      "SELECT * FROM information_schema.STATISTICS WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ? ORDER BY INDEX_NAME,SEQ_IN_INDEX",
      params,
      signal,
    );
    const foreignKeys = await this.#rows(
      "SELECT k.*, r.UPDATE_RULE, r.DELETE_RULE FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME WHERE BINARY k.TABLE_SCHEMA = BINARY ? AND BINARY k.TABLE_NAME = BINARY ? ORDER BY k.CONSTRAINT_NAME,k.ORDINAL_POSITION",
      params,
      signal,
    );
    const checks = await this.#rows(
      "SELECT t.CONSTRAINT_NAME,t.ENFORCED,c.CHECK_CLAUSE FROM information_schema.TABLE_CONSTRAINTS t JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA=t.CONSTRAINT_SCHEMA AND c.CONSTRAINT_NAME=t.CONSTRAINT_NAME WHERE BINARY t.TABLE_SCHEMA = BINARY ? AND BINARY t.TABLE_NAME = BINARY ? AND t.CONSTRAINT_TYPE='CHECK'",
      params,
      signal,
    );
    const partitions = await this.#rows(
      "SELECT * FROM information_schema.PARTITIONS WHERE BINARY TABLE_SCHEMA = BINARY ? AND BINARY TABLE_NAME = BINARY ?",
      params,
      signal,
    );
    const create = await this.#rows(
      `SHOW CREATE TABLE ${quoteIdentifier(this.database)}.${quoteIdentifier(actual)}`,
      [],
      signal,
    );
    return {
      database: this.database,
      name: actual,
      server: this.server,
      table,
      columns,
      indexes,
      foreignKeys,
      checks,
      partitions,
      createStatement: String(create[0]?.["Create Table"] ?? ""),
    };
  }
  #dependencyTables = new Map<string, TableMetadata | undefined>();
  async dependencyDefinition(
    name: string,
    signal?: AbortSignal,
  ): Promise<Definition | undefined> {
    const metadata = await this.#dependencyTable(name, signal);
    return metadata ? metadataDefinition(metadata) : undefined;
  }
  async #dependencyTable(
    name: string,
    signal?: AbortSignal,
  ): Promise<TableMetadata | undefined> {
    if (!this.#dependencyTables.has(name))
      this.#dependencyTables.set(name, await this.table(name, signal));
    return this.#dependencyTables.get(name);
  }
  async dependencyKey(
    table: string,
    columns: string[],
    values: (string | null)[],
    signal?: AbortSignal,
    definition?: Definition,
  ): Promise<string | null> {
    if (values.some((v) => v === null)) return null;
    if (!columns.length || columns.length !== values.length)
      throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
    const metadata = await this.#dependencyTable(table, signal);
    const model = metadata ? metadataDefinition(metadata) : definition;
    if (!model) throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
    const defaults = (
      await this.#rows(
        "SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE BINARY SCHEMA_NAME = BINARY ?",
        [this.database],
        signal,
      )
    )[0]!;
    const parts: string[] = [],
      parameters: string[] = [];
    const option = (name: "charset" | "collation") =>
      model.elements.find(
        (e): e is Extract<DdlNode, { kind: "table-option" }> =>
          e.kind === "table-option" && e.option === name,
      )?.value;
    for (let i = 0; i < columns.length; i++) {
      const column = model.elements.find(
        (e): e is Extract<DdlNode, { kind: "column" }> =>
          e.kind === "column" &&
          e.name.toLowerCase() === columns[i]!.toLowerCase(),
      );
      if (!column) throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
      const type = column.type;
      if (
        [
          "CHAR",
          "VARCHAR",
          "TINYTEXT",
          "TEXT",
          "MEDIUMTEXT",
          "LONGTEXT",
          "ENUM",
          "SET",
        ].includes(type.name)
      ) {
        const attribute = (name: "charset" | "collation") =>
          column.attributes.find((a) => a.kind === name);
        const ca = attribute("charset"),
          co = attribute("collation");
        let charset =
          ca && "value" in ca
            ? String(ca.value)
            : (option("charset") ?? String(defaults.charset));
        let collation =
          co && "value" in co ? String(co.value) : option("collation");
        if (collation && !ca && !option("charset"))
          charset = String(
            (
              await this.#rows(
                "SELECT CHARACTER_SET_NAME AS charset FROM information_schema.COLLATIONS WHERE COLLATION_NAME = ?",
                [collation],
                signal,
              )
            )[0]?.charset ?? "",
          );
        if (!collation) {
          collation =
            charset === defaults.charset
              ? String(defaults.collation)
              : String(
                  (
                    await this.#rows(
                      "SELECT DEFAULT_COLLATE_NAME AS collation FROM information_schema.CHARACTER_SETS WHERE CHARACTER_SET_NAME = ?",
                      [charset],
                      signal,
                    )
                  )[0]?.collation ?? "",
                );
        }
        if (
          !/^[a-zA-Z0-9_]+$/.test(charset) ||
          !/^[a-zA-Z0-9_]+$/.test(collation)
        )
          throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
        const settings = await this.#rows(
          "SELECT PAD_ATTRIBUTE, CHARACTER_SET_NAME FROM information_schema.COLLATIONS WHERE COLLATION_NAME = ?",
          [collation],
          signal,
        );
        if (settings[0]?.CHARACTER_SET_NAME !== charset)
          throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
        const expression = `CONVERT(? USING ${charset}) COLLATE ${collation}`;
        parts.push(
          `HEX(WEIGHT_STRING(${settings[0]?.PAD_ATTRIBUTE === "PAD SPACE" ? `RTRIM(${expression})` : expression})) AS k${i}`,
        );
        parameters.push(values[i]!);
      } else if (
        [
          "BINARY",
          "VARBINARY",
          "TINYBLOB",
          "BLOB",
          "MEDIUMBLOB",
          "LONGBLOB",
        ].includes(type.name)
      ) {
        const length = type.parameters[0];
        if (length && !/^\d+$/.test(length))
          throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
        parts.push(
          type.name === "BINARY"
            ? `HEX(CAST(FROM_BASE64(?) AS BINARY(${length ?? "1"}))) AS k${i}`
            : `HEX(FROM_BASE64(?)) AS k${i}`,
        );
        parameters.push(values[i]!);
      } else {
        const input = type.name === "BIT" ? "CONV(?,2,10)" : "?";
        parts.push(
          `CAST(CAST(${input} AS ${dependencyCast(type)}) AS CHAR) AS k${i}`,
        );
        parameters.push(values[i]!);
      }
    }
    const row = (
      await this.#rows(`SELECT ${parts.join(",")}`, parameters, signal)
    )[0]!;
    const warnings = await this.#rows("SHOW WARNINGS", [], signal);
    if (warnings.some((row) => Number(row.Code) !== 1287))
      throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
    if (Object.values(row).some((v) => v === null))
      throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
    return JSON.stringify(parts.map((_, i) => String(row[`k${i}`])));
  }
  /** Read-only charset and ENUM/SET validation; literals remain bound parameters. */
  async validatePlannedValue(
    table: string,
    name: string,
    value: string,
    definition: Definition,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const column = definition.elements.find(
      (e): e is Extract<DdlNode, { kind: "column" }> =>
        e.kind === "column" && e.name.toLowerCase() === name.toLowerCase(),
    );
    if (!column) throw failure("COLUMN_NOT_FOUND");
    if (
      ![
        "CHAR",
        "VARCHAR",
        "TINYTEXT",
        "TEXT",
        "MEDIUMTEXT",
        "LONGTEXT",
        "ENUM",
        "SET",
      ].includes(column.type.name)
    )
      return true;
    const metadata = await this.#dependencyTable(table, signal);
    const actual = metadata?.columns.find(
      (c) => String(c.COLUMN_NAME).toLowerCase() === name.toLowerCase(),
    );
    const attr = column.attributes.find((a) => a.kind === "charset");
    const opt = definition.elements.find(
      (e) => e.kind === "table-option" && e.option === "charset",
    );
    let charset = actual?.CHARACTER_SET_NAME
      ? String(actual.CHARACTER_SET_NAME)
      : attr && "value" in attr
        ? String(attr.value)
        : opt && "value" in opt
          ? opt.value
          : undefined;
    if (!charset) {
      const co = column.attributes.find((a) => a.kind === "collation");
      const tableCo = definition.elements.find(
        (e) => e.kind === "table-option" && e.option === "collation",
      );
      const collation =
        co && "value" in co
          ? String(co.value)
          : tableCo && "value" in tableCo
            ? tableCo.value
            : undefined;
      if (collation)
        charset = String(
          (
            await this.#rows(
              "SELECT CHARACTER_SET_NAME AS charset FROM information_schema.COLLATIONS WHERE COLLATION_NAME = ?",
              [collation],
              signal,
            )
          )[0]?.charset ?? "",
        );
    }
    if (!charset)
      charset = String(
        (
          await this.#rows(
            "SELECT DEFAULT_CHARACTER_SET_NAME AS charset FROM information_schema.SCHEMATA WHERE BINARY SCHEMA_NAME = BINARY ?",
            [this.database],
            signal,
          )
        )[0]?.charset ?? "",
      );
    if (!/^[a-zA-Z0-9_]+$/.test(charset))
      throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
    let row: MetadataRow;
    try {
      row = (
        await this.#rows(
          `SELECT HEX(CONVERT(CONVERT(? USING ${charset}) USING utf8mb4)) AS restored, OCTET_LENGTH(CONVERT(? USING ${charset})) AS bytes`,
          [value, value],
          signal,
          true,
        )
      )[0]!;
    } catch (error) {
      if (
        error instanceof CbrfError &&
        error.diagnostic.code === "VALUE_CONVERSION_ERROR"
      )
        return false;
      throw error;
    }
    if (
      (await this.#rows("SHOW WARNINGS", [], signal)).length ||
      String(row.restored) !==
        Buffer.from(value, "utf8").toString("hex").toUpperCase()
    )
      return false;
    const limit: Record<string, number> = {
      TINYTEXT: 255,
      TEXT: 65535,
      MEDIUMTEXT: 16777215,
      LONGTEXT: 4294967295,
    };
    if (
      limit[column.type.name] !== undefined &&
      Number(row.bytes) > limit[column.type.name]!
    )
      return false;
    if (column.type.name === "ENUM" || column.type.name === "SET") {
      const parts =
        column.type.name === "SET"
          ? value === ""
            ? []
            : value.split(",")
          : [value];
      for (const part of parts) {
        const token = await this.dependencyKey(
          table,
          [name],
          [part],
          signal,
          definition,
        );
        let matched = false;
        for (const member of column.type.parameters)
          if (
            token ===
            (await this.dependencyKey(
              table,
              [name],
              [member],
              signal,
              definition,
            ))
          ) {
            matched = true;
            break;
          }
        if (!matched) return false;
      }
    }
    return true;
  }
  async parentExists(
    table: string,
    columns: string[],
    values: (string | null)[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (values.some((v) => v === null)) return true;
    const metadata = await this.#dependencyTable(table, signal);
    if (!metadata) return false;
    if (!columns.length || columns.length !== values.length)
      throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
    const predicates: string[] = [];
    for (const name of columns) {
      const column = metadata.columns.find(
        (c) => String(c.COLUMN_NAME).toLowerCase() === name.toLowerCase(),
      );
      if (!column) throw failure("UNSUPPORTED_STRUCTURE_ELEMENT");
      const type = String(column.DATA_TYPE).toLowerCase();
      const model = metadataDefinition(metadata).elements.find(
        (e): e is Extract<DdlNode, { kind: "column" }> =>
          e.kind === "column" && e.name === column.COLUMN_NAME,
      )!;
      const parameter =
        type === "binary"
          ? `CAST(FROM_BASE64(?) AS BINARY(${model.type.parameters[0] ?? "1"}))`
          : /binary|blob/.test(type)
            ? "FROM_BASE64(?)"
            : type === "bit"
              ? "CAST(CONV(?,2,10) AS UNSIGNED)"
              : [
                    "char",
                    "varchar",
                    "tinytext",
                    "text",
                    "mediumtext",
                    "longtext",
                    "enum",
                    "set",
                  ].includes(type)
                ? "?"
                : `CAST(? AS ${dependencyCast(model.type)})`;
      predicates.push(
        `${quoteIdentifier(String(column.COLUMN_NAME))} = ${parameter}`,
      );
    }
    return (
      (
        await this.#rows(
          `SELECT 1 AS found FROM ${quoteIdentifier(this.database)}.${quoteIdentifier(metadata.name)} WHERE ${predicates.join(" AND ")} LIMIT 1`,
          values as string[],
          signal,
        )
      ).length > 0
    );
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    try {
      await this.#connection.promise().end();
    } catch {
      terminate(this.#connection);
    }
  }
}

/** Safe failure metadata only; mysql2's raw message/query/values are never retained. */
export class ImportSessionError extends CbrfError {
  readonly connectionLost: boolean;
  readonly serverCode: string | undefined;
  objectCreateStage?: "context" | "create" | "verify";
  constructor(code: string, lost = false, serverCode?: string) {
    super(code, origin, "semantic");
    this.connectionLost = lost;
    this.serverCode = serverCode;
  }
}
const importError = (error: unknown): ImportSessionError => {
  if (error instanceof ImportSessionError) return error;
  const raw = error as { code?: string; fatal?: boolean };
  const lost =
    raw?.fatal === true ||
    [
      "PROTOCOL_CONNECTION_LOST",
      "ECONNRESET",
      "EPIPE",
      "ETIMEDOUT",
      "PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR",
      "PROTOCOL_ENQUEUE_AFTER_QUIT",
    ].includes(raw?.code ?? "");
  const code = raw?.code;
  return new ImportSessionError(
    "IMPORT_QUERY_FAILED",
    lost,
    typeof code === "string" &&
      /^(?:ER|WARN|PROTOCOL)_[A-Z0-9_]{1,72}$/.test(code)
      ? code
      : undefined,
  );
};
const identifierPattern = "(?:`(?:``|[^`])+`|[A-Za-z_][A-Za-z0-9_$]*)";
const decodedIdentifier = (name: string) =>
  name.startsWith("`") ? name.slice(1, -1).replaceAll("``", "`") : name;
/** Deliberately small, provable trigger effects. Routines/dynamic SQL/unknown statements are rejected. */
export function safeTriggerTarget(
  body: string,
  database: string,
): { database: string; table: string } | null | undefined {
  const atom = `(?:NEW\\.${identifierPattern}|NULL|[+-]?[0-9]+(?:\\.[0-9]+)?)`;
  if (
    new RegExp(
      `^\\s*SET\\s+NEW\\.${identifierPattern}\\s*=\\s*${atom}\\s*;?\\s*$`,
      "i",
    ).test(body)
  )
    return null;
  const insert = new RegExp(
    `^\\s*INSERT\\s+INTO\\s+(${identifierPattern})(?:\\.(${identifierPattern}))?\\s*\\(\\s*${identifierPattern}(?:\\s*,\\s*${identifierPattern})*\\s*\\)\\s*VALUES\\s*\\(\\s*${atom}(?:\\s*,\\s*${atom})*\\s*\\)\\s*;?\\s*$`,
    "i",
  ).exec(body);
  if (!insert) return undefined;
  return {
    database: insert[2] ? decodedIdentifier(insert[1]!) : database,
    table: decodedIdentifier(insert[2] ?? insert[1]!),
  };
}
/** Dedicated import connection; no arbitrary SQL execution capability is exposed. */
export class MySQLImportSession {
  readonly supportsDuplicateModes = true;
  #duplicateLocks = false;
  #triggerEvents = new Map<string, ReadonlySet<string>>();
  readonly adapter: MySQLAdapter;
  #connection: Connection;
  #options: MySQLOptions | undefined;
  #active: { token: number; settled: Promise<unknown> } | undefined;
  #sequence = 0;
  #closed = false;
  #transaction = false;
  #committing = false;
  #cancelRequested = false;
  #safetyTables: { database: string; table: string }[] = [];
  #threadId: number;
  constructor(
    adapter: MySQLAdapter,
    connection: Connection,
    options: MySQLOptions,
  ) {
    this.adapter = adapter;
    this.#connection = connection;
    this.#options = {
      ...options,
      ...(options.tls ? { tls: { ...options.tls } } : {}),
    };
    this.#threadId = connection.threadId;
  }
  static connect(
    options: MySQLOptions,
    signal?: AbortSignal,
  ): Promise<MySQLImportSession> {
    return MySQLAdapter.openImportSession(options, signal);
  }
  async initialize(): Promise<void> {
    const modes = new Set(
      this.adapter.server.sqlMode.split(",").filter(Boolean),
    );
    modes.add("STRICT_ALL_TABLES");
    modes.add("NO_BACKSLASH_ESCAPES");
    await this.#query("SET SESSION sql_mode = ?", [[...modes].join(",")]);
    await this.#query("SET SESSION time_zone = '+00:00'");
    const row = (
      await this.#query<RowDataPacket[]>(
        "SELECT @@foreign_key_checks AS fk, CONNECTION_ID() AS id",
      )
    )[0];
    if (Number(row?.fk) !== 1 || Number(row?.id) !== this.#threadId)
      throw new ImportSessionError("IMPORT_SAFETY_UNCONFIRMED");
  }
  async #query<T = ResultSetHeader>(
    sql: string,
    values: (string | number | Buffer | null)[] = [],
  ): Promise<T> {
    if (this.#closed) throw new ImportSessionError("IMPORT_QUERY_FAILED", true);
    if (this.#cancelRequested && sql !== "ROLLBACK")
      throw new ImportSessionError("CANCELLED");
    if (this.#active) throw new ImportSessionError("IMPORT_SESSION_BUSY");
    const token = ++this.#sequence;
    const work = values.length
      ? this.#connection.promise().execute(sql, values)
      : this.#connection.promise().query(sql);
    const pending = work.then(([result]) => result as T);
    this.#active = { token, settled: pending };
    try {
      return await pending;
    } catch (error) {
      throw importError(error);
    } finally {
      if (this.#active?.token === token) this.#active = undefined;
    }
  }
  /** Inspect every potential changed object, including conservatively traversed cascade targets. */
  async preflight(tables: readonly PlannedTable[]): Promise<void> {
    const pending = tables.map((t) => ({
      database: this.adapter.database,
      table: t.name,
    }));
    const seen = new Set<string>();
    this.#safetyTables = [];
    this.#triggerEvents.clear();
    while (pending.length) {
      const target = pending.shift()!;
      const key = JSON.stringify([target.database, target.table]);
      if (seen.has(key)) continue;
      seen.add(key);
      const rows = await this.#query<RowDataPacket[]>(
        "SELECT ENGINE,TABLE_TYPE FROM information_schema.TABLES WHERE BINARY TABLE_SCHEMA=BINARY ? AND BINARY TABLE_NAME=BINARY ?",
        [target.database, target.table],
      );
      if (!rows.length) {
        const local = tables.find(
          (t) =>
            t.name === target.table &&
            target.database === this.adapter.database &&
            t.status === "missing",
        );
        if (!local) throw new ImportSessionError("IMPORT_SAFETY_UNCONFIRMED");
        continue;
      }
      if (rows[0]!.ENGINE !== "InnoDB" || rows[0]!.TABLE_TYPE !== "BASE TABLE")
        throw new ImportSessionError("IMPORT_SAFETY_UNCONFIRMED");
      this.#safetyTables.push(target);
      const identity = (
        await this.#query<RowDataPacket[]>(
          "SELECT CONCAT(CHAR(39),SUBSTRING_INDEX(CURRENT_USER(),'@',1),CHAR(39),'@',CHAR(39),SUBSTRING_INDEX(CURRENT_USER(),'@',-1),CHAR(39)) AS grantee",
        )
      )[0];
      const privilege = await this.#query<RowDataPacket[]>(
        "SELECT 'global' AS grant_scope FROM information_schema.USER_PRIVILEGES WHERE BINARY GRANTEE=BINARY ? AND PRIVILEGE_TYPE='TRIGGER' UNION ALL SELECT 'schema' AS grant_scope FROM information_schema.SCHEMA_PRIVILEGES WHERE BINARY GRANTEE=BINARY ? AND BINARY TABLE_SCHEMA=BINARY ? AND PRIVILEGE_TYPE='TRIGGER' UNION ALL SELECT 'table' AS grant_scope FROM information_schema.TABLE_PRIVILEGES WHERE BINARY GRANTEE=BINARY ? AND BINARY TABLE_SCHEMA=BINARY ? AND BINARY TABLE_NAME=BINARY ? AND PRIVILEGE_TYPE='TRIGGER'",
        [
          String(identity!.grantee),
          String(identity!.grantee),
          target.database,
          String(identity!.grantee),
          target.database,
          target.table,
        ],
      );
      const specific = privilege.some(
        (row) => row.grant_scope === "schema" || row.grant_scope === "table",
      );
      if (
        !specific &&
        (!privilege.some((row) => row.grant_scope === "global") ||
          !(await this.#completeGlobalGrants()))
      )
        throw new ImportSessionError("IMPORT_SAFETY_UNCONFIRMED");
      const triggers = await this.#query<RowDataPacket[]>(
        "SELECT ACTION_STATEMENT,EVENT_MANIPULATION FROM information_schema.TRIGGERS WHERE BINARY EVENT_OBJECT_SCHEMA=BINARY ? AND BINARY EVENT_OBJECT_TABLE=BINARY ?",
        [target.database, target.table],
      );
      this.#triggerEvents.set(
        key,
        new Set(triggers.map((trigger) => String(trigger.EVENT_MANIPULATION))),
      );
      for (const trigger of triggers) {
        const indirect = safeTriggerTarget(
          String(trigger.ACTION_STATEMENT),
          target.database,
        );
        if (indirect === undefined)
          throw new ImportSessionError("IMPORT_SAFETY_UNCONFIRMED");
        if (indirect) pending.push(indirect);
      }
      const cascades = await this.#query<RowDataPacket[]>(
        "SELECT CONSTRAINT_SCHEMA AS db,TABLE_NAME AS tbl FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE BINARY UNIQUE_CONSTRAINT_SCHEMA=BINARY ? AND BINARY REFERENCED_TABLE_NAME=BINARY ? AND (UPDATE_RULE IN ('CASCADE','SET NULL') OR DELETE_RULE IN ('CASCADE','SET NULL'))",
        [target.database, target.table],
      );
      for (const row of cascades)
        pending.push({ database: String(row.db), table: String(row.tbl) });
    }
  }
  async createTable(definition: Definition): Promise<void> {
    if (this.#transaction)
      throw new ImportSessionError("IMPORT_DDL_IN_TRANSACTION");
    await this.#query(generateCreateTable(this.adapter.database, definition));
  }
  async createSqlObject(
    compiled: CompiledSqlObject,
  ): Promise<AvailableSqlObject> {
    if (!isCompiledSqlObject(compiled))
      throw new ImportSessionError("INVALID_IMPORT_PLAN");
    if (this.#transaction)
      throw new ImportSessionError("IMPORT_DDL_IN_TRANSACTION");
    // The adapter deliberately connects without a default schema. Set the
    // canonical target on this dedicated session for CREATE and local references.
    await this.#query(`USE ${quoteIdentifier(this.adapter.database)}`);
    const [context] = await this.#query<RowDataPacket[]>(
      "SELECT DATABASE() AS selected, @@sql_mode AS sqlMode, @@character_set_client AS clientCharset, @@collation_connection AS connectionCollation, @@collation_database AS databaseCollation",
    );
    if (
      !context ||
      context.selected !== this.adapter.database ||
      context.databaseCollation !== compiled.databaseCollation
    )
      throw new ImportSessionError("CBRF_V2_OBJECT_INCOMPATIBLE");
    const previous = {
      sql_mode: String(context.sqlMode),
      character_set_client: String(context.clientCharset),
      collation_connection: String(context.connectionCollation),
    };
    const next = {
      sql_mode: compiled.sqlMode,
      character_set_client: compiled.characterSetClient,
      collation_connection: compiled.collationConnection,
    };
    const names = Object.keys(previous) as (keyof typeof previous)[];
    // SET's character-set variables need literal names; never serialize arbitrary
    // file text into SET, and avoid reassigning already-correct connection state.
    if (
      ![previous, next].every((values) =>
        names.every((name) =>
          (name === "sql_mode" ? /^[A-Za-z0-9_,]*$/ : /^[A-Za-z0-9_]+$/).test(
            values[name],
          ),
        ),
      ) ||
      (previous.character_set_client !== next.character_set_client &&
        !/^\p{ASCII}*$/u.test(compiled.sql))
    )
      throw new ImportSessionError("CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE");
    const changed = names.filter((name) => previous[name] !== next[name]);
    const apply = async (values: typeof next) => {
      for (const name of changed)
        await this.#query(`SET SESSION ${name} = '${values[name]}'`);
    };
    let submitted = false;
    let acknowledged = false;
    try {
      await apply(next);
      submitted = true;
      await this.#query(compiled.sql);
      acknowledged = true;
      const verified = await this.adapter.sqlObject(compiled.ref);
      const normalize = (mode: string) => mode.split(",").sort().join(",");
      if (
        verified.status !== "available" ||
        verified.context.characterSetClient !== compiled.characterSetClient ||
        verified.context.collationConnection !== compiled.collationConnection ||
        (compiled.algorithm !== undefined &&
          verified.definition.algorithm !== compiled.algorithm) ||
        (compiled.security !== undefined &&
          verified.definition.security !== compiled.security) ||
        (compiled.actionOrder !== undefined &&
          verified.context.actionOrder !== compiled.actionOrder) ||
        (compiled.ref.kind !== "view" &&
          (normalize(verified.context.sqlMode ?? "") !==
            normalize(compiled.sqlMode) ||
            verified.context.databaseCollation !==
              compiled.databaseCollation)) ||
        (compiled.definerUser !== undefined &&
          (verified.definition.definerUser !== compiled.definerUser ||
            verified.definition.definerHost !== compiled.definerHost))
      )
        throw new ImportSessionError("CBRF_V2_CREATE_UNCERTAIN");
      return verified;
    } catch (error) {
      const classified =
        acknowledged || (submitted && this.#cancelRequested)
          ? new ImportSessionError("CBRF_V2_CREATE_UNCERTAIN")
          : importError(error);
      classified.objectCreateStage = acknowledged
        ? "verify"
        : submitted
          ? "create"
          : "context";
      throw classified;
    } finally {
      try {
        await apply(previous);
      } catch {
        // Never reuse a connection if restoration cannot be proved.
        terminate(this.#connection);
      }
    }
  }
  async begin(
    tables: readonly PlannedTable[],
    duplicateLocks = false,
    forbidActiveTriggers = false,
  ): Promise<void> {
    if (this.#transaction) throw new ImportSessionError("IMPORT_SESSION_BUSY");
    this.#duplicateLocks = duplicateLocks;
    if (duplicateLocks)
      await this.#query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    await this.#query("START TRANSACTION");
    this.#transaction = true;
    await this.preflight(tables);
    // Lock the transitive closure to a fixed point: a trigger may have changed before its first lock.
    const locked = new Set<string>();
    while (true) {
      let added = false;
      for (const target of this.#safetyTables) {
        const key = JSON.stringify([target.database, target.table]);
        if (locked.has(key)) continue;
        await this.#query(
          `SELECT 1 FROM ${quoteIdentifier(target.database)}.${quoteIdentifier(target.table)} LIMIT 0 FOR SHARE`,
        );
        locked.add(key);
        added = true;
      }
      await this.preflight(tables);
      if (
        !added ||
        this.#safetyTables.every((target) =>
          locked.has(JSON.stringify([target.database, target.table])),
        )
      )
        break;
    }
    if (
      forbidActiveTriggers &&
      [...this.#triggerEvents.values()].some(
        (events) => events.has("INSERT") || events.has("UPDATE"),
      )
    )
      throw new ImportSessionError("CBRF_V2_EXISTING_TRIGGERS");
  }
  async insert(
    record: PlannedRecord,
    definition: Definition,
  ): Promise<number | ImportRowResult> {
    if (!this.#transaction || this.#committing)
      throw new ImportSessionError("IMPORT_SESSION_BUSY");
    const { mode, table } = record.selection;
    if (
      (mode !== "strict" &&
        (!this.#duplicateLocks || (mode !== "skip" && mode !== "update"))) ||
      !Array.isArray(record.selection.columns) ||
      !record.selection.columns.length
    )
      throw new ImportSessionError("IMPORT_MODE_UNSUPPORTED");
    const columns = record.selection.columns;
    if (columns.length !== record.values.length)
      throw new ImportSessionError("VALUE_COUNT_MISMATCH");
    const values: (string | number | Buffer | null)[] = [];
    const placeholders = record.values.map((value, i) => {
      if (value.kind === "default") return "DEFAULT";
      if (value.kind === "null") {
        values.push(null);
        return "?";
      }
      if (value.kind !== "string")
        throw new ImportSessionError("VALUE_CONVERSION_ERROR");
      const column = definition.elements.find(
        (e): e is Extract<DdlNode, { kind: "column" }> =>
          e.kind === "column" &&
          e.name.toLowerCase() === columns[i]!.toLowerCase(),
      );
      if (!column) throw new ImportSessionError("COLUMN_NOT_FOUND");
      if (
        /^(BINARY|VARBINARY|TINYBLOB|BLOB|MEDIUMBLOB|LONGBLOB)$/.test(
          column.type.name,
        )
      )
        values.push(Buffer.from(value.value, "base64"));
      else if (column.type.name === "BIT") {
        values.push(BigInt("0b" + value.value).toString());
        return "CAST(? AS UNSIGNED)";
      } else values.push(value.value);
      return "?";
    });
    const insert = async (target: string) => {
      const result = await this.#query<ResultSetHeader>(
        `INSERT INTO ${target} (${columns.map(quoteIdentifier).join(",")}) VALUES (${placeholders.join(",")})`,
        values,
      );
      if (result.warningStatus)
        throw new ImportSessionError("VALUE_CONVERSION_ERROR");
      return result.affectedRows;
    };
    const target = `${quoteIdentifier(this.adapter.database)}.${quoteIdentifier(table)}`;
    try {
      return await insert(target);
    } catch (error) {
      if (
        mode === "strict" ||
        !(error instanceof ImportSessionError) ||
        error.connectionLost
      )
        throw error;
      // The SQL-layer FK implementation can reject the row before InnoDB reports
      // its duplicate. Keep the FK failure explicit and let the executor roll back.
      if (error.serverCode === "ER_NO_REFERENCED_ROW_2")
        throw new ImportSessionError(
          "IMPORT_DUPLICATE_FOREIGN_KEY",
          false,
          error.serverCode,
        );
      if (error.serverCode !== "ER_DUP_ENTRY") throw error;
      return this.#resolveDuplicate(record, columns, target, insert, mode);
    }
  }

  async #resolveDuplicate(
    record: PlannedRecord,
    columns: readonly string[],
    target: string,
    insert: (table: string) => Promise<number>,
    mode: "skip" | "update",
  ): Promise<ImportRowResult> {
    const metadata = await this.adapter.table(record.selection.table);
    const unverified = () =>
      new ImportSessionError("IMPORT_DUPLICATE_UNCONFIRMED");
    if (!metadata) throw unverified();
    const events = this.#triggerEvents.get(
      JSON.stringify([metadata.database, metadata.name]),
    );
    // A duplicate from an INSERT trigger can belong to a different table, and
    // a trigger can change the candidate before the engine evaluates uniqueness.
    if (
      !events ||
      events.has("INSERT") ||
      (mode === "update" && events.has("UPDATE"))
    )
      throw unverified();

    const selected = new Map(
      columns.map((col, i) => [col.toLowerCase(), record.values[i]!]),
    );
    const keys = readUniqueKeys(metadata);
    if (!keys?.length) throw unverified();
    const unstable = new Set<string>();
    const generated = new Set<string>();
    const implicitAuto = new Set<string>();
    for (const col of metadata.columns) {
      if (typeof col.COLUMN_NAME !== "string") throw unverified();
      const name = col.COLUMN_NAME;
      const extra = String(col.EXTRA ?? "");
      const value = selected.get(name.toLowerCase());
      if (col.GENERATION_EXPRESSION) generated.add(name);
      if (
        /auto_increment/i.test(extra) &&
        (!value ||
          value.kind === "null" ||
          value.kind === "default" ||
          (value.kind === "string" &&
            /^[+-]?0+$/.test(value.value) &&
            !this.adapter.server.sqlMode
              .split(",")
              .includes("NO_AUTO_VALUE_ON_ZERO")))
      ) {
        if (value && mode === "update") throw unverified();
        implicitAuto.add(name);
      }
      if (
        (!value || value.kind === "default") &&
        (/DEFAULT_GENERATED/i.test(extra) ||
          /^CURRENT_TIMESTAMP(?:\(\d*\))?$/i.test(
            String(col.COLUMN_DEFAULT ?? ""),
          ))
      )
        unstable.add(name);
    }
    const candidateKeys = keys.filter(
      (key) => !key.parts.some((part) => implicitAuto.has(part.column)),
    );
    const unstableInputs = implicitAuto.size + unstable.size > 0;
    if (
      (unstableInputs &&
        metadata.checks.some((check) => check.ENFORCED !== "NO")) ||
      candidateKeys.some((key) =>
        key.parts.some(
          ({ column }) =>
            unstable.has(column) || (unstableInputs && generated.has(column)),
        ),
      ) ||
      metadata.foreignKeys.some(
        (fk) =>
          typeof fk.COLUMN_NAME !== "string" ||
          unstable.has(fk.COLUMN_NAME) ||
          implicitAuto.has(fk.COLUMN_NAME) ||
          (unstableInputs && generated.has(fk.COLUMN_NAME)),
      )
    )
      throw unverified();
    const predicate = duplicatePredicate(candidateKeys);
    if (!predicate) throw unverified();
    const scratch = `${quoteIdentifier(metadata.database)}.${quoteIdentifier(
      "cbrf_" + randomUUID().replaceAll("-", ""),
    )}`;
    // TEMPORARY DDL does not commit the data transaction. LIKE copies types,
    // checks and indexes, but not foreign keys or triggers. The temporary table
    // is session-private and is also removed when the connection is closed.
    try {
      await this.#query(`CREATE TEMPORARY TABLE ${scratch} LIKE ${target}`);
    } catch (error) {
      if (
        error instanceof ImportSessionError &&
        !error.connectionLost &&
        ["ER_DBACCESS_DENIED_ERROR", "ER_TABLEACCESS_DENIED_ERROR"].includes(
          error.serverCode ?? "",
        )
      )
        throw new ImportSessionError("IMPORT_DUPLICATE_TEMP_REQUIRED");
      throw error;
    }
    await insert(scratch);
    const matches = await this.#query<RowDataPacket[]>(
      `SELECT 1 FROM ${target} target JOIN ${scratch} candidate ON (${predicate}) LIMIT 2 FOR UPDATE OF target`,
    );
    if (!matches.length) throw unverified();
    if (mode === "update" && matches.length !== 1)
      throw new ImportSessionError("IMPORT_DUPLICATE_AMBIGUOUS");
    await this.#checkDuplicateForeignKeys(metadata, scratch);
    if (mode === "skip") {
      await this.#query(`DROP TEMPORARY TABLE ${scratch}`);
      return { kind: "skipped" };
    }

    const actualColumns = new Map(
      metadata.columns.map((col) => [
        String(col.COLUMN_NAME).toLowerCase(),
        col,
      ]),
    );
    const updates = new Map<string, string>();
    for (const name of columns) {
      const col = actualColumns.get(name.toLowerCase());
      if (
        !col ||
        typeof col.COLUMN_NAME !== "string" ||
        col.GENERATION_EXPRESSION
      )
        throw unverified();
      const quoted = quoteIdentifier(col.COLUMN_NAME);
      updates.set(col.COLUMN_NAME, `target.${quoted} = candidate.${quoted}`);
    }
    for (const col of metadata.columns) {
      const name = String(col.COLUMN_NAME);
      if (updates.has(name) || !/on update/i.test(String(col.EXTRA ?? "")))
        continue;
      const quoted = quoteIdentifier(name);
      updates.set(name, `target.${quoted} = target.${quoted}`);
    }

    // Incoming cascades can be invisible to a restricted account. If visibility
    // cannot be attested, only change columns which cannot affect a parent key.
    const potentiallyReferenced = new Set(
      metadata.indexes
        .map((row) => row.COLUMN_NAME)
        .filter((name): name is string => typeof name === "string"),
    );
    const mayChange =
      generated.size > 0
        ? [...updates.keys()]
        : [...updates.keys()].filter((name) => potentiallyReferenced.has(name));
    if (mayChange.length && !(await this.#canSeeCascades())) {
      const unchanged = mayChange.map((name) => {
        const id = quoteIdentifier(name);
        return `BINARY target.${id} <=> BINARY candidate.${id}`;
      });
      const trusted = await this.#query<RowDataPacket[]>(
        `SELECT 1 FROM ${target} target JOIN ${scratch} candidate ON (${predicate}) WHERE ${unchanged.map((part) => "(" + part + ")").join(" AND ")} LIMIT 1 FOR UPDATE OF target`,
      );
      if (!trusted.length) throw unverified();
    }
    const written = await this.#query<ResultSetHeader>(
      `UPDATE ${target} target JOIN ${scratch} candidate ON (${predicate}) SET ${[...updates.values()].join(",")}`,
    );
    if (written.warningStatus || written.affectedRows > 1) throw unverified();
    await this.#query(`DROP TEMPORARY TABLE ${scratch}`);
    return { kind: written.changedRows === 0 ? "unchanged" : "updated" };
  }

  async #checkDuplicateForeignKeys(
    metadata: TableMetadata,
    scratch: string,
  ): Promise<void> {
    const unverified = () =>
      new ImportSessionError("IMPORT_DUPLICATE_UNCONFIRMED");
    const foreign = new Map<string, MetadataRow[]>();
    for (const row of metadata.foreignKeys) {
      if (typeof row.CONSTRAINT_NAME !== "string") throw unverified();
      const rows = foreign.get(row.CONSTRAINT_NAME) ?? [];
      rows.push(row);
      foreign.set(row.CONSTRAINT_NAME, rows);
    }
    for (const rows of foreign.values()) {
      const [reference] = rows;
      const schema = reference?.REFERENCED_TABLE_SCHEMA;
      const table = reference?.REFERENCED_TABLE_NAME;
      if (typeof schema !== "string" || typeof table !== "string")
        throw unverified();
      const nonNull: string[] = [];
      const comparisons: string[] = [];
      for (const row of rows) {
        if (
          row.REFERENCED_TABLE_SCHEMA !== schema ||
          row.REFERENCED_TABLE_NAME !== table ||
          typeof row.COLUMN_NAME !== "string" ||
          typeof row.REFERENCED_COLUMN_NAME !== "string"
        )
          throw unverified();
        const child = `candidate.${quoteIdentifier(row.COLUMN_NAME)}`;
        nonNull.push(`${child} IS NOT NULL`);
        comparisons.push(
          `parent.${quoteIdentifier(row.REFERENCED_COLUMN_NAME)} = ${child}`,
        );
      }
      const needsParent = await this.#query<RowDataPacket[]>(
        `SELECT 1 FROM ${scratch} candidate WHERE ${nonNull.join(" AND ")}`,
      );
      if (!needsParent.length) continue;
      const parent = `${quoteIdentifier(schema)}.${quoteIdentifier(table)}`;
      const present = await this.#query<RowDataPacket[]>(
        `SELECT 1 FROM ${parent} parent JOIN ${scratch} candidate ON ${comparisons.join(" AND ")} LIMIT 1 FOR SHARE OF parent`,
      );
      if (!present.length)
        throw new ImportSessionError(
          "IMPORT_DUPLICATE_FOREIGN_KEY",
          false,
          "ER_NO_REFERENCED_ROW_2",
        );
    }
  }

  async #canSeeCascades(): Promise<boolean> {
    const direct = await this.#query<RowDataPacket[]>(
      "SELECT PRIVILEGE_TYPE FROM information_schema.USER_PRIVILEGES WHERE BINARY GRANTEE=BINARY CONCAT(CHAR(39),SUBSTRING_INDEX(CURRENT_USER(),'@',1),CHAR(39),'@',CHAR(39),SUBSTRING_INDEX(CURRENT_USER(),'@',-1),CHAR(39)) AND PRIVILEGE_TYPE='SELECT'",
    );
    return direct.length > 0 && (await this.#completeGlobalGrants());
  }

  async #completeGlobalGrants(): Promise<boolean> {
    const grants = await this.#query<RowDataPacket[]>(
      "SHOW GRANTS FOR CURRENT_USER",
    );
    return (
      grants.length > 0 &&
      !grants.some((row) =>
        Object.values(row).some((value) => /^REVOKE\s/i.test(String(value))),
      )
    );
  }
  async commit(): Promise<void> {
    this.#committing = true;
    await this.#query("COMMIT");
    this.#transaction = false;
    this.#committing = false;
  }
  async rollback(): Promise<void> {
    await this.#query("ROLLBACK");
    this.#transaction = false;
  }
  async cancelActive(): Promise<void> {
    if (this.#committing) return;
    this.#cancelRequested = true;
    const active = this.#active;
    if (!active) return;
    let control: MySQLImportSession | undefined;
    try {
      if (
        !this.#options ||
        !Number.isSafeInteger(this.#threadId) ||
        this.#threadId <= 0
      )
        return;
      control = await MySQLImportSession.connect(this.#options);
      const own = await control.#query<RowDataPacket[]>(
        "SELECT ID FROM information_schema.PROCESSLIST WHERE ID=? AND USER=SUBSTRING_INDEX(CURRENT_USER(),'@',1)",
        [this.#threadId],
      );
      if (
        this.#active?.token === active.token &&
        own.length === 1 &&
        !this.#committing
      )
        await control.#query(`KILL QUERY ${this.#threadId}`);
    } catch {
      /* No administrative privilege is required; safely wait if control is unavailable. */
    } finally {
      await control?.close();
      await active.settled.catch(() => {});
    }
  }
  async close(): Promise<void> {
    if (this.#closed) return;
    if (this.#active) await this.#active.settled.catch(() => {});
    this.#closed = true;
    this.#options = undefined;
    await this.adapter.close();
  }
}
