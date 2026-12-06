import mysql, {
  type Connection,
  type ConnectionOptions,
  type RowDataPacket,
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
    /^8\.(0|4)\.\d+(?:[-+.]|$)/.test(version) &&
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
              failure(config.ssl ? "TLS_ERROR" : "MYSQL_CONNECTION_ERROR"),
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
  async #rows(
    sql: string,
    parameters: string[],
    signal?: AbortSignal,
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
        this.#connection.promise().execute<RowDataPacket[]>(sql, parameters),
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
      throw failure("MYSQL_METADATA_ERROR");
    } finally {
      signal?.removeEventListener("abort", abort);
    }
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
