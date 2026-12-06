import { describe, expect, it } from "vitest";
import { mkdtemp, writeFile, rm, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planImportFile } from "../packages/core/dist/planner.js";
const server = {
  version: "8.4.13",
  lowerCaseTableNames: 0,
  sqlMode: "STRICT_TRANS_TABLES",
  charset: "utf8mb4",
  collation: "utf8mb4_0900_ai_ci",
};
function metadata(name = "t") {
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
        IS_NULLABLE: "NO",
        COLUMN_DEFAULT: null,
        EXTRA: "auto_increment",
        COLUMN_COMMENT: "",
        CHARACTER_SET_NAME: null,
        COLLATION_NAME: null,
        GENERATION_EXPRESSION: "",
      },
      {
        COLUMN_NAME: "text",
        COLUMN_TYPE: "varchar(20)",
        IS_NULLABLE: "YES",
        COLUMN_DEFAULT: null,
        EXTRA: "",
        COLUMN_COMMENT: "",
        CHARACTER_SET_NAME: "utf8mb4",
        COLLATION_NAME: "utf8mb4_0900_ai_ci",
        GENERATION_EXPRESSION: "",
      },
      {
        COLUMN_NAME: "calculated",
        COLUMN_TYPE: "int",
        IS_NULLABLE: "YES",
        COLUMN_DEFAULT: null,
        EXTRA: "VIRTUAL GENERATED",
        COLUMN_COMMENT: "",
        CHARACTER_SET_NAME: null,
        COLLATION_NAME: null,
        GENERATION_EXPRESSION: "(`id` + 1)",
      },
    ],
    indexes: [],
    foreignKeys: [],
    checks: [],
    partitions: [{ PARTITION_NAME: null }],
    createStatement: "",
  };
}
function adapter(tables = { t: metadata() }) {
  return {
    database: "db",
    server,
    checkDatabase: async () => true,
    table: async (name) =>
      tables[name] ? globalThis.structuredClone(tables[name]) : undefined,
    dependencyKey: async (_t, _c, parts) => JSON.stringify(parts),
    parentExists: async () => false,
    validatePlannedValue: async () => true,
  };
}
async function using(body, callback, db = adapter()) {
  const root = await mkdtemp(join(tmpdir(), "cbrf-plan-test-"));
  const path = join(root, "input.cbrf");
  let plan;
  try {
    await writeFile(path, "db\n" + body);
    plan = await planImportFile(path, db, { tempRoot: root });
    await callback(plan, path, root, db);
  } finally {
    await plan?.dispose();
    await rm(root, { recursive: true, force: true });
  }
}
const select = (name, columns, values, mode = "") =>
  `|${name}|${mode}\n${columns.map((c) => "|" + c).join("\n")}\n---\n${values.map((v) => "!" + (v === null ? "NULL" : v === undefined ? "DEFAULT" : JSON.stringify(v))).join("\n")}\n---\n`;
async function rows(plan) {
  const result = [];
  for await (const r of plan.records()) result.push(r);
  return result;
}
describe("Import Planner", () => {
  it("resolves wildcard from metadata, retains AUTO_INCREMENT, excludes generated and preserves source selection", async () =>
    using(select("t", ["*"], ["1", "hello"]), async (plan) => {
      expect(plan.status).toBe("ready");
      expect(plan.tables[0].status).toBe("equivalent");
      const [record] = await rows(plan);
      expect(record.selection.columns).toEqual(["id", "text"]);
      expect(record.sourceSelection.columns).toBe("*");
      expect(await plan.checkFreshness()).toEqual({ status: "current" });
    }));
  it("retains separate columns, modes, positions and order for repeated selections", async () =>
    using(
      select("t", ["text"], ["a"], "?") +
        select("t", ["id", "text"], ["3", "b"], "+"),
      async (plan) => {
        expect(plan.status).toBe("ready");
        const result = await rows(plan);
        expect(
          result.map((r) => [r.ordinal, r.selection.mode, r.selection.columns]),
        ).toEqual([
          [0, "skip", ["text"]],
          [1, "update", ["id", "text"]],
        ]);
        expect(result[0].selection.id).not.toBe(result[1].selection.id);
        expect(result[0].span.start.byteOffset).toBeLessThan(
          result[1].span.start.byteOffset,
        );
      },
    ));
  it("plans missing local tables separately from ordered rows", async () =>
    using(
      "@c\n|id INT\n|pid INT\n|FOREIGN KEY (pid) REFERENCES p(id)\n---\n@p\n|id INT PRIMARY KEY\n---\n" +
        select("c", ["id", "pid"], ["1", "7"]) +
        select("p", ["id"], ["7"]),
      async (plan) => {
        expect(plan.status).toBe("ready");
        expect(plan.createOrder).toEqual(["p", "c"]);
        expect(plan.tables.every((t) => t.status === "missing")).toBe(true);
        expect((await rows(plan)).map((r) => r.ordinal)).toEqual([1, 0]);
        expect(plan.warnings).toContain("CREATED_TABLES_REMAIN_AFTER_FAILURE");
      },
      adapter({}),
    ));
  it("resolves local wildcard while preserving auto and generated semantics", async () =>
    using(
      "@newtable\n|id INT AUTO_INCREMENT\n|x INT\n|y INT GENERATED ALWAYS AS (x+1) VIRTUAL\n---\n" +
        select("newtable", ["*"], [undefined, "2"]),
      async (plan) => {
        expect(plan.status).toBe("ready");
        expect((await rows(plan))[0].selection.columns).toEqual(["id", "x"]);
      },
      adapter({}),
    ));
  it.each([
    [select("t", ["*"], ["1"]), "VALUE_COUNT_MISMATCH"],
    [select("t", ["id"], ["oops"]), "VALUE_CONVERSION_ERROR"],
    [select("t", ["calculated"], ["2"]), "GENERATED_COLUMN_SELECTED"],
    [select("t", ["missing"], ["1"]), "COLUMN_NOT_FOUND"],
    [select("t", ["text", "text"], ["a", "b"]), "DUPLICATE_COLUMN_SELECTION"],
  ])(
    "rejects invalid input and exposes no executable partial rows",
    async (body, code) =>
      using(body, async (plan, _path, root) => {
        expect(plan.status).toBe("invalid");
        expect(plan.diagnostics[0].code).toBe(code);
        await expect(rows(plan)).rejects.toThrow();
        expect(
          (await readdir(root)).filter((n) => n.startsWith("cbrf-")),
        ).toEqual([]);
      }),
  );
  it("permits auto-generating NULL but rejects NULL on a required ordinary column", async () => {
    await using(select("t", ["id"], [null]), async (plan) =>
      expect(plan.status).toBe("ready"),
    );
    const m = metadata();
    m.columns[1].IS_NULLABLE = "NO";
    await using(
      select("t", ["text"], [null]),
      async (plan) =>
        expect(plan.diagnostics[0].code).toBe("VALUE_CONVERSION_ERROR"),
      adapter({ t: m }),
    );
  });
  it("distinguishes incompatible and missing tables", async () =>
    using("@t\n|id BIGINT\n---\n", async (plan) => {
      expect(plan.status).toBe("invalid");
      expect(plan.tables[0].status).toBe("incompatible");
      expect(plan.diagnostics[0].code).toBe("TABLE_STRUCTURE_MISMATCH");
    }));
  it("rejects source changes, schema changes and unavailable resources separately", async () => {
    const db = adapter();
    const original = db.table;
    await using(
      select("t", ["text"], ["hello"]),
      async (plan, path) => {
        db.table = async (name) => {
          const m = await original(name);
          m.columns[1].COLUMN_TYPE = "varchar(40)";
          return m;
        };
        expect(await plan.checkFreshness()).toEqual({
          status: "schema-changed",
        });
        db.table = async () => {
          throw new Error("sensitive value");
        };
        expect(await plan.checkFreshness()).toEqual({ status: "unverifiable" });
        await writeFile(path, "different bytes");
        expect(await plan.checkFreshness()).toEqual({
          status: "source-changed",
        });
      },
      db,
    );
  });
  it("missing input and database yield safe invalid plans", async () => {
    const db = adapter();
    const p = await planImportFile(
      join(tmpdir(), "cbrf-missing-" + Date.now()),
      db,
    );
    expect(p.status).toBe("invalid");
    expect(p.diagnostics[0].code).toBe("PLAN_RESOURCE_UNAVAILABLE");
    expect(JSON.stringify(p.diagnostics)).not.toContain("cbrf-missing");
    await p.dispose();
    db.checkDatabase = async () => false;
    const missingDb = await planImportFile("unread", db);
    expect(missingDb.diagnostics[0].code).toBe("DATABASE_NOT_FOUND");
  });
  it("disposes disk resources and does not report disposed plan as current", async () =>
    using(select("t", ["text"], ["hello"]), async (plan, _path, root) => {
      await plan.dispose();
      expect(await plan.checkFreshness()).toEqual({ status: "unverifiable" });
      await expect(rows(plan)).rejects.toThrow();
      expect(
        (await readdir(root)).filter((n) => n.startsWith("cbrf-")),
      ).toEqual([]);
    }));
  it("cancels planning and cleans its private directories", async () => {
    const db = adapter({});
    const controller = new AbortController();
    db.table = async () => {
      controller.abort();
      return undefined;
    };
    const root = await mkdtemp(join(tmpdir(), "cbrf-plan-cancel-"));
    const path = join(root, "input.cbrf");
    try {
      await writeFile(path, "db\n@t\n|id INT\n---\n");
      await expect(
        planImportFile(path, db, { signal: controller.signal, tempRoot: root }),
      ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
      expect(await readdir(root)).toEqual(["input.cbrf"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it("detects source changes during planning and returns no ready plan", async () => {
  const root = await mkdtemp(join(tmpdir(), "cbrf-plan-race-"));
  const path = join(root, "input.cbrf");
  const db = adapter();
  db.validatePlannedValue = async () => {
    await writeFile(path, "changed");
    return true;
  };
  let plan;
  try {
    await writeFile(path, "db\n" + select("t", ["text"], ["hello"]));
    plan = await planImportFile(path, db, { tempRoot: root });
    expect(plan.status).toBe("invalid");
    expect(plan.diagnostics[0].code).toBe("INPUT_CHANGED");
    expect(
      (await readdir(root)).filter((name) => name.startsWith("cbrf-")),
    ).toEqual([]);
  } finally {
    await plan?.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
it("binds freshness to private spool contents in addition to the unchanged source", async () =>
  using(select("t", ["text"], ["hello"]), async (plan, _path, root) => {
    const directory = (await readdir(root)).find((name) =>
      name.startsWith("cbrf-spool-"),
    );
    const file = join(root, directory, "records.jsonl");
    const original = await readFile(file, "utf8");
    await writeFile(file, original.replace("hello", "world"));
    expect(await plan.checkFreshness()).toEqual({ status: "source-changed" });
  }));
