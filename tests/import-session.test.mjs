import { describe, it, expect, vi } from "vitest";
import mysql from "mysql2";
import { Buffer } from "node:buffer";
import {
  MySQLImportSession,
  ImportSessionError,
  safeTriggerTarget,
} from "../packages/core/dist/mysql.js";
const span = {
  start: { line: 1, column: 1, byteOffset: 0 },
  end: { line: 1, column: 1, byteOffset: 0 },
};
const definition = {
  table: "items",
  elements: [
    {
      kind: "column",
      name: "id",
      type: { name: "BIGINT", parameters: [], unsigned: false },
      attributes: [],
      span,
    },
    {
      kind: "column",
      name: "payload",
      type: { name: "BLOB", parameters: [], unsigned: false },
      attributes: [],
      span,
    },
  ],
  span,
};
function fixture(handler = () => [{ affectedRows: 1, warningStatus: 0 }, []]) {
  const calls = [];
  const connection = {
    threadId: 42,
    stream: { destroy: vi.fn() },
    destroy: vi.fn(),
    connect: (callback) => Promise.resolve().then(() => callback()),
    promise: () => ({
      execute: vi.fn(async (sql, values) => {
        calls.push({ sql, values, prepared: true });
        if (sql.startsWith("SELECT VERSION"))
          return [
            [
              {
                version: "8.4.13",
                lowerCaseTableNames: 0,
                sqlMode: "STRICT_TRANS_TABLES",
                charset: "utf8mb4",
                collation: "utf8mb4_0900_ai_ci",
              },
            ],
            [],
          ];
        if (sql.startsWith("SELECT SCHEMA_NAME"))
          return [[{ SCHEMA_NAME: "db" }], []];
        return handler(sql, values);
      }),
      query: vi.fn(async (sql, values) => {
        calls.push({ sql, values, prepared: false });
        if (sql.startsWith("SELECT @@foreign_key_checks"))
          return [[{ fk: 1, id: 42 }], []];
        return handler(sql, values);
      }),
      end: vi.fn(async () => {}),
    }),
  };
  return {
    calls,
    connection,
    mock: vi.spyOn(mysql, "createConnection").mockReturnValue(connection),
  };
}
describe("strict import session", () => {
  it("proves only a narrow trigger effect grammar", () => {
    expect(safeTriggerTarget("SET NEW.value = 3", "db")).toBeNull();
    expect(
      safeTriggerTarget("INSERT INTO `audit` (`id`) VALUES (NEW.`id`)", "db"),
    ).toEqual({ database: "db", table: "audit" });
    for (const body of [
      "CALL unsafe()",
      "BEGIN INSERT INTO audit VALUES(1); END",
      "SET NEW.value = external_fn()",
      "INSERT INTO audit (id) VALUES (NEW.id); DELETE FROM x",
    ])
      expect(safeTriggerTarget(body, "db")).toBeUndefined();
  });
  it("initializes strict UTC without disabling FK or exposing secrets", async () => {
    const f = fixture();
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        password: "sensitive",
        database: "db",
        allowLocalPlaintext: true,
      });
      const setup = f.calls.find((c) => c.sql === "SET SESSION sql_mode = ?");
      expect(setup.values[0]).toContain("STRICT_TRANS_TABLES");
      expect(setup.values[0]).toContain("STRICT_ALL_TABLES");
      expect(setup.values[0]).toContain("NO_BACKSLASH_ESCAPES");
      expect(JSON.stringify(f.calls)).not.toContain("sensitive");
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
  it("binds exact integers and decoded binary bytes in a single transaction", async () => {
    const f = fixture();
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      await session.begin([]);
      expect(
        await session.insert(
          {
            ordinal: 0,
            selection: {
              id: 0,
              table: "items",
              columns: ["id", "payload"],
              mode: "strict",
              span,
            },
            sourceSelection: {},
            values: [
              { kind: "string", value: "9007199254740993", span },
              { kind: "string", value: "/wA=", span },
            ],
            span,
          },
          definition,
        ),
      ).toBe(1);
      const insert = f.calls.find((c) => c.sql.startsWith("INSERT"));
      expect(insert.prepared).toBe(true);
      expect(insert.values[0]).toBe("9007199254740993");
      expect(insert.values[1]).toEqual(Buffer.from([255, 0]));
      await session.rollback();
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
  it("rejects skip/update before sending INSERT", async () => {
    const f = fixture();
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      await session.begin([]);
      await expect(
        session.insert(
          { selection: { mode: "skip", columns: [] }, values: [] },
          definition,
        ),
      ).rejects.toMatchObject({
        diagnostic: { code: "IMPORT_MODE_UNSUPPORTED" },
      });
      expect(f.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
      await session.rollback();
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
  it("sanitizes failed COMMIT and preserves connection uncertainty", async () => {
    const f = fixture((sql) => {
      if (sql === "COMMIT")
        throw Object.assign(new Error("secret value SQL leaked"), {
          code: "ECONNRESET",
        });
      return [{ affectedRows: 1 }, []];
    });
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      await session.begin([]);
      let error;
      try {
        await session.commit();
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ImportSessionError);
      expect(error.connectionLost).toBe(true);
      expect(String(error)).not.toContain("secret");
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
  it("requires visible trigger privileges before trusting an empty trigger list", async () => {
    const f = fixture((sql) => {
      if (sql.startsWith("SELECT ENGINE"))
        return [[{ ENGINE: "InnoDB", TABLE_TYPE: "BASE TABLE" }], []];
      if (sql.startsWith("SELECT CONCAT"))
        return [[{ grantee: "'test'@'localhost'" }], []];
      if (sql.includes("information_schema.USER_PRIVILEGES")) return [[], []];
      return [{}, []];
    });
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      await expect(
        session.preflight([
          { name: "items", status: "equivalent", definition },
        ]),
      ).rejects.toMatchObject({
        diagnostic: { code: "IMPORT_SAFETY_UNCONFIRMED" },
      });
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
  it("keeps cancellation persistent while allowing confirmed rollback", async () => {
    const f = fixture();
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      await session.begin([]);
      await session.cancelActive();
      await expect(
        session.insert(
          {
            selection: { mode: "strict", table: "items", columns: ["id"] },
            values: [{ kind: "string", value: "1", span }],
          },
          definition,
        ),
      ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
      expect(f.calls.some((c) => c.sql.startsWith("INSERT"))).toBe(false);
      await session.rollback();
      expect(f.calls.some((c) => c.sql === "ROLLBACK")).toBe(true);
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
  it("binds BIT using unsigned numeric conversion", async () => {
    const f = fixture();
    try {
      const session = await MySQLImportSession.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      await session.begin([]);
      const bitDefinition = {
        ...definition,
        elements: [
          {
            ...definition.elements[0],
            type: { name: "BIT", parameters: ["8"], unsigned: false },
          },
        ],
      };
      await session.insert(
        {
          selection: { mode: "strict", table: "items", columns: ["id"] },
          values: [{ kind: "string", value: "00000101", span }],
        },
        bitDefinition,
      );
      const insert = f.calls.find((c) => c.sql.startsWith("INSERT"));
      expect(insert.sql).toContain("CAST(? AS UNSIGNED)");
      expect(insert.values).toEqual(["5"]);
      await session.rollback();
      await session.close();
    } finally {
      f.mock.mockRestore();
    }
  });
});
