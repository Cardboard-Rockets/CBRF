import assert from "node:assert/strict";
import { registerExecutorTests } from "./executor-real.integration.mjs";
import {
  roundTripDdl,
  seedRoundTrip,
  roundTripObjects,
  roundTripRefs,
} from "./roundtrip-fixtures.mjs";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import process from "node:process";
import { after, before, test } from "node:test";
import mysql from "mysql2/promise";
import { analyzeDependencies } from "../packages/core/dist/dependency.js";
import {
  MySQLAdapter,
  planImportFile,
  executeImport,
  MySQLImportSession,
  MySQLExportSession,
  exportFile,
  dryRunFile,
  dryRunMySQLFile,
  runOperation,
  ProfileStore,
  parseFile,
  compareTable,
  parseBytes,
} from "../packages/core/dist/index.js";

const database = "cbrf_stage1";
assert.equal(
  process.env.CBRF_TEST_ISOLATED,
  "yes",
  "Use npm run check:mysql to create an isolated container",
);
const host = "127.0.0.1";
const port = Number(process.env.CBRF_TEST_PORT);
assert.ok(Number.isInteger(port) && port > 0);
const options = {
  host,
  port,
  user: "root",
  password: "",
  database,
  allowLocalPlaintext: true,
};
let admin;
let adapter;
const typeColumns = [
  "c_tiny TINYINT UNSIGNED",
  "c_small SMALLINT",
  "c_medium MEDIUMINT",
  "c_integer INTEGER",
  "c_big BIGINT UNSIGNED",
  "c_numeric NUMERIC(20,6)",
  "c_float FLOAT",
  "c_double DOUBLE PRECISION",
  "c_char CHAR(12)",
  "c_varchar VARCHAR(40)",
  "c_tinytext TINYTEXT",
  "c_text TEXT",
  "c_mediumtext MEDIUMTEXT",
  "c_longtext LONGTEXT",
  "c_binary BINARY(8)",
  "c_varbinary VARBINARY(32)",
  "c_tinyblob TINYBLOB",
  "c_blob BLOB",
  "c_mediumblob MEDIUMBLOB",
  "c_longblob LONGBLOB",
  "c_date DATE",
  "c_year YEAR",
  "c_time TIME(6)",
  "c_datetime DATETIME(6)",
  "c_timestamp TIMESTAMP(6) NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)",
  "c_enum ENUM('','A','B')",
  "c_set SET('A','B')",
  "c_bit BIT(8)",
  "c_json JSON",
];
const literalColumns = [
  "choice ENUM('it''s','back\\slash')",
  "flags SET('it''s','back\\slash')",
  "label VARCHAR(30) DEFAULT ('it''s')",
  "input VARCHAR(30)",
  "output VARCHAR(30) GENERATED ALWAYS AS ('it''s') STORED",
  "virtual_output VARCHAR(30) GENERATED ALWAYS AS (input) VIRTUAL",
  "CONSTRAINT chk_literal CHECK (input <> 'it''s')",
];
const structure = [
  "@child",
  "|id INTEGER NOT NULL AUTO_INCREMENT",
  "|parent_id INT",
  "|price DECIMAL(10,2) DEFAULT 1.25",
  "|qty INT NOT NULL DEFAULT 0",
  "|name VARCHAR(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci COMMENT 'Описание'",
  "|total DECIMAL(15,2) GENERATED ALWAYS AS (price * qty) STORED",
  "|PRIMARY KEY (id)",
  "|CONSTRAINT uq_child UNIQUE (parent_id,name)",
  "|INDEX idx_name (name(12) DESC)",
  "|CONSTRAINT fk_child FOREIGN KEY (parent_id) REFERENCES parent (id) ON DELETE SET NULL ON UPDATE CASCADE",
  "|CONSTRAINT positive_qty CHECK (qty >= 0)",
  "|ENGINE InnoDB",
  "|CHARACTER SET utf8mb4",
  "|COLLATE utf8mb4_0900_ai_ci",
  "---",
].join("\n");
async function definition(text = structure) {
  const parsed = await parseBytes(database + "\n" + text + "\n");
  try {
    return parsed.definitions[0];
  } finally {
    await parsed.dispose();
  }
}
async function snapshot() {
  const [tables] = await admin.query(
    "SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME",
    [database],
  );
  const statements = [];
  for (const { TABLE_NAME } of tables) {
    const [ddl] = await admin.query("SHOW CREATE TABLE ??", [TABLE_NAME]);
    const [rows] = await admin.query("SELECT COUNT(*) AS n FROM ??", [
      TABLE_NAME,
    ]);
    const [data] = await admin.query("SELECT * FROM ??", [TABLE_NAME]);
    const rowHash = createHash("sha256")
      .update(JSON.stringify(data))
      .digest("hex");
    statements.push([ddl[0]["Create Table"], rows[0].n, rowHash]);
  }
  return createHash("sha256").update(JSON.stringify(statements)).digest("hex");
}

before(async () => {
  admin = await mysql.createConnection({
    host,
    port,
    user: "root",
    password: "",
    database,
    multipleStatements: false,
  });
  const [selected] = await admin.query("SELECT DATABASE() AS db");
  assert.equal(selected[0].db, database);
  await admin.query(
    "CREATE TABLE parent (id INT NOT NULL PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE child (id INT NOT NULL AUTO_INCREMENT, parent_id INT NULL, price DECIMAL(10,2) DEFAULT 1.25, qty INT NOT NULL DEFAULT 0, name VARCHAR(80) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci COMMENT 'Описание', total DECIMAL(15,2) GENERATED ALWAYS AS (price * qty) STORED, PRIMARY KEY (id), CONSTRAINT uq_child UNIQUE (parent_id,name), INDEX idx_name (name(12) DESC), CONSTRAINT fk_child FOREIGN KEY (parent_id) REFERENCES parent (id) ON DELETE SET NULL ON UPDATE CASCADE, CONSTRAINT positive_qty CHECK (qty >= 0)) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  );
  await admin.query(
    "CREATE TABLE plain (id INTEGER, text_value VARCHAR(20)) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  );
  await admin.query(
    "CREATE TABLE unsupported (id INT, body TEXT, FULLTEXT KEY fulltext_body (body)) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE type_matrix (" +
      typeColumns.join(",") +
      ") ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  );
  await admin.query(
    "CREATE TABLE literals (" +
      literalColumns.join(",").replaceAll("\\", "\\\\") +
      ") ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  );
  await admin.query(
    "CREATE TABLE composite_keys (a INT NOT NULL, b INT NOT NULL, PRIMARY KEY (a,b), CONSTRAINT uq_pair UNIQUE (b,a), CONSTRAINT fk_pair FOREIGN KEY (b,a) REFERENCES composite_keys (a,b) ON DELETE RESTRICT ON UPDATE CASCADE) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  );
  await admin.query(
    "CREATE TABLE default_encodings (bits BIT(8) DEFAULT 5, fixed_value BINARY(4) DEFAULT 'A', variable_value VARBINARY(4) DEFAULT 'A') ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO parent(id) VALUES (1)");
  await admin.query(
    "INSERT INTO child(parent_id,qty,name) VALUES (1,2,'fixture')",
  );
  await admin.query(
    "CREATE TABLE dep_nodes (id INT PRIMARY KEY, pid INT NULL, FOREIGN KEY (pid) REFERENCES dep_nodes(id)) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO dep_nodes VALUES (7,NULL)");
  await admin.query(
    "CREATE TABLE dep_words (name VARCHAR(30) PRIMARY KEY, parent VARCHAR(30) NULL, FOREIGN KEY(parent) REFERENCES dep_words(name)) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci",
  );
  adapter = await MySQLAdapter.connect(options);
});
after(async () => {
  await adapter?.close();
  await admin?.end();
});

test("real supported version and server settings", () => {
  assert.ok(
    adapter.server.version.startsWith(
      process.env.CBRF_TEST_BRANCH.split(".").slice(0, 2).join(".") + ".",
    ),
  );
  assert.ok([0, 1, 2].includes(adapter.server.lowerCaseTableNames));
  assert.equal(typeof adapter.server.sqlMode, "string");
});
test("schema picker lists databases visible to the authenticated user", async () => {
  const names = await adapter.listDatabases();
  assert.ok(names.includes("information_schema"));
  assert.ok(names.includes(adapter.database));
  assert.equal(names.length, new Set(names).size);
});

test("real metadata covers the declared profile", async () => {
  const metadata = await adapter.table("child");
  assert.ok(metadata);
  assert.equal(metadata.columns.length, 6);
  assert.ok(metadata.indexes.some((row) => row.INDEX_NAME === "PRIMARY"));
  assert.ok(
    metadata.foreignKeys.some((row) => row.CONSTRAINT_NAME === "fk_child"),
  );
  assert.ok(
    metadata.checks.some((row) => row.CONSTRAINT_NAME === "positive_qty"),
  );
  assert.equal(metadata.table.ENGINE, "InnoDB");
  assert.equal(metadata.table.TABLE_COLLATION, "utf8mb4_0900_ai_ci");
  assert.ok(
    metadata.columns.some(
      (row) =>
        row.COLUMN_NAME === "total" && String(row.EXTRA).includes("GENERATED"),
    ),
  );
});
test("aliases, effective defaults and formatting compare semantically", async () => {
  const parsed = await definition(
    "@plain\n|id INT DEFAULT NULL\n|text_value VARCHAR(20) NULL\n|ENGINE InnoDB\n|CHARACTER SET utf8mb4\n|COLLATE utf8mb4_0900_ai_ci\n---",
  );
  assert.equal(
    compareTable(parsed, await adapter.table("plain")).equivalent,
    true,
  );
});
test("composite named constraints, generated, check, prefix index and comments compare", async () => {
  assert.equal(
    compareTable(await definition(), await adapter.table("child")).equivalent,
    true,
  );
});
test("significant structural changes are detected without altering the schema", async () => {
  const metadata = await adapter.table("child");
  for (const changed of [
    structure.replace("VARCHAR(80)", "VARCHAR(81)"),
    structure.replace("DEFAULT 1.25", "DEFAULT 2.50"),
    structure.replace("qty >= 0", "qty > 0"),
    structure.replace("STORED", "VIRTUAL"),
    structure.replace("Описание", "Другое"),
    structure.replace("ON UPDATE CASCADE", "ON UPDATE RESTRICT"),
    structure.replace("UNIQUE (parent_id,name)", "UNIQUE (name,parent_id)"),
  ]) {
    const result = compareTable(await definition(changed), metadata);
    assert.equal(result.equivalent, false);
    assert.equal(result.diagnostic?.code, "TABLE_STRUCTURE_MISMATCH");
  }
});
test("all declared base type families compare against real metadata", async () => {
  const parsed = await definition(
    "@type_matrix\n" +
      typeColumns.map((column) => "|" + column).join("\n") +
      "\n|ENGINE InnoDB\n|CHARACTER SET utf8mb4\n|COLLATE utf8mb4_0900_ai_ci\n---",
  );
  const metadata = await adapter.table("type_matrix");
  assert.equal(metadata.columns.length, typeColumns.length);
  assert.equal(compareTable(parsed, metadata).equivalent, true);
});
test("DDL string literal quoting, backslashes and charset introducers preserve semantics", async () => {
  const parsed = await definition(
    "@literals\n" +
      literalColumns.map((column) => "|" + column).join("\n") +
      "\n|ENGINE InnoDB\n|CHARACTER SET utf8mb4\n|COLLATE utf8mb4_0900_ai_ci\n---",
  );
  const metadata = await adapter.table("literals");
  assert.equal(compareTable(parsed, metadata).equivalent, true);
});
test("composite primary and foreign keys preserve member order and constraint names", async () => {
  const parsed = await definition(
    "@composite_keys\n|a INT NOT NULL\n|b INT NOT NULL\n|PRIMARY KEY (a,b)\n|CONSTRAINT uq_pair UNIQUE (b,a)\n|CONSTRAINT fk_pair FOREIGN KEY (b,a) REFERENCES composite_keys (a,b) ON DELETE RESTRICT ON UPDATE CASCADE\n|ENGINE InnoDB\n|CHARACTER SET utf8mb4\n|COLLATE utf8mb4_0900_ai_ci\n---",
  );
  assert.equal(
    compareTable(parsed, await adapter.table("composite_keys")).equivalent,
    true,
  );
});
test("BIT and binary literal defaults compare by effective value", async () => {
  const parsed = await definition(
    "@default_encodings\n|bits BIT(8) DEFAULT 5\n|fixed_value BINARY(4) DEFAULT 'A'\n|variable_value VARBINARY(4) DEFAULT 'A'\n---",
  );
  const metadata = await adapter.table("default_encodings");
  assert.equal(compareTable(parsed, metadata).equivalent, true);
});
test("column order is significant", async () => {
  const changed = await definition(
    "@plain\n|text_value VARCHAR(20)\n|id INT\n---",
  );
  assert.equal(
    compareTable(changed, await adapter.table("plain")).equivalent,
    false,
  );
});
test("table case follows the actual server setting", async () => {
  const metadata = await adapter.table("PLAIN");
  if (adapter.server.lowerCaseTableNames === 0)
    assert.equal(metadata, undefined);
  else assert.ok(metadata);
});
test("missing database and nonexistent table have explicit outcomes", async () => {
  await assert.rejects(
    MySQLAdapter.connect({ ...options, database: "cbrf_missing_database" }),
    (error) => error.diagnostic?.code === "DATABASE_NOT_FOUND",
  );
  assert.equal(await adapter.table("absent_table"), undefined);
});
test("identifier injection remains a lookup and makes no changes", async () => {
  const before = await snapshot();
  const attack = "child`; DROP TABLE parent; --";
  try {
    assert.equal(await adapter.table(attack), undefined);
  } catch (error) {
    assert.ok(error.diagnostic);
  }
  assert.equal(await snapshot(), before);
});
test("unsupported schema properties are reported", async () => {
  try {
    const metadata = await adapter.table("unsupported");
    const result = compareTable(
      await definition("@unsupported\n|id INT\n|body TEXT\n---"),
      metadata,
    );
    assert.equal(result.equivalent, false);
    assert.equal(result.diagnostic?.code, "UNSUPPORTED_STRUCTURE_ELEMENT");
  } catch (error) {
    assert.equal(error.diagnostic?.code, "UNSUPPORTED_STRUCTURE_ELEMENT");
  }
});
test("metadata and comparator are read-only", async () => {
  const before = await snapshot();
  await adapter.table("child");
  await adapter.table("plain");
  compareTable(await definition(), await adapter.table("child"));
  assert.equal(await snapshot(), before);
});
test("TLS rejection never downgrades to plaintext", async () => {
  await assert.rejects(
    MySQLAdapter.connect({ ...options, allowLocalPlaintext: false, tls: {} }),
    (error) => error.diagnostic?.code === "TLS_ERROR",
  );
});
test("trusted TLS and hostname verification use the real MySQL endpoint", async () => {
  assert.ok(process.env.CBRF_TEST_CA && process.env.CBRF_TEST_SERVER_NAME);
  const tls = {
    ca: process.env.CBRF_TEST_CA,
    serverName: process.env.CBRF_TEST_SERVER_NAME,
  };
  const secure = await MySQLAdapter.connect({
    ...options,
    allowLocalPlaintext: false,
    tls,
  });
  try {
    assert.ok(await secure.table("plain"));
  } finally {
    await secure.close();
  }
  await assert.rejects(
    MySQLAdapter.connect({
      ...options,
      allowLocalPlaintext: false,
      tls: { ...tls, serverName: "wrong.example.invalid" },
    }),
    (error) => error.diagnostic?.code === "TLS_ERROR",
  );
});
test("cancelled connection does not acquire a usable resource", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    MySQLAdapter.connect(options, controller.signal),
    (error) => error.diagnostic?.code === "CANCELLED",
  );
});
test("closed adapter cannot be used and repeated close is safe", async () => {
  const separate = await MySQLAdapter.connect(options);
  await separate.close();
  await separate.close();
  await assert.rejects(separate.table("plain"));
});

test("dependency keys use real MySQL collation and exact numeric semantics", async () => {
  const before = await snapshot();
  const a = await adapter.dependencyKey("child", ["name"], ["ÉCOLE"]);
  assert.equal(a, await adapter.dependencyKey("child", ["name"], ["ecole"]));
  assert.notEqual(
    a,
    await adapter.dependencyKey("child", ["name"], ["ecole "]),
  );
  assert.equal(
    await adapter.parentExists("child", ["name"], ["FIXTURE"]),
    true,
  );
  assert.equal(await adapter.parentExists("parent", ["id"], ["1"]), true);
  assert.equal(await adapter.parentExists("parent", ["id"], ["999"]), false);
  assert.equal(
    await adapter.dependencyKey("child", ["parent_id"], [null]),
    null,
  );
  const d = await definition(
    "@future\n|id DECIMAL(30,0)\n|label VARCHAR(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci\n---",
  );
  assert.equal(
    await adapter.dependencyKey(
      "future",
      ["id"],
      ["9007199254740993"],
      undefined,
      d,
    ),
    '["9007199254740993"]',
  );
  assert.equal(
    await adapter.dependencyKey("future", ["label"], ["ÉCOLE "], undefined, d),
    await adapter.dependencyKey("future", ["label"], ["ecole"], undefined, d),
  );
  assert.deepEqual(await snapshot(), before);
});

test("dependency analyzer uses actual existing parents and stable reverse order without writes", async () => {
  const before = await snapshot();
  const doc = await parseBytes(
    database +
      '\n|dep_nodes|\n|id\n|pid\n---\n!"9"\n!"8"\n---\n!"8"\n!"7"\n---\n',
  );
  let result;
  try {
    result = await analyzeDependencies(doc, adapter);
    assert.equal(result.status, "ready");
    const order = [];
    for await (const row of result.records()) order.push(row.ordinal);
    assert.deepEqual(order, [1, 0]);
    assert.deepEqual(result.createOrder, []);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await result?.dispose();
    await doc.dispose();
  }
});
test("dependency analyzer resolves existing structural self-cycle with collation-equivalent keys and NULL root", async () => {
  const before = await snapshot();
  const doc = await parseBytes(
    database +
      '\n|dep_words|\n|name\n|parent\n---\n!"child"\n!"ecole"\n---\n!"ÉCOLE"\n!NULL\n---\n',
  );
  let result;
  try {
    result = await analyzeDependencies(doc, adapter);
    assert.equal(result.status, "ready");
    const order = [];
    for await (const row of result.records()) order.push(row.ordinal);
    assert.deepEqual(order, [1, 0]);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await result?.dispose();
    await doc.dispose();
  }
});

test("import planner resolves server wildcard, preserves modes and detects source changes without writes", async () => {
  const before = await snapshot();
  const directory = await mkdtemp(join(tmpdir(), "cbrf-plan-integration-"));
  const path = join(directory, "input.cbrf");
  let plan;
  try {
    await writeFile(
      path,
      database +
        '\n|plain|\n|*\n---\n!"8"\n!"text"\n---\n|plain|?\n|text_value\n---\n!"BASE64 is text"\n---\n',
    );
    plan = await planImportFile(path, adapter);
    assert.equal(plan.status, "ready");
    const rows = [];
    for await (const row of plan.records()) rows.push(row);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[0].selection.columns, ["id", "text_value"]);
    assert.equal(rows[1].selection.mode, "skip");
    assert.equal((await plan.checkFreshness()).status, "current");
    assert.deepEqual(await snapshot(), before);
    await writeFile(path, "changed");
    assert.equal((await plan.checkFreshness()).status, "source-changed");
  } finally {
    await plan?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});
test("import planner separates missing DDL from reordered DML without writes", async () => {
  const before = await snapshot();
  const directory = await mkdtemp(join(tmpdir(), "cbrf-plan-integration-"));
  const path = join(directory, "input.cbrf");
  let plan;
  try {
    await writeFile(
      path,
      database +
        '\n@planned_new\n|id INT PRIMARY KEY\n---\n|planned_new|\n|*\n---\n!"1"\n---\n|dep_nodes|\n|id\n|pid\n---\n!"9"\n!"8"\n---\n!"8"\n!"7"\n---\n',
    );
    plan = await planImportFile(path, adapter);
    assert.equal(plan.status, "ready");
    assert.deepEqual(plan.createOrder, ["planned_new"]);
    assert.ok(plan.warnings.length > 0);
    const order = [];
    for await (const row of plan.records()) order.push(row.ordinal);
    assert.deepEqual(order, [0, 2, 1]);
    assert.equal(await adapter.table("planned_new"), undefined);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await plan?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

test("planner server conversion checks categorical collation and charset loss read-only", async () => {
  const before = await snapshot();
  const d = await definition(
    "@future_values\n|label ENUM('A','B') CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci\n|legacy VARCHAR(20) CHARACTER SET latin1\n---",
  );
  assert.equal(
    await adapter.validatePlannedValue("future_values", "label", "a", d),
    true,
  );
  assert.equal(
    await adapter.validatePlannedValue("future_values", "label", "C", d),
    false,
  );
  assert.equal(
    await adapter.validatePlannedValue("future_values", "legacy", "😀", d),
    false,
  );
  assert.deepEqual(await snapshot(), before);
});

async function runStrictFixture(name, content, configure) {
  const directory = await mkdtemp(join(tmpdir(), "cbrf-executor-integration-"));
  const path = join(directory, "input.cbrf");
  let plan, session;
  try {
    await writeFile(path, database + "\n" + content);
    plan = await planImportFile(path, adapter);
    assert.equal(plan.status, "ready", JSON.stringify(plan.diagnostics));
    session = await MySQLImportSession.connect(options);
    await configure?.({ path, plan, session });
    return await executeImport(plan, session);
  } finally {
    await session?.close();
    await plan?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}
test("strict executor creates dependent tables and commits all rows", async () => {
  const result = await runStrictFixture(
    "success",
    '@exec_parent\n|id INT PRIMARY KEY\n---\n@exec_child\n|id INT PRIMARY KEY\n|pid INT\n|FOREIGN KEY (pid) REFERENCES exec_parent(id)\n---\n|exec_child|\n|id\n|pid\n---\n!"2"\n!"1"\n---\n|exec_parent|\n|id\n---\n!"1"\n---\n',
  );
  assert.equal(result.status, "SUCCESS", JSON.stringify(result));
  assert.equal(result.persistedRecords, 2);
  assert.deepEqual(result.createdTables, ["exec_parent", "exec_child"]);
  assert.ok(!result.warnings.includes("CREATED_TABLES_REMAIN_AFTER_FAILURE"));
  const [rows] = await admin.query("SELECT id,pid FROM exec_child");
  assert.equal(rows.length, 1);
});
test("strict executor rolls back rows across tables after UNIQUE failure and retains DDL", async () => {
  const result = await runStrictFixture(
    "rollback",
    '@exec_rollback_a\n|id INT PRIMARY KEY\n---\n@exec_rollback_b\n|id INT PRIMARY KEY\n---\n|exec_rollback_a|\n|id\n---\n!"1"\n---\n|exec_rollback_b|\n|id\n---\n!"2"\n---\n!"2"\n---\n',
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.transaction, "rolled-back");
  assert.equal(result.persistedRecords, 0);
  for (const table of ["exec_rollback_a", "exec_rollback_b"]) {
    const [rows] = await admin.query("SELECT COUNT(*) AS n FROM ??", [table]);
    assert.equal(rows[0].n, 0);
  }
});
test("strict executor rejects a changed source before CREATE", async () => {
  const stale = await runStrictFixture(
    "stale",
    '@exec_stale\n|id INT\n---\n|exec_stale|\n|id\n---\n!"1"\n---\n',
    async ({ path }) => writeFile(path, "changed"),
  );
  assert.equal(stale.status, "FAILED");
  assert.equal(await adapter.table("exec_stale"), undefined);
});
test("strict executor preserves first CREATE when second CREATE fails", async () => {
  const result = await runStrictFixture(
    "ddlpartial",
    '@exec_ddl_first\n|id INT\n---\n@exec_ddl_second\n|body VARCHAR(2000) PRIMARY KEY\n---\n|exec_ddl_first|\n|id\n---\n!"1"\n---\n',
  );
  assert.equal(result.status, "FAILED");
  assert.ok(result.createdTables.includes("exec_ddl_first"));
  assert.ok(await adapter.table("exec_ddl_first"));
  assert.equal(await adapter.table("exec_ddl_second"), undefined);
});
test("strict executor rolls back CHECK failure", async () => {
  const result = await runStrictFixture(
    "check",
    '@exec_check\n|id INT PRIMARY KEY\n|CHECK (id > 0)\n---\n|exec_check|\n|id\n---\n!"1"\n---\n!"-1"\n---\n',
  );
  assert.equal(result.status, "FAILED");
  assert.equal(result.persistedRecords, 0);
  const [rows] = await admin.query("SELECT COUNT(*) AS n FROM exec_check");
  assert.equal(rows[0].n, 0);
});

registerExecutorTests({
  getAdmin: () => admin,
  getAdapter: () => adapter,
  options,
  database,
});

test("duplicate modes insert, skip and update only selected columns", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_modes (id INT PRIMARY KEY, label VARCHAR(20), unrelated VARCHAR(20) DEFAULT 'defaulted', changed TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE=InnoDB",
  );
  await admin.query(
    "INSERT INTO exec_dup_modes VALUES (1,'old','keep','2001-01-01 00:00:00')",
  );
  const r = await runStrictFixture(
    "duplicate-modes",
    [
      "|exec_dup_modes|?",
      "|id",
      "|label",
      "---",
      '!"1"',
      '!"ignored"',
      "---",
      '!"2"',
      '!"new"',
      "---",
      "|exec_dup_modes|+",
      "|id",
      "|label",
      "---",
      '!"1"',
      '!"changed"',
      "---",
      '!"1"',
      '!"changed"',
      "---",
    ].join("\n") + "\n",
  );
  assert.equal(r.status, "SUCCESS", JSON.stringify(r));
  assert.equal(r.attemptedRecords, 4);
  assert.equal(r.insertedRecords, 1);
  assert.equal(r.skippedRecords, 1);
  assert.equal(r.updatedRecords, 1);
  assert.equal(r.unchangedRecords, 1);
  assert.equal(r.persistedRecords, 2);
  const [rows] = await admin.query(
    "SELECT id,label,unrelated,YEAR(changed) AS year FROM exec_dup_modes ORDER BY id",
  );
  assert.equal(rows[0].label, "changed");
  assert.equal(rows[0].unrelated, "keep");
  assert.equal(rows[0].year, 2001);
  assert.equal(rows[1].label, "new");
});

test("duplicate update refuses different rows matched by PRIMARY and an accent-insensitive prefix", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_amb (id INT PRIMARY KEY, label VARCHAR(20) COLLATE utf8mb4_0900_ai_ci, UNIQUE KEY uq_label (label(4))) ENGINE=InnoDB",
  );
  await admin.query(
    "INSERT INTO exec_dup_amb VALUES (1,'Abéctail'),(2,'Other')",
  );
  const r = await runStrictFixture(
    "duplicate-ambiguous",
    '|exec_dup_amb|+\n|id\n|label\n---\n!"2"\n!"ABECnew"\n---\n',
  );
  assert.equal(r.status, "FAILED", JSON.stringify(r));
  assert.equal(r.transaction, "rolled-back");
  assert.equal(r.diagnostics[0].code, "IMPORT_DUPLICATE_AMBIGUOUS");
  const [rows] = await admin.query(
    "SELECT label FROM exec_dup_amb ORDER BY id",
  );
  assert.deepEqual(
    rows.map((row) => row.label),
    ["Abéctail", "Other"],
  );
});

test("duplicate skip does not mask an FK failure after a planned parent disappears", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_parent (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE exec_dup_child (id INT PRIMARY KEY, parent_id INT NOT NULL, FOREIGN KEY (parent_id) REFERENCES exec_dup_parent(id)) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO exec_dup_parent VALUES (1),(2)");
  await admin.query("INSERT INTO exec_dup_child VALUES (1,1)");
  const r = await runStrictFixture(
    "duplicate-invalid-fk",
    '|exec_dup_child|?\n|id\n|parent_id\n---\n!"1"\n!"2"\n---\n',
    () => admin.query("DELETE FROM exec_dup_parent WHERE id=2"),
  );
  assert.equal(r.status, "FAILED", JSON.stringify(r));
  assert.equal(r.transaction, "rolled-back");
  assert.equal(r.diagnostics[0].code, "IMPORT_DUPLICATE_FOREIGN_KEY");
  assert.equal(r.skippedRecords, 0);
  const [rows] = await admin.query("SELECT parent_id FROM exec_dup_child");
  assert.equal(rows[0].parent_id, 1);
});

test("implicit auto-increment and nullable unique columns preserve MySQL duplicate semantics", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_auto (id INT PRIMARY KEY AUTO_INCREMENT, label VARCHAR(20) UNIQUE, v INT DEFAULT 1) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO exec_dup_auto(label) VALUES ('old'),(NULL)");
  const r = await runStrictFixture(
    "duplicate-auto",
    '|exec_dup_auto|?\n|label\n---\n!"old"\n---\n!NULL\n---\n',
  );
  assert.equal(r.status, "SUCCESS", JSON.stringify(r));
  assert.equal(r.skippedRecords, 1);
  assert.equal(r.insertedRecords, 1);
  const [rows] = await admin.query(
    "SELECT COUNT(*) AS n FROM exec_dup_auto WHERE label IS NULL",
  );
  assert.equal(rows[0].n, 2);
});

test("duplicate resolution rolls back earlier updates when a later row violates CHECK", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_rollback (id INT PRIMARY KEY, score INT CHECK (score >= 0)) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO exec_dup_rollback VALUES (1,1)");
  const r = await runStrictFixture(
    "duplicate-check-rollback",
    '|exec_dup_rollback|+\n|id\n|score\n---\n!"1"\n!"2"\n---\n!"1"\n!"-1"\n---\n',
  );
  assert.equal(r.status, "FAILED", JSON.stringify(r));
  assert.equal(r.transaction, "rolled-back");
  assert.equal(r.updatedRecords, 1);
  assert.equal(r.persistedRecords, 0);
  const [rows] = await admin.query("SELECT score FROM exec_dup_rollback");
  assert.equal(rows[0].score, 1);
});

test("duplicate update recognizes one row addressed by two keys and uses selected DEFAULT", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_same (id INT PRIMARY KEY, email VARCHAR(20) UNIQUE, v INT DEFAULT 3) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO exec_dup_same VALUES (1,'same',5)");
  const r = await runStrictFixture(
    "duplicate-same",
    '|exec_dup_same|+\n|id\n|email\n|v\n---\n!"1"\n!"same"\n!DEFAULT\n---\n',
  );
  assert.equal(r.status, "SUCCESS", JSON.stringify(r));
  assert.equal(r.updatedRecords, 1);
  const [rows] = await admin.query("SELECT v FROM exec_dup_same");
  assert.equal(rows[0].v, 3);
});

test("duplicate mode never skips a conflicting write originating in an INSERT trigger", async () => {
  await admin.query(
    "CREATE TABLE exec_dup_trigger_source (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE exec_dup_trigger_target (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO exec_dup_trigger_target VALUES (1)");
  await admin.query(
    "CREATE TRIGGER exec_dup_trigger AFTER INSERT ON exec_dup_trigger_source FOR EACH ROW INSERT INTO exec_dup_trigger_target(id) VALUES (NEW.id)",
  );
  const r = await runStrictFixture(
    "duplicate-trigger",
    '|exec_dup_trigger_source|?\n|id\n---\n!"1"\n---\n',
  );
  assert.equal(r.status, "FAILED", JSON.stringify(r));
  assert.equal(r.diagnostics[0].code, "IMPORT_DUPLICATE_UNCONFIRMED");
  assert.equal(r.skippedRecords, 0);
  const [rows] = await admin.query(
    "SELECT COUNT(*) AS n FROM exec_dup_trigger_source",
  );
  assert.equal(rows[0].n, 0);
});

test("partial revocation of a global TRIGGER grant leaves the import unverified", async () => {
  await admin.query(
    "CREATE TABLE exec_revoked_source (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE exec_revoked_target (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TRIGGER exec_revoked_trigger AFTER INSERT ON exec_revoked_source FOR EACH ROW INSERT INTO exec_revoked_target(id) VALUES (NEW.id)",
  );
  const [settings] = await admin.query(
    "SELECT @@GLOBAL.partial_revokes AS value",
  );
  const originallyEnabled = Number(settings[0].value) === 1;
  if (!originallyEnabled) await admin.query("SET GLOBAL partial_revokes=ON");
  const fixture = await mkdtemp(join(tmpdir(), "cbrf-partial-revoke-"));
  let plan, session, userCreated;
  try {
    await admin.query("CREATE USER 'cbrf_partial_writer'@'%'");
    userCreated = true;
    await admin.query("GRANT TRIGGER ON *.* TO 'cbrf_partial_writer'@'%'");
    await admin.query("REVOKE TRIGGER ON ??.* FROM 'cbrf_partial_writer'@'%'", [
      database,
    ]);
    await admin.query(
      "GRANT SELECT, INSERT ON ??.exec_revoked_source TO 'cbrf_partial_writer'@'%'",
      [database],
    );
    const path = join(fixture, "input.cbrf");
    await writeFile(
      path,
      database + '\n|exec_revoked_source|\n|id\n---\n!"1"\n---\n',
    );
    session = await MySQLImportSession.connect({
      ...options,
      user: "cbrf_partial_writer",
    });
    plan = await planImportFile(path, session.adapter);
    assert.equal(plan.status, "ready", JSON.stringify(plan.diagnostics));
    const result = await executeImport(plan, session);
    assert.equal(result.status, "FAILED", JSON.stringify(result));
    assert.equal(result.diagnostics[0].code, "IMPORT_SAFETY_UNCONFIRMED");
    assert.equal(result.attemptedRecords, 0);
    const [rows] = await admin.query(
      "SELECT (SELECT COUNT(*) FROM exec_revoked_source) AS source_count, (SELECT COUNT(*) FROM exec_revoked_target) AS target_count",
    );
    assert.equal(rows[0].source_count, 0);
    assert.equal(rows[0].target_count, 0);
  } finally {
    await session?.close();
    await plan?.dispose();
    if (userCreated) await admin.query("DROP USER 'cbrf_partial_writer'@'%'");
    if (!originallyEnabled) await admin.query("SET GLOBAL partial_revokes=OFF");
    await rm(fixture, { recursive: true, force: true });
  }
});

test("export both round-trips precision, bytes, generated columns and a checked schema", async () => {
  await admin.query(
    "CREATE TABLE export_precise (id BIGINT UNSIGNED PRIMARY KEY, label VARCHAR(100) COMMENT 'Описание', cash DECIMAL(28,6), bytes VARBINARY(12), b BIT(8) DEFAULT b'00000011', duration TIME(6), stamp TIMESTAMP(6), obj JSON, base INT, derived INT GENERATED ALWAYS AS (base + 1) STORED, CHECK (base > 0)) ENGINE=InnoDB",
  );
  await admin.query(
    "INSERT INTO export_precise (id,label,cash,bytes,b,duration,stamp,obj,base) VALUES (?,?,?,?,b'00000011',?,?,?,?)",
    [
      "18446744073709551615",
      'ё😀\nquoted"\\\u0000',
      "1234567890123456789012.123456",
      Buffer.from([0, 0xff, 0x7f]),
      "-838:59:58.999999",
      "2026-01-02 03:04:05.123456",
      '{"large":18446744073709551615}',
      4,
    ],
  );
  const directory = await mkdtemp(join(tmpdir(), "cbrf-export-roundtrip-"));
  const file = join(directory, "out.cbrf");
  const target = "cbrf_roundtrip";
  let connection;
  try {
    const exported = await exportFile(
      file,
      await MySQLExportSession.connect(options),
      {
        mode: "both",
        tables: ["export_precise"],
      },
    );
    assert.equal(exported.rows, 1);
    assert.equal(
      createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
      "454fbb86cefe95fecae288d12f09816f13e95c7c52822f07a21d096e88b9ea8e",
    );
    const parsed = await parseFile(file);
    try {
      assert.equal(parsed.database, database);
      assert.ok(!parsed.selections[0].columns.includes("derived"));
      const [row] = await Array.fromAsync(parsed.spool.records());
      assert.equal(row.values[0].value, "18446744073709551615");
      assert.equal(row.values[3].value, "AP9/");
      assert.equal(row.values[4].value, "00000011");
      assert.match(row.values[7].value, /18446744073709551615/);
    } finally {
      await parsed.dispose();
    }
    await admin.query("CREATE DATABASE ??", [target]);
    connection = await MySQLImportSession.connect({
      ...options,
      database: target,
    });
    const plan = await planImportFile(file, connection.adapter);
    assert.equal(plan.status, "ready", JSON.stringify(plan.diagnostics));
    const imported = await executeImport(plan, connection);
    assert.equal(imported.status, "SUCCESS", JSON.stringify(imported));
    const targetMeta = await admin.query(
      "SHOW CREATE TABLE ??.export_precise",
      [target],
    );
    assert.match(targetMeta[0][0]["Create Table"], /GENERATED ALWAYS/);
    const [original] = await admin.query("SELECT * FROM export_precise");
    const [restored] = await admin.query("SELECT * FROM ??.export_precise", [
      target,
    ]);
    assert.deepEqual(restored, original);
  } finally {
    await connection?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("export dependencies require an explicit choice and support structure or data alone", async () => {
  await admin.query(
    "CREATE TABLE export_parent (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE export_child (id INT PRIMARY KEY, parent_id INT, FOREIGN KEY (parent_id) REFERENCES export_parent(id)) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO export_parent VALUES (1)");
  await admin.query("INSERT INTO export_child VALUES (2,1)");
  const directory = await mkdtemp(join(tmpdir(), "cbrf-export-dependencies-"));
  try {
    const file = join(directory, "out.cbrf");
    const config = { mode: "structure", tables: ["export_child"] };
    const pending = await exportFile(
      file,
      await MySQLExportSession.connect(options),
      config,
    );
    assert.deepEqual(pending, {
      status: "needs-decision",
      missingDependencies: ["export_parent"],
    });
    assert.deepEqual(await readdir(directory), []);
    const structure = await exportFile(
      file,
      await MySQLExportSession.connect(options),
      {
        ...config,
        dependencyPolicy: "include",
      },
    );
    assert.deepEqual(structure.tables, ["export_child", "export_parent"]);
    const first = await parseFile(file);
    try {
      assert.equal(first.definitions.length, 2);
      assert.equal(first.selections.length, 0);
    } finally {
      await first.dispose();
    }
    const data = await exportFile(
      file,
      await MySQLExportSession.connect(options),
      {
        ...config,
        mode: "data",
        dependencyPolicy: "exclude",
        overwrite: true,
      },
    );
    assert.deepEqual(data.omittedDependencies, ["export_parent"]);
    assert.equal(data.rows, 1);
    const second = await parseFile(file);
    try {
      assert.equal(second.definitions.length, 0);
      assert.equal(second.selections[0].table, "export_child");
    } finally {
      await second.dispose();
    }
    const original = await readFile(file, "utf8");
    await assert.rejects(
      exportFile(file, await MySQLExportSession.connect(options), {
        ...config,
        dependencyPolicy: "include",
      }),
      (error) => error?.diagnostic?.code === "EXPORT_DESTINATION_EXISTS",
    );
    assert.equal(await readFile(file, "utf8"), original);
    assert.deepEqual(await readdir(directory), ["out.cbrf"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("data-only export does not require table options to fit the DDL profile", async () => {
  await admin.query(
    "CREATE TABLE export_options (id INT AUTO_INCREMENT PRIMARY KEY) ENGINE=InnoDB ROW_FORMAT=DYNAMIC COMMENT='fixture'",
  );
  await admin.query("INSERT INTO export_options VALUES (NULL)");
  const dir = await mkdtemp(join(tmpdir(), "cbrf-export-options-"));
  try {
    const file = join(dir, "data.cbrf");
    const config = { tables: ["export_options"] };
    const source = await MySQLExportSession.connect(options);
    const begin = source.begin.bind(source);
    source.begin = async (tables, signal) => {
      await admin.query("INSERT INTO export_options VALUES (NULL)");
      await begin(tables, signal);
    };
    const result = await exportFile(file, source, { ...config, mode: "data" });
    assert.equal(result.rows, 2);
    await assert.rejects(
      exportFile(
        join(dir, "schema.cbrf"),
        await MySQLExportSession.connect(options),
        { ...config, mode: "structure" },
      ),
      (error) =>
        error?.diagnostic?.code === "UNSUPPORTED_STRUCTURE_ELEMENT" &&
        error.diagnostic.exportRestriction?.table === "export_options" &&
        error.diagnostic.exportRestriction?.reason === "ddl-outside-profile",
    );
    assert.deepEqual(await readdir(dir), ["data.cbrf"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("mixed-case table names survive MySQL metadata locking during export", async () => {
  const name = "export_medicalCards";
  await admin.query("CREATE TABLE ?? (id INT PRIMARY KEY) ENGINE=InnoDB", [
    name,
  ]);
  await admin.query("INSERT INTO ?? VALUES (1)", [name]);
  const dir = await mkdtemp(join(tmpdir(), "cbrf-export-case-"));
  try {
    const source = await MySQLExportSession.connect(options);
    const canonicalName = (await source.listTables()).find(
      (table) => table.toLowerCase() === name.toLowerCase(),
    );
    assert.ok(canonicalName);
    const file = join(dir, "mixed-case.cbrf");
    const result = await exportFile(file, source, {
      mode: "both",
      tables: [canonicalName],
    });
    assert.deepEqual(result.tables, [canonicalName]);
    assert.equal(result.rows, 1);
    const parsed = await parseFile(file);
    try {
      assert.equal(parsed.definitions[0].table, canonicalName);
      assert.equal(parsed.selections[0].table, canonicalName);
    } finally {
      await parsed.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("file-directed import previews the header database and cannot write to the profile database", async () => {
  const alternate = "cbrf_header_other";
  const target = "cbrf_header_target";
  const table = "file_routed";
  const dir = await mkdtemp(join(tmpdir(), "cbrf-header-target-"));
  await admin.query("CREATE DATABASE ??", [alternate]);
  await admin.query("CREATE DATABASE ??", [target]);
  try {
    const file = join(dir, "routing.cbrf");
    const bytes = [
      target,
      "%CBRF 1.0",
      "@file_routed",
      "|id INT PRIMARY KEY",
      "---",
      "|file_routed|",
      "|id",
      "---",
      '!"1"',
      "---",
      "",
    ].join("\n");
    await writeFile(file, bytes);
    const connection = { ...options, database: alternate };
    const mode = { file, connection, databaseFromFile: true };
    const review = await runOperation({ ...mode, operation: "dry-run" });
    assert.equal(review.status, "success", JSON.stringify(review.diagnostics));
    assert.equal(review.database, target);
    const expectedSourceSha256 = createHash("sha256")
      .update(bytes)
      .digest("hex");
    await writeFile(file, bytes.replace(target, alternate));
    const changed = await runOperation({
      ...mode,
      operation: "import",
      confirmed: true,
      expectedSourceSha256,
    });
    assert.equal(changed.status, "failed");
    assert.equal(changed.diagnostics[0].code, "INPUT_CHANGED");
    const [empty] = await admin.query(
      "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA IN (?,?) AND TABLE_NAME=?",
      [alternate, target, table],
    );
    assert.equal(Number(empty[0].n), 0);
    await writeFile(file, bytes);
    const saved = await runOperation({
      ...mode,
      operation: "import",
      confirmed: true,
      expectedSourceSha256,
    });
    assert.equal(saved.status, "success", JSON.stringify(saved.diagnostics));
    const [rows] = await admin.query("SELECT id FROM ??.??", [target, table]);
    assert.equal(Number(rows[0].id), 1);
    const [none] = await admin.query(
      "SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?",
      [alternate, table],
    );
    assert.equal(Number(none[0].n), 0);
    await writeFile(file, bytes.replace(target, "cbrf_header_missing"));
    const missing = await runOperation({ ...mode, operation: "dry-run" });
    assert.equal(missing.database, "cbrf_header_missing");
    assert.equal(missing.diagnostics[0].code, "DATABASE_NOT_FOUND");
  } finally {
    await admin.query("DROP DATABASE ??", [target]);
    await admin.query("DROP DATABASE ??", [alternate]);
    await rm(dir, { recursive: true, force: true });
  }
});

test("export holds one snapshot across tables and concurrent data changes", async () => {
  await admin.query(
    "CREATE TABLE export_snap_a (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query(
    "CREATE TABLE export_snap_b (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO export_snap_a VALUES (1)");
  await admin.query("INSERT INTO export_snap_b VALUES (1)");
  const dir = await mkdtemp(join(tmpdir(), "cbrf-export-snapshot-"));
  try {
    const path = join(dir, "snapshot.cbrf");
    const exporter = await MySQLExportSession.connect(options);
    const rows = exporter.rows.bind(exporter);
    let concurrent = false;
    exporter.rows = async function* (table, signal) {
      for await (const row of rows(table, signal)) {
        if (table.name === "export_snap_a" && !concurrent) {
          concurrent = true;
          await admin.query("INSERT INTO export_snap_b VALUES (2)");
        }
        yield row;
      }
    };
    const result = await exportFile(path, exporter, {
      mode: "data",
      tables: ["export_snap_b", "export_snap_a"],
    });
    assert.equal(result.rows, 2);
    const [live] = await admin.query("SELECT COUNT(*) AS n FROM export_snap_b");
    assert.equal(live[0].n, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("concurrent DDL and cancellation leave prior destination untouched", async () => {
  await admin.query(
    "CREATE TABLE export_cancel (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO export_cancel VALUES (1),(2)");
  const dir = await mkdtemp(join(tmpdir(), "cbrf-export-cancel-"));
  try {
    const path = join(dir, "out.cbrf");
    await writeFile(path, "keep this file");
    const config = { mode: "data", tables: ["export_cancel"], overwrite: true };
    const changing = await MySQLExportSession.connect(options);
    const begin = changing.begin.bind(changing);
    changing.begin = async (tables, signal) => {
      await admin.query("ALTER TABLE export_cancel ADD COLUMN added INT");
      await begin(tables, signal);
    };
    await assert.rejects(
      exportFile(path, changing, config),
      (error) =>
        error?.diagnostic?.code === "EXPORT_SCHEMA_CHANGED" &&
        error.diagnostic.exportSchemaChange?.table === "export_cancel" &&
        error.diagnostic.exportSchemaChange?.phase === "locking-table",
    );
    const controller = new AbortController();
    const cancelling = await MySQLExportSession.connect(options);
    const rows = cancelling.rows.bind(cancelling);
    cancelling.rows = async function* (table, signal) {
      for await (const row of rows(table, signal)) {
        yield row;
        controller.abort();
      }
    };
    await assert.rejects(
      exportFile(path, cancelling, { ...config, signal: controller.signal }),
      (error) => error?.diagnostic?.code === "CANCELLED",
    );
    assert.equal(await readFile(path, "utf8"), "keep this file");
    assert.deepEqual(await readdir(dir), ["out.cbrf"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("unsupported engines and unrepresentable DDL never publish the export", async () => {
  await admin.query("CREATE TABLE export_myisam (id INT) ENGINE=MyISAM");
  await admin.query(
    "CREATE TABLE export_unsupported (id INT) ENGINE=InnoDB COMMENT='unsupported table comment'",
  );
  const directory = await mkdtemp(join(tmpdir(), "cbrf-export-unsupported-"));
  try {
    const file = join(directory, "out.cbrf");
    const unsupported = (error) =>
      error?.diagnostic?.code === "UNSUPPORTED_STRUCTURE_ELEMENT";
    await assert.rejects(
      exportFile(file, await MySQLExportSession.connect(options), {
        mode: "data",
        tables: ["export_myisam"],
      }),
      unsupported,
    );
    await assert.rejects(
      exportFile(file, await MySQLExportSession.connect(options), {
        mode: "structure",
        tables: ["export_unsupported"],
      }),
      unsupported,
    );
    assert.deepEqual(await readdir(directory), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("Dry Run works with SELECT-only account and returns no executable plan or record values", async () => {
  await admin.query(
    "CREATE TABLE preview_existing (id INT PRIMARY KEY, label VARCHAR(50)) ENGINE=InnoDB",
  );
  await admin.query("INSERT INTO preview_existing VALUES (1,'old')");
  await admin.query("CREATE USER 'cbrf_preview_reader'@'%'");
  const directory = await mkdtemp(join(tmpdir(), "cbrf-dry-run-"));
  const user = "cbrf_preview_reader";
  try {
    await admin.query("GRANT SELECT ON ??.* TO 'cbrf_preview_reader'@'%'", [
      database,
    ]);
    const file = join(directory, "input.cbrf");
    await writeFile(
      file,
      database +
        '\n@preview_new\n|id INT PRIMARY KEY\n---\n|preview_existing|+\n|id\n|label\n---\n!"1"\n!"private-value-fixture"\n---\n|preview_new|\n|id\n---\n!"2"\n---\n',
    );
    const before = await snapshot();
    const result = await dryRunMySQLFile(file, { ...options, user });
    assert.equal(result.status, "ready", JSON.stringify(result));
    assert.equal(result.plannedRecords, 2);
    assert.deepEqual(result.createOrder, ["preview_new"]);
    assert.equal(
      result.tables.find((t) => t.name === "preview_existing").modes.update,
      1,
    );
    assert.equal(
      result.tables.find((t) => t.name === "preview_new").status,
      "missing",
    );
    assert.ok(result.warnings.includes("SERVER_CONSTRAINTS_DEFERRED"));
    assert.equal("records" in result, false);
    assert.ok(!JSON.stringify(result).includes("private-value-fixture"));
    assert.equal(await snapshot(), before);
  } finally {
    await admin.query("DROP USER 'cbrf_preview_reader'@'%'");
    await rm(directory, { recursive: true, force: true });
  }
});

test("Dry Run never returns a ready preview after its source changes", async () => {
  await admin.query(
    "CREATE TABLE preview_changed (id INT PRIMARY KEY) ENGINE=InnoDB",
  );
  const directory = await mkdtemp(join(tmpdir(), "cbrf-dry-stale-"));
  let reader;
  try {
    const file = join(directory, "input.cbrf");
    const original = database + '\n|preview_changed|\n|id\n---\n!"1"\n---\n';
    await writeFile(file, original);
    reader = await MySQLAdapter.connect(options);
    const table = reader.table.bind(reader);
    let modified = false;
    reader.table = async (...args) => {
      const result = await table(...args);
      if (!modified) {
        modified = true;
        await writeFile(file, original.replace('!"1"', '!"2"'));
      }
      return result;
    };
    const stale = await dryRunFile(file, reader);
    assert.equal(stale.status, "stale", JSON.stringify(stale));
    assert.equal(stale.diagnostics[0].code, "INPUT_CHANGED");
    assert.equal(stale.plannedRecords, 0);
    assert.deepEqual(stale.createOrder, []);
    const [rows] = await admin.query(
      "SELECT COUNT(*) AS n FROM preview_changed",
    );
    assert.equal(rows[0].n, 0);
  } finally {
    await reader?.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("operation coordinator journals before COMMIT and disables cancellation at the commit barrier", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-op-commit-"));
  const file = join(dir, "input.cbrf");
  try {
    await writeFile(
      file,
      database +
        '\n@op_commit\n|id INT PRIMARY KEY\n---\n|op_commit|\n|id\n---\n!"1"\n---\n',
    );
    const controller = new AbortController();
    const journal = [];
    let blockedCancellation = false;
    const report = await runOperation(
      { operation: "import", file, connection: options, confirmed: true },
      {
        signal: controller.signal,
        journal: {
          write: async (entry) => {
            journal.push(entry.phase);
          },
        },
        onProgress: (event) => {
          if (event.phase === "committing") {
            blockedCancellation =
              !event.canCancel && journal.at(-1) === "commit-pending";
            controller.abort();
          }
        },
      },
    );
    assert.equal(report.status, "success", JSON.stringify(report));
    assert.equal(report.transaction, "committed");
    assert.equal(blockedCancellation, true);
    assert.deepEqual(journal, [
      "running",
      "write-pending",
      "commit-pending",
      "finished",
    ]);
    assert.equal(report.counts.persisted, 1);
    assert.equal(report.tables[0].persisted, 1);
    const [rows] = await admin.query("SELECT COUNT(*) AS n FROM op_commit");
    assert.equal(rows[0].n, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failure to journal the commit rolls back data and reports leftover DDL", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-op-rollback-"));
  const file = join(dir, "input.cbrf");
  try {
    await writeFile(
      file,
      database +
        '\n@op_rollback\n|id INT PRIMARY KEY\n---\n|op_rollback|\n|id\n---\n!"1"\n---\n',
    );
    const report = await runOperation(
      { operation: "import", file, connection: options, confirmed: true },
      {
        journal: {
          write: async (entry) => {
            if (entry.phase === "commit-pending")
              throw new Error("private-journal-raw-error");
          },
        },
      },
    );
    assert.equal(report.status, "failed", JSON.stringify(report));
    assert.equal(report.transaction, "rolled-back");
    assert.equal(report.diagnostics[0].code, "OPERATION_JOURNAL_ERROR");
    assert.deepEqual(report.remainingTables, ["op_rollback"]);
    assert.equal(report.counts.persisted, 0);
    assert.equal(report.tables[0].persisted, 0);
    assert.ok(!JSON.stringify(report).includes("private-journal-raw-error"));
    const [rows] = await admin.query("SELECT COUNT(*) AS n FROM op_rollback");
    assert.equal(rows[0].n, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a profile tests mutual TLS with a client certificate and never persists secret material", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cbrf-mtls-profile-"));
  const caFile = join(directory, "ca.pem");
  const certFile = join(directory, "client.pem");
  const keyFile = join(directory, "key.pem");
  const storePath = join(directory, "profiles.json");
  const user = "cbrf_profile_mtls";
  let created = false;
  try {
    assert.ok(process.env.CBRF_TEST_CA && process.env.CBRF_TEST_SERVER_NAME);
    assert.ok(
      process.env.CBRF_TEST_CLIENT_CERT_FILE &&
        process.env.CBRF_TEST_CLIENT_KEY_FILE,
    );
    await writeFile(caFile, process.env.CBRF_TEST_CA, { mode: 0o600 });
    await writeFile(
      certFile,
      await readFile(process.env.CBRF_TEST_CLIENT_CERT_FILE),
      {
        mode: 0o600,
      },
    );
    await writeFile(
      keyFile,
      await readFile(process.env.CBRF_TEST_CLIENT_KEY_FILE),
      { mode: 0o600 },
    );
    await admin.query("CREATE USER 'cbrf_profile_mtls'@'%' REQUIRE X509");
    created = true;
    await admin.query("GRANT SELECT ON ??.* TO 'cbrf_profile_mtls'@'%'", [
      database,
    ]);
    const draft = {
      name: "Isolated mTLS",
      host,
      port,
      user,
      transport: {
        mode: "tls",
        caFile,
        certFile,
        keyFile,
        serverName: process.env.CBRF_TEST_SERVER_NAME,
      },
    };
    const profiles = new ProfileStore(storePath);
    const allowed = await profiles.create(draft, { database });
    assert.equal(allowed.transport.mode, "tls");
    const persisted = await readFile(storePath, "utf8");
    assert.ok(!persisted.includes("BEGIN PRIVATE KEY"));
    assert.ok(!persisted.includes("BEGIN CERTIFICATE"));
    await assert.rejects(
      profiles.update(
        allowed.id,
        {
          ...draft,
          transport: {
            mode: "tls",
            caFile,
            serverName: process.env.CBRF_TEST_SERVER_NAME,
          },
        },
        { database },
      ),
      (error) => error?.diagnostic?.code === "TLS_ERROR",
    );
    assert.equal(await readFile(storePath, "utf8"), persisted);
  } finally {
    if (created) await admin.query("DROP USER 'cbrf_profile_mtls'@'%'");
    await rm(directory, { recursive: true, force: true });
  }
});

test("import confirmation cannot be reused if the on-disk input changes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-confirmed-input-"));
  const file = join(dir, "source.cbrf");
  try {
    const original =
      database +
      '\n@op_confirmed_hash\n|id INT PRIMARY KEY\n---\n|op_confirmed_hash|\n|id\n---\n!"1"\n---\n';
    await writeFile(file, original.replace('!"1"', '!"2"'));
    const report = await runOperation({
      operation: "import",
      file,
      connection: options,
      confirmed: true,
      expectedSourceSha256: createHash("sha256").update(original).digest("hex"),
    });
    assert.equal(report.status, "failed", JSON.stringify(report));
    assert.equal(report.diagnostics[0].code, "INPUT_CHANGED");
    assert.equal(await adapter.table("op_confirmed_hash"), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("CBRF 2.0 object profile examples compile and expose metadata on real MySQL", async () => {
  const connection = await mysql.createConnection({
    host,
    port,
    user: "root",
    database,
    multipleStatements: false,
  });
  const sqlMode = "ANSI_QUOTES,NO_BACKSLASH_ESCAPES";
  try {
    await connection.query(
      "CREATE TABLE spec_items (id INT PRIMARY KEY, label VARCHAR(40) NOT NULL, active INT NOT NULL) ENGINE=InnoDB",
    );

    const fixture = await readFile(
      new URL("./fixtures/format-v2/mysql-object-spec.cbrf", import.meta.url),
      "utf8",
    );
    // Fixture glue only: the names and options below are fixed test constants.
    // Product parsing and SQL compilation are intentionally not used here.
    const expected = [
      [
        "view@spec_active",
        "CREATE ALGORITHM=UNDEFINED SQL SECURITY INVOKER VIEW spec_active",
      ],
      ["trigger@spec_before", "CREATE TRIGGER spec_before"],
      ["trigger@spec_before_second", "CREATE TRIGGER spec_before_second"],
      ["procedure@spec_sum", "CREATE PROCEDURE spec_sum"],
      ["function@spec_double", "CREATE FUNCTION spec_double"],
    ];
    const blocks = fixture.split("\n---\n").filter((block) => block.trim());
    assert.equal(blocks.length, expected.length);
    for (const [index, [header, create]] of expected.entries()) {
      const fileLines = blocks[index].split("\n");
      if (index === 0) {
        assert.deepEqual(fileLines.splice(0, 2), [database, "%CBRF 2.0"]);
      }
      assert.equal(fileLines.shift(), header);
      const sqlLines = fileLines.filter((line) => !line.startsWith("|%"));
      assert.ok(sqlLines.every((line) => line.startsWith("|")));
      if (header === "procedure@spec_sum") {
        await connection.query("SET SESSION sql_mode = ?", [sqlMode]);
      }
      await connection.query(
        create + " " + sqlLines.map((line) => line.slice(1)).join("\n"),
      );
    }

    const inventory = (await adapter.listSqlObjects()).filter(({ name }) =>
      name.startsWith("spec_"),
    );
    assert.deepEqual(
      inventory.map(({ kind, name }) => [kind, name]),
      [
        ["function", "spec_double"],
        ["procedure", "spec_sum"],
        ["trigger", "spec_before"],
        ["trigger", "spec_before_second"],
        ["view", "spec_active"],
      ],
    );
    const results = [];
    for (const ref of inventory) {
      const result = await adapter.sqlObject(ref);
      assert.equal(
        result.status,
        "available",
        JSON.stringify({ object: result.object, reason: result.reason }),
      );
      results.push(result);
    }
    const [fn, proc, first, second, viewMeta] = results;
    assert.equal(fn.definition.kind, "function");
    assert.ok(proc.context.sqlMode.includes("ANSI_QUOTES"));
    assert.ok(proc.context.sqlMode.includes("NO_BACKSLASH_ESCAPES"));
    assert.equal(first.context.actionOrder, 1);
    assert.equal(second.context.actionOrder, 2);
    assert.equal(viewMeta.definition.security, "INVOKER");
    assert.equal(viewMeta.context.sqlMode, undefined);

    await connection.query("CREATE USER 'cbrf_object_reader'@'%'");
    let restricted;
    try {
      await connection.query(
        "GRANT SELECT ON cbrf_stage1.spec_items TO 'cbrf_object_reader'@'%'",
      );
      await connection.query(
        "GRANT EXECUTE ON PROCEDURE cbrf_stage1.spec_sum TO 'cbrf_object_reader'@'%'",
      );
      restricted = await MySQLAdapter.connect({
        ...options,
        user: "cbrf_object_reader",
      });
      const hidden = await restricted.sqlObject({
        kind: "procedure",
        name: "spec_sum",
      });
      assert.equal(hidden.status, "unavailable");
      assert.equal(hidden.reason, "hidden-definition");
    } finally {
      await restricted?.close();
      await connection.query("DROP USER 'cbrf_object_reader'@'%'");
    }

    const output = await mkdtemp(join(tmpdir(), "cbrf-v2-real-export-"));
    try {
      const file = join(output, "example.cbrf");
      const source = await MySQLExportSession.connect(options);
      const exported = await exportFile(file, source, {
        mode: "structure",
        version: "2.0",
        tables: ["spec_items"],
        objects: inventory,
        dependencyPolicy: "exclude",
      });
      assert.equal(exported.status, "exported");
      assert.equal(exported.objects.length, 5);
      const planned = await planImportFile(file, adapter, {
        sqlObjectPolicy: { allowDynamicDependencies: true },
      });
      try {
        assert.equal(
          planned.status,
          "ready",
          JSON.stringify(planned.diagnostics),
        );
        assert.ok(
          planned.objects.every(({ status }) => status === "equivalent"),
        );
        assert.equal((await planned.checkFreshness()).status, "current");
      } finally {
        await planned.dispose();
      }
      const parsed = await parseFile(file);
      try {
        assert.equal(parsed.version, "2.0");
        assert.equal(parsed.objects.length, 5);
        assert.equal(parsed.definitions[0].table, "spec_items");
        const normalizer = parsed.objects.find(
          (object) => object.name === "spec_before",
        );
        assert.ok(
          normalizer.fragments.some(({ text }) => text.includes("TRIM")),
        );
      } finally {
        await parsed.dispose();
      }
    } finally {
      await rm(output, { recursive: true, force: true });
    }

    const [[view]] = await connection.query("SHOW CREATE VIEW spec_active");
    assert.match(view["Create View"], /ALGORITHM=UNDEFINED/i);
    assert.match(view["Create View"], /SQL SECURITY INVOKER/i);
    assert.equal(view.character_set_client, "utf8mb4");
    assert.ok(view.collation_connection);
    const [[procedure]] = await connection.query(
      "SHOW CREATE PROCEDURE spec_sum",
    );
    assert.match(procedure["Create Procedure"], /INOUT\s+/i);
    for (const mode of sqlMode.split(",")) {
      assert.ok(procedure.sql_mode.split(",").includes(mode));
    }
    assert.ok(procedure["Database Collation"]);
    const [[routine]] = await connection.query(
      "SHOW CREATE FUNCTION spec_double",
    );
    assert.match(routine["Create Function"], /RETURNS\s+int/i);
    const [[trigger]] = await connection.query(
      "SHOW CREATE TRIGGER spec_before",
    );
    assert.match(trigger["SQL Original Statement"], /FOR EACH ROW/i);
    const [order] = await connection.query(
      "SELECT TRIGGER_NAME, ACTION_ORDER FROM INFORMATION_SCHEMA.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND EVENT_OBJECT_TABLE = 'spec_items' ORDER BY ACTION_ORDER",
      [database],
    );
    assert.deepEqual(
      order.map((row) => [row.TRIGGER_NAME, Number(row.ACTION_ORDER)]),
      [
        ["spec_before", 1],
        ["spec_before_second", 2],
      ],
    );

    // Execute only these hand-authored fixtures on the verified isolated server.
    await connection.query("INSERT INTO spec_items VALUES (1, ' test ', 1)");
    const [[row]] = await connection.query("SELECT label FROM spec_active");
    assert.equal(row.label, "test!");
    const [[twice]] = await connection.query("SELECT spec_double(4) AS value");
    assert.equal(twice.value, 8);
    await connection.query("SET @spec_bonus = 2");
    await connection.query("CALL spec_sum(1, @spec_len, @spec_bonus)");
    const [[result]] = await connection.query(
      "SELECT @spec_len AS len, @spec_bonus AS bonus",
    );
    assert.deepEqual([Number(result.len), Number(result.bonus)], [5, 3]);
  } finally {
    try {
      await connection.query("DROP VIEW IF EXISTS spec_active");
      await connection.query("DROP PROCEDURE IF EXISTS spec_sum");
      await connection.query("DROP FUNCTION IF EXISTS spec_double");
      await connection.query("DROP TABLE IF EXISTS spec_items");
    } finally {
      await connection.end();
    }
  }
});

test("CBRF 2.0 creates four kinds on an isolated server and skips equivalent objects on retry", async () => {
  const path = await mkdtemp(join(tmpdir(), "cbrf-v2-real-create-"));
  try {
    const input = join(path, "create.cbrf");
    await writeFile(
      input,
      [
        database,
        "%CBRF 2.0",
        "@v2_created_table",
        "|id INT NOT NULL PRIMARY KEY",
        "---",
        "view@v2_created_view",
        "|AS SELECT id FROM v2_created_table",
        "---",
        "trigger@v2_created_trigger",
        "|BEFORE INSERT ON v2_created_table FOR EACH ROW SET NEW.id = NEW.id",
        "---",
        "procedure@v2_created_procedure",
        "|() SELECT 1",
        "---",
        "function@v2_created_function",
        "|() RETURNS INT DETERMINISTIC NO SQL RETURN 7",
        "---",
        "",
      ].join("\n"),
    );
    const first = await planImportFile(input, adapter);
    assert.equal(first.status, "ready", JSON.stringify(first.diagnostics));
    const execution = await MySQLImportSession.connect(options);
    assert.equal(
      (await first.checkFreshness(execution.adapter)).status,
      "current",
    );
    const failureEvidence = [];
    for (const phase of ["createTable", "createSqlObject"]) {
      const action = execution[phase].bind(execution);
      execution[phase] = async (input) => {
        try {
          return await action(input);
        } catch (error) {
          failureEvidence.push([
            phase,
            input.ref?.kind,
            error.objectCreateStage,
            error.serverCode,
          ]);
          throw error;
        }
      };
    }
    const result = await executeImport(first, execution);
    assert.equal(
      result.status,
      "SUCCESS",
      JSON.stringify({ diagnostics: result.diagnostics, failureEvidence }),
    );
    assert.equal(result.createdObjects.length, 4);
    assert.deepEqual(result.createdTables, ["v2_created_table"]);
    assert.equal(result.transaction, "not-started");

    // Re-export to obtain MySQL's normalized SQL and prove retry is a no-op.
    const normalized = join(path, "normalized.cbrf");
    await exportFile(normalized, await MySQLExportSession.connect(options), {
      mode: "structure",
      version: "2.0",
      tables: ["v2_created_table"],
      objects: result.createdObjects,
      dependencyPolicy: "exclude",
    });
    const retry = await planImportFile(normalized, adapter);
    assert.equal(retry.status, "ready", JSON.stringify(retry.diagnostics));
    const repeated = await executeImport(
      retry,
      await MySQLImportSession.connect(options),
    );
    assert.equal(
      repeated.status,
      "SUCCESS",
      JSON.stringify(repeated.diagnostics),
    );
    assert.deepEqual(repeated.createdObjects, []);
    assert.deepEqual(repeated.createdTables, []);
    const [[output]] = await admin.query(
      "SELECT v2_created_function() AS value",
    );
    assert.equal(output.value, 7);
  } finally {
    await admin.query("DROP VIEW IF EXISTS v2_created_view");
    await admin.query("DROP FUNCTION IF EXISTS v2_created_function");
    await admin.query("DROP PROCEDURE IF EXISTS v2_created_procedure");
    await admin.query("DROP TABLE IF EXISTS v2_created_table");
    await rm(path, { recursive: true, force: true });
  }
});

test("CBRF 2.0 restores rows before creating ordered triggers and reports post-commit failure", async () => {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-v2-snapshot-"));
  const file = join(temp, "snapshot.cbrf");
  try {
    await writeFile(
      file,
      [
        database,
        "%CBRF 2.0",
        "@v2_snap_items",
        "|id INT NOT NULL PRIMARY KEY",
        "---",
        "@v2_snap_audit",
        "|marker INT NOT NULL PRIMARY KEY",
        "---",
        "view@v2_snap_view",
        "|AS SELECT id FROM v2_snap_items",
        "---",
        "trigger@v2_snap_second",
        "|%ACTION_ORDER 2",
        "|AFTER INSERT ON v2_snap_items FOR EACH ROW INSERT INTO v2_snap_audit (marker) VALUES (20)",
        "---",
        "trigger@v2_snap_first",
        "|%ACTION_ORDER 1",
        "|AFTER INSERT ON v2_snap_items FOR EACH ROW INSERT INTO v2_snap_audit (marker) VALUES (10)",
        "---",
        "|v2_snap_items|",
        "|id",
        "---",
        '!"1"',
        "---",
        "",
      ].join("\n"),
    );
    const first = await planImportFile(file, adapter);
    assert.equal(first.status, "ready", JSON.stringify(first.diagnostics));
    const phases = [];
    const result = await executeImport(
      first,
      await MySQLImportSession.connect(options),
      {
        onPhase: (phase) => phases.push(phase),
        beforeCreate: async (name) => {
          if (name === "trigger:v2_snap_second")
            throw Error("Injected after commit and first trigger");
        },
      },
    );
    assert.equal(result.status, "FAILED", JSON.stringify(result.diagnostics));
    assert.equal(
      result.transaction,
      "committed",
      JSON.stringify(result.diagnostics),
    );
    assert.equal(result.persistedRecords, 1);
    assert.ok(
      result.warnings.includes("CBRF_V2_ROWS_COMMITTED_TRIGGERS_INCOMPLETE"),
    );
    assert.deepEqual(
      result.createdObjects.map(({ name }) => name),
      ["v2_snap_view", "v2_snap_first"],
    );
    assert.ok(
      phases.indexOf("committing") < phases.indexOf("creating-triggers"),
    );
    assert.deepEqual(
      (await admin.query("SELECT marker FROM v2_snap_audit"))[0],
      [],
    );
    const [[restored]] = await admin.query("SELECT id FROM v2_snap_view");
    assert.equal(restored.id, 1);
    const blocked = await planImportFile(file, adapter);
    assert.ok(
      blocked.diagnostics.some(
        ({ code }) => code === "CBRF_V2_EXISTING_TRIGGERS",
      ),
    );
    await blocked.dispose();

    const continuation = join(temp, "triggers-only.cbrf");
    await writeFile(
      continuation,
      [
        database,
        "%CBRF 2.0",
        "trigger@v2_snap_second",
        "|%ACTION_ORDER 2",
        "|AFTER INSERT ON v2_snap_items FOR EACH ROW INSERT INTO v2_snap_audit (marker) VALUES (20)",
        "---",
        "",
      ].join("\n"),
    );
    const continued = await executeImport(
      await planImportFile(continuation, adapter),
      await MySQLImportSession.connect(options),
    );
    assert.equal(
      continued.status,
      "SUCCESS",
      JSON.stringify(continued.diagnostics),
    );
    assert.equal(continued.transaction, "not-started");
    assert.deepEqual(continued.createdObjects, [
      { kind: "trigger", name: "v2_snap_second" },
    ]);
    assert.deepEqual(
      (await admin.query("SELECT marker FROM v2_snap_audit"))[0],
      [],
    );

    // Cleanup only this synthetic fixture, then prove a successful complete load.
    await admin.query("DROP VIEW v2_snap_view");
    await admin.query("DROP TABLE v2_snap_items");
    await admin.query("DROP TABLE v2_snap_audit");
    const complete = await executeImport(
      await planImportFile(file, adapter),
      await MySQLImportSession.connect(options),
    );
    assert.equal(
      complete.status,
      "SUCCESS",
      JSON.stringify(complete.diagnostics),
    );
    assert.equal(complete.persistedRecords, 1);
    const [order] = await admin.query(
      "SELECT TRIGGER_NAME, ACTION_ORDER FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=? AND EVENT_OBJECT_TABLE='v2_snap_items' ORDER BY ACTION_ORDER",
      [database],
    );
    assert.deepEqual(
      order.map((row) => [row.TRIGGER_NAME, Number(row.ACTION_ORDER)]),
      [
        ["v2_snap_first", 1],
        ["v2_snap_second", 2],
      ],
    );
    assert.deepEqual(
      (await admin.query("SELECT marker FROM v2_snap_audit"))[0],
      [],
    );
    const normalDml = join(temp, "normal-dml.cbrf");
    await writeFile(
      normalDml,
      [
        database,
        "%CBRF 2.0",
        "|v2_snap_items|",
        "|id",
        "---",
        '!"2"',
        "---",
        "",
      ].join("\n"),
    );
    const request = {
      file: normalDml,
      connection: options,
      databaseFromFile: true,
    };
    const noConsent = await runOperation({ ...request, operation: "dry-run" });
    assert.equal(noConsent.status, "failed");
    assert.ok(
      noConsent.diagnostics.some(
        ({ code }) => code === "CBRF_V2_EXISTING_TRIGGERS",
      ),
    );
    const sqlObjectPolicy = { allowExistingTriggers: true };
    const optIn = await runOperation({
      ...request,
      operation: "dry-run",
      sqlObjectPolicy,
    });
    assert.equal(optIn.status, "success", JSON.stringify(optIn.diagnostics));
    assert.equal(optIn.version, "2.0");
    assert.equal(optIn.database, database);
    const withTriggers = await runOperation({
      ...request,
      operation: "import",
      sqlObjectPolicy,
      confirmed: true,
      expectedSourceSha256: createHash("sha256")
        .update(await readFile(normalDml))
        .digest("hex"),
    });
    assert.equal(
      withTriggers.status,
      "success",
      JSON.stringify(withTriggers.diagnostics),
    );
    assert.ok(withTriggers.warnings.includes("CBRF_V2_EXISTING_TRIGGERS"));
    assert.deepEqual(
      (
        await admin.query("SELECT marker FROM v2_snap_audit ORDER BY marker")
      )[0].map(({ marker }) => marker),
      [10, 20],
    );
  } finally {
    await admin.query("DROP VIEW IF EXISTS v2_snap_view");
    await admin.query("DROP TABLE IF EXISTS v2_snap_items");
    await admin.query("DROP TABLE IF EXISTS v2_snap_audit");
    await rm(temp, { recursive: true, force: true });
  }
});

test("CBRF 2.0 applies strict, skip and update row modes with rollback", async () => {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-v2-data-modes-"));
  const file = join(temp, "data.cbrf");
  try {
    await admin.query(
      "CREATE TABLE v2_row_modes (id INT NOT NULL PRIMARY KEY, label VARCHAR(50) NOT NULL) ENGINE=InnoDB",
    );
    await admin.query("INSERT INTO v2_row_modes VALUES (1, 'original')");
    const run = async (rows, extra = {}) => {
      await writeFile(file, [database, "%CBRF 2.0", ...rows, ""].join("\n"));
      const plan = await planImportFile(file, adapter);
      assert.equal(plan.status, "ready", JSON.stringify(plan.diagnostics));
      return executeImport(
        plan,
        await MySQLImportSession.connect(options),
        extra,
      );
    };
    const mode = (suffix, values) => [
      "|v2_row_modes|" + suffix,
      "|id",
      "|label",
      "---",
      ...values.flatMap(([id, label]) => [
        '!"' + id + '"',
        '!"' + label + '"',
        "---",
      ]),
    ];
    const invalid = await run(
      mode("", [
        [2, "undo"],
        [1, "conflict"],
      ]),
    );
    assert.equal(invalid.status, "FAILED");
    assert.equal(invalid.transaction, "rolled-back");
    assert.equal(invalid.persistedRecords, 0);
    const success = await run([
      ...mode("?", [
        [1, "keep"],
        [2, "新"],
      ]),
      ...mode("+", [[1, "update"]]),
    ]);
    assert.equal(
      success.status,
      "SUCCESS",
      JSON.stringify(success.diagnostics),
    );
    assert.equal(success.insertedRecords, 1);
    assert.equal(success.skippedRecords, 1);
    assert.equal(success.updatedRecords, 1);
    assert.equal(success.persistedRecords, 2);
    const [rows] = await admin.query(
      "SELECT id, label FROM v2_row_modes ORDER BY id",
    );
    assert.deepEqual(
      rows.map(({ id, label }) => [id, label]),
      [
        [1, "update"],
        [2, "新"],
      ],
    );
  } finally {
    await admin.query("DROP TABLE IF EXISTS v2_row_modes");
    await rm(temp, { recursive: true, force: true });
  }
});

test("CBRF 2.0 round-trips schema, rows and SQL behavior between Oracle MySQL servers", async () => {
  const targetPort = Number(process.env.CBRF_TEST_TARGET_PORT);
  assert.ok(
    Number.isInteger(targetPort) && targetPort > 0 && targetPort !== port,
  );
  const targetOptions = { ...options, port: targetPort };
  const path = await mkdtemp(join(tmpdir(), "cbrf-v2-server-roundtrip-"));
  const file = join(path, "source.cbrf");
  const replica = join(path, "replica.cbrf");
  const client = (endpoint) =>
    mysql.createConnection({
      host,
      port: endpoint,
      user: "root",
      password: "",
      database,
      multipleStatements: false,
      supportBigNumbers: true,
      bigNumberStrings: true,
    });
  const start = await client(port);
  const finish = await client(targetPort);
  const readOnly = await MySQLAdapter.connect(targetOptions);
  const settings = {
    version: "2.0",
    mode: "both",
    tables: ["rt_child", "rt_audit"],
    objects: roundTripRefs,
    dependencyPolicy: "include",
  };
  const summary = async (server) =>
    (
      await server.query(
        "SELECT DATABASE() AS db, VERSION() AS version, @@server_uuid AS uuid",
      )
    )[0][0];
  const inventory = async (server) =>
    (
      await server.query(
        "SELECT TABLE_NAME FROM information_schema.TABLES WHERE BINARY TABLE_SCHEMA=BINARY ? ORDER BY TABLE_NAME",
        [database],
      )
    )[0].map(({ TABLE_NAME }) => TABLE_NAME);
  const preserve = async (connection) => {
    const [[view]] = await connection.query(
      "SELECT label, adjusted FROM rt_labels",
    );
    await connection.query("SET @rt_running=9");
    await connection.query("CALL rt_accumulate(7, @rt_doubled, @rt_running)");
    const [[routine]] = await connection.query(
      "SELECT @rt_doubled AS doubled, @rt_running AS running",
    );
    return { view, routine };
  };
  const triggerBehavior = async (connection) => {
    await connection.query(
      "INSERT INTO rt_child VALUES (19, 1, 0.000000, 'Триггеры')",
    );
    const [[child]] = await connection.query(
      "SELECT label, score FROM rt_child WHERE id=19",
    );
    const [audit] = await connection.query(
      "SELECT phase FROM rt_audit WHERE child_id=19 ORDER BY phase",
    );
    const [order] = await connection.query(
      "SELECT TRIGGER_NAME, ACTION_ORDER FROM information_schema.TRIGGERS WHERE BINARY TRIGGER_SCHEMA=BINARY ? AND EVENT_OBJECT_TABLE='rt_child' ORDER BY ACTION_TIMING, ACTION_ORDER",
      [database],
    );
    return {
      child,
      audit,
      order: order.map(({ TRIGGER_NAME, ACTION_ORDER }) => [
        TRIGGER_NAME,
        Number(ACTION_ORDER),
      ]),
    };
  };
  try {
    const sourceInfo = await summary(start);
    const targetInfo = await summary(finish);
    assert.equal(sourceInfo.db, database);
    assert.equal(targetInfo.db, database);
    assert.notEqual(sourceInfo.uuid, targetInfo.uuid);
    await start.query(
      "SET SESSION sql_mode = 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION'",
    );
    await start.query("SET NAMES utf8mb4 COLLATE utf8mb4_0900_ai_ci");
    for (const statement of [
      ...roundTripDdl,
      ...seedRoundTrip,
      ...roundTripObjects,
    ])
      await start.query(statement);
    const exported = await exportFile(
      file,
      await MySQLExportSession.connect(options),
      settings,
    );
    assert.equal(exported.status, "exported");
    assert.deepEqual(exported.tables, ["rt_audit", "rt_child", "rt_parent"]);
    assert.equal(exported.rows, 3);
    assert.equal(exported.objects.length, roundTripRefs.length);
    assert.deepEqual(exported.omittedDependencies, []);

    // A conflicting destination must not be modified, even if execution is requested.
    await finish.query("CREATE VIEW rt_detail AS SELECT -1 AS id");
    const conflict = await planImportFile(file, readOnly);
    assert.notEqual(conflict.status, "ready");
    const refused = await executeImport(
      conflict,
      await MySQLImportSession.connect(targetOptions),
    );
    assert.deepEqual(refused.createdTables, []);
    assert.deepEqual(await inventory(finish), ["rt_detail"]);
    await finish.query("DROP VIEW rt_detail");

    const planned = await planImportFile(file, readOnly);
    assert.equal(planned.status, "ready", JSON.stringify(planned.diagnostics));
    assert.deepEqual(await inventory(finish), []);
    const result = await executeImport(
      planned,
      await MySQLImportSession.connect(targetOptions),
    );
    assert.equal(result.status, "SUCCESS", JSON.stringify(result.diagnostics));
    assert.equal(result.persistedRecords, 3);
    assert.equal(result.createdObjects.length, roundTripRefs.length);
    const [[audit]] = await finish.query("SELECT COUNT(*) AS n FROM rt_audit");
    assert.equal(String(audit.n), "1");

    const exportedAgain = await exportFile(
      replica,
      await MySQLExportSession.connect(targetOptions),
      settings,
    );
    assert.equal(exportedAgain.status, "exported");
    assert.deepEqual(
      await readFile(replica),
      await readFile(file),
      "Canonical structure, data and object metadata must round-trip exactly",
    );
    const returned = await preserve(finish);
    assert.deepEqual(returned, await preserve(start));
    assert.equal(returned.view.adjusted, "123456789013.123457");
    assert.equal(Number(returned.routine.doubled), 14);
    assert.equal(Number(returned.routine.running), 23);
    const triggers = await triggerBehavior(finish);
    assert.deepEqual(triggers, await triggerBehavior(start));
    assert.equal(triggers.child.label, "Триггеры");
    assert.equal(triggers.child.score, "2.000000");
    assert.deepEqual(
      triggers.audit.map(({ phase }) => phase),
      [1, 2],
    );

    const toCancel = join(path, "cancel.cbrf");
    await writeFile(
      toCancel,
      [
        database,
        "%CBRF 2.0",
        "|rt_parent|",
        "|id",
        "|label",
        "---",
        '!"2"',
        '!"rollback"',
        "---",
        "",
      ].join("\n"),
    );
    const pending = await planImportFile(toCancel, readOnly);
    assert.equal(pending.status, "ready", JSON.stringify(pending.diagnostics));
    const controller = new AbortController();
    const cancelled = await executeImport(
      pending,
      await MySQLImportSession.connect(targetOptions),
      {
        signal: controller.signal,
        beforeCommit: async () => {
          controller.abort();
        },
      },
    );
    assert.equal(cancelled.status, "CANCELLED");
    assert.equal(cancelled.transaction, "rolled-back");
    assert.equal(cancelled.persistedRecords, 0);
    const [[count]] = await finish.query(
      "SELECT COUNT(*) AS n FROM rt_parent WHERE id=2",
    );
    assert.equal(String(count.n), "0");
  } finally {
    await readOnly.close();
    await Promise.all([start.end(), finish.end()]);
    await rm(path, { recursive: true, force: true });
  }
});

test("the documented CBRF 2.0 sample imports into its named test schema", async () => {
  const name = "demo_cbrf";
  const file = fileURLToPath(
    new URL("../examples/tasks-v2.cbrf", import.meta.url),
  );
  await admin.query("CREATE DATABASE demo_cbrf");
  try {
    const target = { ...options, database: name };
    const request = { file, connection: target, databaseFromFile: true };
    const preview = await runOperation({ ...request, operation: "dry-run" });
    assert.equal(
      preview.status,
      "success",
      JSON.stringify(preview.diagnostics),
    );
    assert.equal(preview.database, name);
    assert.equal(preview.plannedObjects.length, 4);
    assert.equal(
      preview.plannedObjects.find(({ name }) => name === "task_list").security,
      "INVOKER",
    );
    const result = await runOperation({
      ...request,
      operation: "import",
      confirmed: true,
      expectedSourceSha256: createHash("sha256")
        .update(await readFile(file))
        .digest("hex"),
    });
    assert.equal(result.status, "success", JSON.stringify(result.diagnostics));
    assert.equal(result.counts.persisted, 1);
    const [[row]] = await admin.query(
      "SELECT id, title FROM demo_cbrf.task_list",
    );
    assert.equal(row.id, 1);
    assert.equal(row.title, "Проверить CBRF");
    const [[routine]] = await admin.query("SELECT demo_cbrf.double_id(3) AS n");
    assert.equal(routine.n, 6);
  } finally {
    await admin.query("DROP DATABASE demo_cbrf");
  }
});
