import { expect, it, vi } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planImportFile } from "../packages/core/dist/planner.js";
import { executeImport } from "../packages/core/dist/executor.js";
const server = {
  version: "8.4.13",
  lowerCaseTableNames: 0,
  sqlMode: "STRICT_TRANS_TABLES",
  charset: "utf8mb4",
  collation: "utf8mb4_0900_ai_ci",
};
function metadata(name) {
  return {
    database: "db",
    name,
    server,
    table: {
      TABLE_TYPE: "BASE TABLE",
      ENGINE: "InnoDB",
      TABLE_COLLATION: "utf8mb4_0900_ai_ci",
      CHARACTER_SET_NAME: "utf8mb4",
      DATABASE_CHARACTER_SET: "utf8mb4",
      DATABASE_COLLATION: "utf8mb4_0900_ai_ci",
      TABLE_COMMENT: "",
      CREATE_OPTIONS: "",
    },
    columns: [
      {
        COLUMN_NAME: "id",
        COLUMN_TYPE: "int",
        IS_NULLABLE: "YES",
        COLUMN_DEFAULT: null,
        EXTRA: "",
        COLUMN_COMMENT: "",
        CHARACTER_SET_NAME: null,
        COLLATION_NAME: null,
        GENERATION_EXPRESSION: "",
      },
    ],
    indexes: [],
    foreignKeys: [],
    checks: [],
    partitions: [{ PARTITION_NAME: null }],
    createStatement: "",
  };
}
async function using(
  callback,
  body = '|t|\n|id\n---\n!"1"\n---\n!"2"\n---\n',
  missing = false,
) {
  const directory = await mkdtemp(join(tmpdir(), "cbrf-executor-test-"));
  const path = join(directory, "input.cbrf");
  const tables = missing ? {} : { t: metadata("t") };
  const calls = [];
  const adapter = {
    database: "db",
    server,
    checkDatabase: async () => true,
    table: async (name) =>
      tables[name] ? globalThis.structuredClone(tables[name]) : undefined,
    dependencyKey: async (_t, _c, v) => JSON.stringify(v),
    parentExists: async () => false,
    validatePlannedValue: async () => true,
  };
  const session = {
    adapter,
    preflight: vi.fn(async () => {
      calls.push("preflight");
    }),
    createTable: vi.fn(async (d) => {
      calls.push("create:" + d.table);
      tables[d.table] = metadata(d.table);
    }),
    begin: vi.fn(async () => {
      calls.push("begin");
    }),
    insert: vi.fn(async () => {
      calls.push("insert");
      return 1;
    }),
    commit: vi.fn(async () => {
      calls.push("commit");
    }),
    rollback: vi.fn(async () => {
      calls.push("rollback");
    }),
    cancelActive: vi.fn(async () => {
      calls.push("cancel");
    }),
    close: vi.fn(async () => {
      calls.push("close");
    }),
  };
  let plan;
  try {
    await writeFile(path, "db\n" + body);
    plan = await planImportFile(path, adapter, { tempRoot: directory });
    expect(plan.status).toBe("ready");
    await callback({ plan, session, calls, tables, path });
  } finally {
    await plan?.dispose();
    await rm(directory, { recursive: true, force: true });
  }
}
it("commits all records in one transaction and releases resources", async () =>
  using(async ({ plan, session, calls }) => {
    const r = await executeImport(plan, session, { batchSize: 1 });
    expect(r).toMatchObject({
      status: "SUCCESS",
      transaction: "committed",
      attemptedRecords: 2,
      insertedRecords: 2,
      persistedRecords: 2,
    });
    expect(calls).toEqual([
      "preflight",
      "begin",
      "insert",
      "insert",
      "commit",
      "close",
    ]);
    expect((await plan.checkFreshness()).status).toBe("unverifiable");
  }));
it("rolls back earlier writes and never counts them as persisted", async () =>
  using(async ({ plan, session }) => {
    session.insert
      .mockResolvedValueOnce(1)
      .mockRejectedValueOnce(new Error("synthetic secret row"));
    const r = await executeImport(plan, session);
    expect(r).toMatchObject({
      status: "FAILED",
      transaction: "rolled-back",
      insertedRecords: 1,
      persistedRecords: 0,
    });
    expect(session.rollback).toHaveBeenCalledOnce();
    expect(JSON.stringify(r)).not.toContain("synthetic secret row");
  }));
it("returns unknown outcome after loss during rollback", async () =>
  using(async ({ plan, session }) => {
    session.insert.mockRejectedValue(new Error("failure"));
    session.rollback.mockRejectedValue(new Error("lost"));
    expect(await executeImport(plan, session)).toMatchObject({
      status: "OUTCOME_UNKNOWN",
      transaction: "unknown",
      persistedRecords: null,
    });
  }));
it("never claims rollback after an unconfirmed COMMIT", async () =>
  using(async ({ plan, session }) => {
    session.commit.mockRejectedValue(new Error("lost response"));
    const r = await executeImport(plan, session);
    expect(r).toMatchObject({
      status: "OUTCOME_UNKNOWN",
      persistedRecords: null,
    });
    expect(session.rollback).not.toHaveBeenCalled();
    expect(r.warnings).toContain("MANUAL_DATABASE_VERIFICATION_REQUIRED");
  }));
it("ignores cancellation after COMMIT begins", async () =>
  using(async ({ plan, session }) => {
    const c = new AbortController();
    const r = await executeImport(plan, session, {
      signal: c.signal,
      onPhase: (p) => {
        if (p === "committing") c.abort();
      },
    });
    expect(r.status).toBe("SUCCESS");
    expect(session.cancelActive).not.toHaveBeenCalled();
  }));
it("stops new writes, waits cancellation and confirms rollback", async () =>
  using(async ({ plan, session, calls }) => {
    const c = new AbortController();
    session.insert.mockImplementation(async () => {
      calls.push("insert");
      c.abort();
      return 1;
    });
    const r = await executeImport(plan, session, { signal: c.signal });
    expect(r).toMatchObject({
      status: "CANCELLED",
      transaction: "rolled-back",
      insertedRecords: 1,
      persistedRecords: 0,
    });
    expect(session.insert).toHaveBeenCalledOnce();
    expect(calls.indexOf("cancel")).toBeLessThan(calls.indexOf("rollback"));
  }));
it("unavailable cancellation control still waits work and rolls back", async () =>
  using(async ({ plan, session }) => {
    const c = new AbortController();
    session.cancelActive.mockRejectedValue(new Error("no permission"));
    session.insert.mockImplementation(async () => {
      c.abort();
      return 1;
    });
    const r = await executeImport(plan, session, { signal: c.signal });
    expect(r.status).toBe("CANCELLED");
    expect(session.rollback).toHaveBeenCalledOnce();
  }));
it("rejects skip before any CREATE or data work", async () =>
  using(
    async ({ plan, session }) => {
      const r = await executeImport(plan, session);
      expect(r.status).toBe("FAILED");
      expect(session.createTable).not.toHaveBeenCalled();
      expect(session.begin).not.toHaveBeenCalled();
      expect(r.diagnostics[0].code).toBe("UNSUPPORTED_IMPORT_MODE");
    },
    '@future\n|id INT\n---\n|future|?\n|id\n---\n!"1"\n---\n',
    true,
  ));
it("rejects update before any database changes", async () =>
  using(async ({ plan, session }) => {
    expect((await executeImport(plan, session)).status).toBe("FAILED");
    expect(session.preflight).not.toHaveBeenCalled();
  }, '|t|+\n|id\n---\n!"1"\n---\n'));
it("rejects a stale source before data work", async () =>
  using(async ({ plan, session, path }) => {
    await writeFile(path, "changed");
    const r = await executeImport(plan, session);
    expect(r.status).toBe("FAILED");
    expect(session.begin).not.toHaveBeenCalled();
    expect(r.diagnostics[0].code).toBe("INPUT_CHANGED");
  }));
it("rejects forged ready objects", async () => {
  const session = { close: vi.fn(async () => {}) };
  const plan = { status: "ready", dispose: vi.fn(async () => {}) };
  const r = await executeImport(plan, session);
  expect(r.status).toBe("FAILED");
  expect(r.diagnostics[0].code).toBe("INVALID_IMPORT_PLAN");
});
it("keeps first CREATE when the next CREATE fails", async () =>
  using(
    async ({ plan, session, calls }) => {
      session.createTable
        .mockImplementationOnce(async (d) => {
          calls.push("create:" + d.table);
        })
        .mockRejectedValueOnce(new Error("create failure")); // first must be observable for freshness
      const original = session.adapter.table;
      session.adapter.table = async (name) =>
        name === "first" && session.createTable.mock.calls.length
          ? metadata("first")
          : original(name);
      const r = await executeImport(plan, session);
      expect(r.createdTables).toEqual(["first"]);
      expect(r.status).toBe("FAILED");
      expect(session.begin).not.toHaveBeenCalled();
    },
    "@first\n|id INT\n---\n@second\n|id INT\n---\n",
    true,
  ));
it("reports uncertain CREATE separately from row transaction", async () =>
  using(
    async ({ plan, session }) => {
      session.createTable.mockRejectedValue({ connectionLost: true });
      const r = await executeImport(plan, session);
      expect(r).toMatchObject({
        status: "FAILED",
        transaction: "not-started",
        createdTables: [],
        uncertainCreatedTables: ["future"],
        persistedRecords: 0,
      });
    },
    "@future\n|id INT\n---\n",
    true,
  ));
it("accepts only expected own CREATE changes before BEGIN", async () =>
  using(
    async ({ plan, session, calls }) => {
      const r = await executeImport(plan, session);
      expect(r.status).toBe("SUCCESS");
      expect(r.createdTables).toEqual(["future"]);
      expect(calls.indexOf("create:future")).toBeLessThan(
        calls.indexOf("begin"),
      );
    },
    '@future\n|id INT\n---\n|future|\n|id\n---\n!"1"\n---\n',
    true,
  ));
