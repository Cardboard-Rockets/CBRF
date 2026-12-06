import { expect, it, vi } from "vitest";
import mysql from "mysql2";
import { MySQLAdapter, parseDdl } from "../packages/core/dist/index.js";
const pos = { line: 1, column: 1, byteOffset: 0 },
  span = { start: pos, end: pos };
it.each([
  [3988, "ER_IMPOSSIBLE_STRING_CONVERSION", true],
  [3854, "ER_CANNOT_CONVERT_STRING", true],
  [1366, "ER_TRUNCATED_WRONG_VALUE_FOR_FIELD", true],
  [1044, "ER_DBACCESS_DENIED_ERROR", false],
  [2013, "PROTOCOL_CONNECTION_LOST", false],
])(
  "classifies charset conversion errno %s without hiding infrastructure failures",
  async (errno, code, conversion) => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce([
        [
          {
            version: "8.4.13",
            lowerCaseTableNames: 0,
            sqlMode: "",
            charset: "utf8mb4",
            collation: "utf8mb4_0900_ai_ci",
          },
        ],
      ])
      .mockResolvedValueOnce([[{ SCHEMA_NAME: "db" }]])
      .mockResolvedValueOnce([[]])
      .mockRejectedValueOnce(
        Object.assign(new Error("synthetic sensitive text"), { errno, code }),
      );
    const connection = {
      stream: { destroy: vi.fn() },
      destroy: vi.fn(),
      connect: (callback) => Promise.resolve().then(() => callback()),
      promise: () => ({ execute, end: async () => {} }),
    };
    const spy = vi.spyOn(mysql, "createConnection").mockReturnValue(connection);
    let adapter;
    try {
      adapter = await MySQLAdapter.connect({
        user: "test",
        database: "db",
        allowLocalPlaintext: true,
      });
      const definition = {
        table: "future",
        elements: [parseDdl("v VARCHAR(20) CHARACTER SET latin1", pos)],
        span,
      };
      const result = adapter.validatePlannedValue(
        "future",
        "v",
        "😀",
        definition,
      );
      if (conversion) expect(await result).toBe(false);
      else
        await expect(result).rejects.toMatchObject({
          diagnostic: { code: "MYSQL_METADATA_ERROR" },
        });
    } finally {
      await adapter?.close();
      spy.mockRestore();
    }
  },
);
