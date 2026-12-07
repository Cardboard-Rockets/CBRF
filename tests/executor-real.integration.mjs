import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import mysql from "mysql2/promise";
import {
  planImportFile,
  executeImport,
  MySQLImportSession,
} from "../packages/core/dist/index.js";

/** Real server tests. All admin DDL/DML here belongs solely to the isolated test database. */
export function registerExecutorTests({
  getAdmin,
  getAdapter,
  options,
  database,
}) {
  const select = (name, values) =>
    `|${name}|\n|id\n---\n${values.map((v) => `!"${v}"\n---\n`).join("")}`;
  async function run(
    body,
    configure,
    executionOptions,
    sessionOptions = options,
  ) {
    const directory = await mkdtemp(join(tmpdir(), "cbrf-real-executor-"));
    const path = join(directory, "input.cbrf");
    let plan, session;
    try {
      await writeFile(path, database + "\n" + body);
      plan = await planImportFile(path, getAdapter());
      assert.equal(plan.status, "ready", JSON.stringify(plan.diagnostics));
      session = await MySQLImportSession.connect(sessionOptions);
      await configure?.({ plan, session });
      return await executeImport(plan, session, executionOptions);
    } finally {
      await session?.close();
      await plan?.dispose();
      await rm(directory, { recursive: true, force: true });
    }
  }
  async function count(name) {
    const [rows] = await getAdmin().query("SELECT COUNT(*) AS n FROM ??", [
      name,
    ]);
    return rows[0].n;
  }
  async function blocker() {
    return mysql.createConnection({
      host: options.host,
      port: options.port,
      user: options.user,
      password: options.password,
      database,
    });
  }
  async function awaitWaiting(name) {
    for (let attempt = 0; attempt < 200; attempt++) {
      const [rows] = await getAdmin().query(
        "SELECT 1 FROM performance_schema.data_lock_waits w JOIN performance_schema.data_locks l ON l.ENGINE=w.ENGINE AND l.ENGINE_LOCK_ID=w.REQUESTING_ENGINE_LOCK_ID WHERE BINARY l.OBJECT_SCHEMA=BINARY ? AND BINARY l.OBJECT_NAME=BINARY ? LIMIT 1",
        [database, name],
      );
      if (rows.length) {
        await delay(30);
        return;
      }
      await delay(25);
    }
    throw new Error("Synthetic import did not reach its blocking INSERT");
  }
  test("executor imports existing table and confirms stored rows", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_existing (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    const r = await run(select("exec_real_existing", [1, 2]));
    assert.equal(r.status, "SUCCESS");
    assert.equal(r.persistedRecords, 2);
    assert.equal(await count("exec_real_existing"), 2);
    assert.deepEqual(r.createdTables, []);
  });
  test("executor rolls back FK failure caused by concurrent parent deletion", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_fk_parent (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await getAdmin().query(
      "CREATE TABLE exec_real_fk_child (id INT PRIMARY KEY, FOREIGN KEY(id) REFERENCES exec_real_fk_parent(id)) ENGINE=InnoDB",
    );
    await getAdmin().query("INSERT INTO exec_real_fk_parent VALUES (1),(2)");
    const r = await run(select("exec_real_fk_child", [1, 2]), async () =>
      getAdmin().query("DELETE FROM exec_real_fk_parent WHERE id=2"),
    );
    assert.equal(r.status, "FAILED");
    assert.equal(r.transaction, "rolled-back");
    assert.equal(r.persistedRecords, 0);
    assert.equal(await count("exec_real_fk_child"), 0);
  });
  test("executor rolls back server type failure from a safe trigger", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_type (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await getAdmin().query(
      "CREATE TRIGGER exec_real_type_trigger BEFORE INSERT ON exec_real_type FOR EACH ROW SET NEW.id = 2147483648",
    );
    const r = await run(select("exec_real_type", [1]));
    assert.equal(r.status, "FAILED");
    assert.equal(r.persistedRecords, 0);
    assert.equal(await count("exec_real_type"), 0);
  });
  test("executor includes safe InnoDB trigger writes in confirmed rollback", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_trigger_source (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await getAdmin().query(
      "CREATE TABLE exec_real_trigger_target (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await getAdmin().query(
      "CREATE TRIGGER exec_real_trigger AFTER INSERT ON exec_real_trigger_source FOR EACH ROW INSERT INTO exec_real_trigger_target(id) VALUES (NEW.id)",
    );
    const r = await run(select("exec_real_trigger_source", [1, 1]));
    assert.equal(r.status, "FAILED");
    assert.equal(r.transaction, "rolled-back");
    assert.equal(await count("exec_real_trigger_source"), 0);
    assert.equal(await count("exec_real_trigger_target"), 0);
  });
  test("executor rejects unsafe MyISAM trigger effects before row writes", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_unsafe_source (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await getAdmin().query(
      "CREATE TABLE exec_real_unsafe_target (id INT PRIMARY KEY) ENGINE=MyISAM",
    );
    await getAdmin().query(
      "CREATE TRIGGER exec_real_unsafe_trigger AFTER INSERT ON exec_real_unsafe_source FOR EACH ROW INSERT INTO exec_real_unsafe_target(id) VALUES (NEW.id)",
    );
    const r = await run(select("exec_real_unsafe_source", [1]));
    assert.equal(r.status, "FAILED");
    assert.equal(r.transaction, "not-started");
    assert.equal(await count("exec_real_unsafe_source"), 0);
    assert.equal(await count("exec_real_unsafe_target"), 0);
  });
  test("executor rejects hidden trigger effects before row writes", async () => {
    const admin = getAdmin();
    await admin.query(
      "CREATE TABLE exec_hidden_source (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await admin.query(
      "CREATE TABLE exec_hidden_target (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await admin.query(
      "CREATE TRIGGER exec_hidden_trigger AFTER INSERT ON exec_hidden_source FOR EACH ROW INSERT INTO exec_hidden_target(id) VALUES (NEW.id)",
    );
    await admin.query("CREATE USER 'cbrf_hidden_writer'@'%'");
    const writerOptions = { ...options, user: "cbrf_hidden_writer" };
    let writer;
    try {
      await admin.query(
        "GRANT SELECT, INSERT ON ??.exec_hidden_source TO 'cbrf_hidden_writer'@'%'",
        [database],
      );
      writer = await mysql.createConnection({
        host: options.host,
        port: options.port,
        database,
        user: writerOptions.user,
        password: options.password,
      });
      const statement = "SHOW TRIGGERS LIKE 'exec_hidden_source'";
      const [visible] = await admin.query(statement);
      const [hidden] = await writer.query(statement);
      assert.equal(visible.length, 1);
      assert.equal(hidden.length, 0);
      const r = await run(
        select("exec_hidden_source", [1]),
        undefined,
        undefined,
        writerOptions,
      );
      assert.equal(r.status, "FAILED");
      assert.equal(r.transaction, "not-started");
      assert.equal(r.attemptedRecords, 0);
      assert.equal(await count("exec_hidden_source"), 0);
      assert.equal(await count("exec_hidden_target"), 0);
    } finally {
      await writer?.end();
      await admin.query("DROP USER 'cbrf_hidden_writer'@'%'");
    }
  });
  test("duplicate update resolves uniqueness after a concurrent insert commits", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_dup_concurrent (id INT PRIMARY KEY, score INT DEFAULT 1) ENGINE=InnoDB",
    );
    const lock = await blocker();
    let pending;
    try {
      await lock.beginTransaction();
      await lock.query("INSERT INTO exec_dup_concurrent VALUES (1,1)");
      pending = run(
        '|exec_dup_concurrent|+\n|id\n|score\n---\n!"1"\n!"8"\n---\n',
      );
      await awaitWaiting("exec_dup_concurrent");
      await lock.commit();
      const result = await pending;
      assert.equal(result.status, "SUCCESS", JSON.stringify(result));
      assert.equal(result.insertedRecords, 0);
      assert.equal(result.updatedRecords, 1);
      const [rows] = await getAdmin().query(
        "SELECT score FROM exec_dup_concurrent",
      );
      assert.equal(rows[0].score, 8);
    } finally {
      await lock.rollback().catch(() => {});
      await pending?.catch(() => {});
      await lock.end();
    }
  });
  test("executor cancels active waiting INSERT and confirms rollback", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_cancel (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    const lock = await blocker();
    const controller = new AbortController();
    let pending;
    try {
      await lock.beginTransaction();
      await lock.query("INSERT INTO exec_real_cancel VALUES (2)");
      pending = run(select("exec_real_cancel", [1, 2]), undefined, {
        signal: controller.signal,
      });
      await awaitWaiting("exec_real_cancel");
      controller.abort();
      const r = await pending;
      assert.equal(r.status, "CANCELLED");
      assert.equal(r.transaction, "rolled-back");
      assert.equal(r.persistedRecords, 0);
      await lock.rollback();
      assert.equal(await count("exec_real_cancel"), 0);
    } finally {
      controller.abort();
      await lock.rollback().catch(() => {});
      await pending?.catch(() => {});
      await lock.end();
    }
  });
  test("executor waits blocked work when cancellation control is unavailable", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_cancel_fallback (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    const lock = await blocker();
    const controller = new AbortController();
    let pending;
    try {
      await lock.beginTransaction();
      await lock.query("INSERT INTO exec_real_cancel_fallback VALUES (2)");
      pending = run(
        select("exec_real_cancel_fallback", [1, 2]),
        async ({ session }) => {
          session.cancelActive = async () => {
            throw new Error("Synthetic unavailable control connection");
          };
        },
        { signal: controller.signal },
      );
      await awaitWaiting("exec_real_cancel_fallback");
      controller.abort();
      await lock.rollback();
      const r = await pending;
      assert.equal(r.status, "CANCELLED");
      assert.equal(r.transaction, "rolled-back");
      assert.equal(await count("exec_real_cancel_fallback"), 0);
    } finally {
      controller.abort();
      await lock.rollback().catch(() => {});
      await pending?.catch(() => {});
      await lock.end();
    }
  });
  test("executor rolls back a real deadlock without automatic retry", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_deadlock_a (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    await getAdmin().query(
      "CREATE TABLE exec_real_deadlock_b (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    const lock = await blocker();
    let pending;
    try {
      await lock.beginTransaction();
      await lock.query(
        "INSERT INTO exec_real_deadlock_a VALUES " +
          Array.from({ length: 32 }, (_, i) => `(${i + 1})`).join(","),
      );
      pending = run(
        select("exec_real_deadlock_b", [1]) +
          select("exec_real_deadlock_a", [1]),
      );
      await awaitWaiting("exec_real_deadlock_a");
      await lock.query("INSERT INTO exec_real_deadlock_b VALUES (1)");
      const r = await pending;
      assert.equal(r.status, "FAILED");
      assert.equal(r.transaction, "rolled-back");
      assert.equal(r.persistedRecords, 0);
      await lock.rollback();
      assert.equal(await count("exec_real_deadlock_a"), 0);
      assert.equal(await count("exec_real_deadlock_b"), 0);
    } finally {
      await lock.rollback().catch(() => {});
      await pending?.catch(() => {});
      await lock.end();
    }
  });
  test("executor cancels active CREATE waiting on parent metadata without deleting prior objects", async () => {
    await getAdmin().query(
      "CREATE TABLE exec_real_ddl_parent (id INT PRIMARY KEY) ENGINE=InnoDB",
    );
    const lock = await blocker();
    const controller = new AbortController();
    let pending;
    try {
      pending = run(
        "@exec_real_ddl_cancel\n|id INT PRIMARY KEY\n|FOREIGN KEY (id) REFERENCES exec_real_ddl_parent (id)\n---\n",
        async ({ session }) => {
          const create = session.createTable.bind(session);
          session.createTable = async (definition) => {
            await lock.query("LOCK TABLES exec_real_ddl_parent WRITE");
            await create(definition);
          };
        },
        { signal: controller.signal },
      );
      let observed = false;
      for (let attempt = 0; attempt < 200; attempt++) {
        const [rows] = await getAdmin().query(
          "SELECT INFO FROM information_schema.PROCESSLIST WHERE STATE='Waiting for table metadata lock' AND INFO LIKE 'CREATE TABLE %exec_real_ddl_cancel%'",
        );
        if (rows.length) {
          observed = true;
          break;
        }
        await delay(25);
      }
      assert.equal(observed, true);
      controller.abort();
      const result = await pending;
      assert.equal(result.status, "CANCELLED");
      assert.equal(result.transaction, "not-started");
      assert.deepEqual(result.createdTables, []);
      assert.equal(await getAdapter().table("exec_real_ddl_cancel"), undefined);
      await lock.query("UNLOCK TABLES");
    } finally {
      controller.abort();
      await lock.query("UNLOCK TABLES").catch(() => {});
      await pending?.catch(() => {});
      await lock.end();
    }
  });
}
