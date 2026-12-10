import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  CbrfError,
  executeImport,
  planImportFile,
} from "../packages/core/dist/index.js";
import { compileCreateSqlObject } from "../packages/core/dist/sql-object-compiler.js";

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
function makeSession() {
  const stored = new Map();
  const adapter = {
    database: "db",
    server: { lowerCaseTableNames: 0 },
    checkDatabase: vi.fn(async () => true),
    sqlPlanningContext: vi.fn(async () => context),
    listSqlObjects: vi.fn(async () =>
      [...stored.values()].map(({ object }) => object),
    ),
    sqlObject: vi.fn(async (ref) => stored.get(ref.name)),
    table: vi.fn(async () => undefined),
    dependencyKey: vi.fn(),
    parentExists: vi.fn(),
    validatePlannedValue: vi.fn(),
  };
  return {
    adapter,
    preflight: vi.fn(),
    createTable: vi.fn(),
    createSqlObject: vi.fn(async ({ ref, sql }) => {
      const metadata = {
        status: "available",
        object: ref,
        definition: { body: sql },
        context: {},
      };
      stored.set(ref.name, metadata);
      return { ...metadata, definition: { ...metadata.definition } };
    }),
    begin: vi.fn(),
    insert: vi.fn(),
    commit: vi.fn(),
    rollback: vi.fn(),
    cancelActive: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    stored,
  };
}
async function withFile(body, test) {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-v2-create-"));
  const file = join(temp, "source.cbrf");
  try {
    await writeFile(file, "db\n%CBRF 2.0\n" + body);
    await test(file, makeSession());
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

it("creates v2 structure from a prepared plan without beginning a row transaction", async () =>
  withFile(
    'view@v\n|%ALGORITHM "MERGE"\n|%SQL_SECURITY "INVOKER"\n|AS SELECT 1\n---\n',
    async (file, session) => {
      const plan = await planImportFile(file, session.adapter);
      expect(plan.status).toBe("ready");
      const result = await executeImport(plan, session);
      expect(result).toMatchObject({
        status: "SUCCESS",
        transaction: "not-started",
        createdObjects: [{ kind: "view", name: "v" }],
      });
      expect(session.createSqlObject).toHaveBeenCalledWith(
        expect.objectContaining({
          sql: "CREATE ALGORITHM=MERGE SQL SECURITY INVOKER VIEW \x60v\x60 AS SELECT 1",
        }),
      );
      expect(session.begin).not.toHaveBeenCalled();
      expect(session.close).toHaveBeenCalledOnce();
    },
  ));

it("distinguishes confirmed objects from an uncertain create", async () =>
  withFile(
    "view@a\n|AS SELECT 1\n---\nview@b\n|AS SELECT 2\n---\n",
    async (file, session) => {
      const create = session.createSqlObject.getMockImplementation();
      session.createSqlObject.mockImplementation(async (compiled) => {
        if (compiled.ref.name === "a") return create(compiled);
        throw new CbrfError("CBRF_V2_CREATE_UNCERTAIN", {
          start: { line: 1, column: 1, byteOffset: 0 },
          end: { line: 1, column: 1, byteOffset: 0 },
        });
      });
      const result = await executeImport(
        await planImportFile(file, session.adapter),
        session,
      );
      expect(result.status).toBe("FAILED");
      expect(result.createdObjects).toEqual([{ kind: "view", name: "a" }]);
      expect(result.uncertainCreatedObjects).toEqual([
        { kind: "view", name: "b" },
      ]);
      expect(session.rollback).not.toHaveBeenCalled();
    },
  ));

it("does not execute a copied ready plan", async () =>
  withFile("view@v\n|AS SELECT 1\n---\n", async (file, session) => {
    const plan = await planImportFile(file, session.adapter);
    const result = await executeImport({ ...plan }, session);
    expect(result.diagnostics[0].code).toBe("INVALID_IMPORT_PLAN");
    expect(session.createSqlObject).not.toHaveBeenCalled();
  }));

it("quotes account components without replacing routine-tail SECURITY", async () =>
  withFile(
    "procedure@p\n|() SQL SECURITY INVOKER SELECT 1\n---\n",
    async (file, session) => {
      const plan = await planImportFile(file, session.adapter);
      try {
        const row = plan.objects[0];
        const span = row.definition.nameSpan;
        const options = {
          ...row,
          definition: {
            ...row.definition,
            metadata: [
              { key: "DEFINER_USER", value: "who\x60ever", span },
              { key: "DEFINER_HOST", value: "localhost", span },
            ],
          },
        };
        expect(compileCreateSqlObject(options, context).sql).toBe(
          "CREATE DEFINER=\x60who\x60\x60ever\x60@\x60localhost\x60 PROCEDURE \x60p\x60 () SQL SECURITY INVOKER SELECT 1",
        );
      } finally {
        await plan.dispose();
      }
    },
  ));

it("refuses to proceed when a verified object changes between creates", async () =>
  withFile(
    "view@a\n|AS SELECT 1\n---\nview@b\n|AS SELECT 2\n---\n",
    async (file, session) => {
      const plan = await planImportFile(file, session.adapter);
      const result = await executeImport(plan, session, {
        beforeCreate: async (name) => {
          if (name === "view:b")
            session.stored.get("a").definition.body = "changed";
        },
      });
      expect(result.diagnostics[0].code).toBe("PLAN_STALE");
      expect(result.createdObjects).toEqual([{ kind: "view", name: "a" }]);
      expect(session.createSqlObject).toHaveBeenCalledOnce();
    },
  ));

it("rechecks the source immediately before submitting the first SQL object", async () =>
  withFile("view@v\n|AS SELECT 1\n---\n", async (file, session) => {
    const plan = await planImportFile(file, session.adapter);
    const result = await executeImport(plan, session, {
      beforeCreate: async () => {
        await writeFile(file, "db\n%CBRF 2.0\nview@v\n|AS SELECT 2\n---\n");
      },
    });
    expect(result.diagnostics[0].code).toBe("INPUT_CHANGED");
    expect(session.createSqlObject).not.toHaveBeenCalled();
    expect(session.begin).not.toHaveBeenCalled();
  }));
