import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  dryRunFile,
  isPreparedImportPlan,
  planImportFile,
} from "../packages/core/dist/index.js";

const context = {
  account: "root@localhost",
  serverVersion: "8.4.13",
  databaseCollation: "utf8mb4_0900_ai_ci",
  characterSetClient: "utf8mb4",
  collationConnection: "utf8mb4_0900_ai_ci",
  sqlMode: "",
  globalPrivileges: [
    "CREATE VIEW",
    "SHOW VIEW",
    "CREATE ROUTINE",
    "TRIGGER",
    "SELECT",
  ],
  schemaPrivileges: [],
};
function adapter() {
  return {
    database: "db",
    server: { lowerCaseTableNames: 0, sqlMode: "" },
    checkDatabase: vi.fn(async () => true),
    sqlPlanningContext: vi.fn(async () => context),
    listSqlObjects: vi.fn(async () => []),
    sqlObject: vi.fn(),
    table: vi.fn(async () => undefined),
    dependencyKey: vi.fn(),
    parentExists: vi.fn(),
    validatePlannedValue: vi.fn(async () => true),
  };
}
async function withFile(body, test) {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-v2-plan-"));
  const file = join(temp, "source.cbrf");
  try {
    await writeFile(file, "db\n%CBRF 2.0\n" + body);
    await test(file);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
const mixed = [
  "view@later",
  "|AS SELECT id FROM earlier",
  "---",
  "trigger@after",
  "|BEFORE INSERT ON base FOR EACH ROW SET NEW.id = NEW.id",
  "---",
  "view@earlier",
  "|AS SELECT id FROM base",
  "---",
  "@base",
  "|id INT NOT NULL",
  "|PRIMARY KEY (id)",
  "---",
  "",
].join("\n");

it("plans mixed objects by dependency and keeps the v2 plan read-only at this stage", async () =>
  withFile(mixed, async (file) => {
    const source = adapter();
    const planned = await planImportFile(file, source);
    try {
      expect(planned.status).toBe("ready");
      expect(planned.version).toBe("2.0");
      expect(planned.createOrder).toEqual(["base"]);
      expect(planned.sqlPhases.beforeRows).toEqual([
        { kind: "view", name: "earlier" },
        { kind: "view", name: "later" },
      ]);
      expect(planned.sqlPhases.afterRows).toEqual([
        { kind: "trigger", name: "after" },
      ]);
      expect(isPreparedImportPlan(planned)).toBe(true);
      expect(isPreparedImportPlan({ ...planned })).toBe(false);
      expect(await planned.checkFreshness()).toEqual({ status: "current" });
      source.sqlPlanningContext.mockResolvedValue({
        ...context,
        sqlMode: "ANSI_QUOTES",
      });
      expect(await planned.checkFreshness()).toEqual({
        status: "schema-changed",
      });
    } finally {
      await planned.dispose();
    }
  }));

it("previews only object summaries and never exposes the object body", async () =>
  withFile(mixed, async (file) => {
    const result = await dryRunFile(file, adapter());
    expect(result.status).toBe("ready");
    expect(result.objects.find((item) => item.name === "later")).toEqual({
      kind: "view",
      name: "later",
      status: "missing",
      dependencies: ["view:earlier"],
      definer: "root@localhost",
      security: "DEFINER",
    });
  }));

it("previews routine SQL SECURITY without disclosing the body", async () =>
  withFile(
    "procedure@p\n|() SQL SECURITY INVOKER SELECT 'private-body-token'\n---\n",
    async (file) => {
      const result = await dryRunFile(file, adapter());
      expect(result.status).toBe("ready");
      expect(result.objects[0]).toMatchObject({
        kind: "procedure",
        name: "p",
        definer: "root@localhost",
        security: "INVOKER",
      });
      expect(JSON.stringify(result)).not.toContain("private-body-token");
    },
  ));

it("requires the target schema to match the first line", async () =>
  withFile(mixed, async (file) => {
    const plan = await planImportFile(file, {
      ...adapter(),
      database: "wrong",
    });
    try {
      expect(plan.diagnostics[0].code).toBe("CBRF_V2_TARGET_MISMATCH");
      expect(() => plan.records()).toThrow();
    } finally {
      await plan.dispose();
    }
  }));

it("does not mistake lack of visibility for permission to create a routine", async () =>
  withFile("procedure@p\n|() SELECT 1\n---\n", async (file) => {
    const source = adapter();
    source.sqlPlanningContext.mockResolvedValue({
      ...context,
      globalPrivileges: [],
      schemaPrivileges: ["CREATE ROUTINE"],
    });
    const plan = await planImportFile(file, source);
    try {
      expect(plan.status).toBe("unresolved");
      expect(plan.diagnostics[0].code).toBe(
        "CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE",
      );
    } finally {
      await plan.dispose();
    }
  }));

it("rejects a cycle between new views", async () =>
  withFile(
    "view@a\n|AS SELECT 1 FROM b\n---\nview@b\n|AS SELECT 1 FROM a\n---\n",
    async (file) => {
      const plan = await planImportFile(file, adapter());
      try {
        expect(plan.status).toBe("invalid");
        expect(
          plan.diagnostics.some(
            ({ code }) => code === "CBRF_V2_OBJECT_DEPENDENCY_CYCLE",
          ),
        ).toBe(true);
      } finally {
        await plan.dispose();
      }
    },
  ));

it("blocks snapshot data when the target already has an INSERT trigger", async () =>
  withFile(
    '@base\n|id INT\n---\n|base|\n|id\n---\n!"1"\n---\n',
    async (file) => {
      const source = adapter();
      const ref = { kind: "trigger", name: "existing" };
      source.listSqlObjects.mockResolvedValue([ref]);
      source.sqlObject.mockResolvedValue({
        status: "available",
        object: ref,
        context: { table: "base", event: "INSERT" },
      });
      const output = await planImportFile(file, source);
      try {
        expect(output.status).toBe("invalid");
        expect(
          output.diagnostics.some(
            ({ code }) => code === "CBRF_V2_EXISTING_TRIGGERS",
          ),
        ).toBe(true);
        expect(() => output.records()).toThrow();
      } finally {
        await output.dispose();
      }
    },
  ));

it("does not allow a foreign definer based only on the file", async () =>
  withFile(
    'view@v\n|%DEFINER_USER "other"\n|%DEFINER_HOST "localhost"\n|AS SELECT 1\n---\n',
    async (file) => {
      const plan = await planImportFile(file, adapter());
      try {
        expect(plan.status).toBe("unresolved");
        expect(plan.diagnostics[0].code).toBe("CBRF_V2_DEFINER_UNCONFIRMED");
      } finally {
        await plan.dispose();
      }
    },
  ));
