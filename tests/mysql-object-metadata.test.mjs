import { expect, it, vi } from "vitest";
import {
  compareSqlObjectMetadata,
  listSqlObjects,
  readSqlObject,
} from "../packages/core/dist/mysql-object-metadata.js";
import { extractServerCreate } from "../packages/core/dist/sql-object-validator.js";

const server = {
  version: "8.4.13",
  lowerCaseTableNames: 0,
  sqlMode: "",
  charset: "utf8mb4",
  collation: "utf8mb4_0900_ai_ci",
};
const routine = { name: "p", kind: "procedure" };
const fixture = {
  "Create Procedure":
    "CREATE DEFINER=\x60name@tag\x60@\x60localhost\x60 PROCEDURE \x60p\x60() BEGIN SELECT 1; END",
  sql_mode: "NO_BACKSLASH_ESCAPES,ANSI_QUOTES",
  character_set_client: "utf8mb4",
  collation_connection: "utf8mb4_0900_ai_ci",
  "Database Collation": "utf8mb4_0900_ai_ci",
};

it("discovers visible SQL objects through schema-scoped parameterized inventory", async () => {
  const rows = vi.fn(async () => [
    { kind: "view", name: "v" },
    { kind: "function", name: "f" },
    { kind: "trigger", name: "t" },
    { kind: "procedure", name: "p" },
  ]);
  const result = await listSqlObjects(rows, "fixture");
  expect(result.map(({ kind }) => kind)).toEqual([
    "function",
    "procedure",
    "trigger",
    "view",
  ]);
  expect(rows).toHaveBeenCalledWith(
    expect.stringContaining("INFORMATION_SCHEMA.ROUTINES"),
    ["fixture", "fixture", "fixture"],
    undefined,
  );
});

it("extracts raw tails and separate quoted definer components from typed CREATE", () => {
  const ddl =
    "CREATE ALGORITHM=MERGE DEFINER=\x60name@tag\x60@\x60localhost\x60 SQL SECURITY INVOKER VIEW \x60fixture\x60.\x60v\x60 AS SELECT 'a; b'";
  expect(extractServerCreate("view", ddl, 80413, "")).toMatchObject({
    kind: "view",
    name: "v",
    schema: "fixture",
    tail: "AS SELECT 'a; b'",
    definerUser: "name@tag",
    definerHost: "localhost",
    algorithm: "MERGE",
    security: "INVOKER",
  });
  expect(extractServerCreate("trigger", ddl, 80413, "")).toBeUndefined();
});

it("separates unavailable definitions from metadata identities and normalizes safe formatting", async () => {
  const rows = vi.fn(async () => [fixture]);
  const actual = await readSqlObject(rows, "fixture", server, routine);
  expect(actual).toMatchObject({
    status: "available",
    definition: { name: "p" },
  });
  expect(rows).toHaveBeenCalledWith(
    "SHOW CREATE PROCEDURE \x60fixture\x60.\x60p\x60",
    [],
    undefined,
    true,
  );
  const recased = await readSqlObject(rows, "fixture", server, {
    ...routine,
    name: "P",
  });
  expect(recased).toMatchObject({
    status: "unavailable",
    reason: "identity-mismatch",
  });
  const absent = await readSqlObject(
    async () => [{ ...fixture, "Create Procedure": null }],
    "fixture",
    server,
    routine,
  );
  expect(absent).toMatchObject({
    status: "unavailable",
    reason: "hidden-definition",
  });
  const same = await readSqlObject(
    async () => [
      {
        ...fixture,
        "Create Procedure": fixture["Create Procedure"].replace(
          "SELECT 1",
          "SELECT   1",
        ),
        sql_mode: "ANSI_QUOTES,NO_BACKSLASH_ESCAPES",
      },
    ],
    "fixture",
    server,
    routine,
  );
  expect(compareSqlObjectMetadata(actual, same)).toBe("equivalent");
  const different = await readSqlObject(
    async () => [
      {
        ...fixture,
        "Create Procedure": fixture["Create Procedure"].replace(
          "SELECT 1",
          "SELECT 2",
        ),
      },
    ],
    "fixture",
    server,
    routine,
  );
  expect(compareSqlObjectMetadata(actual, different)).toBe("unresolved");
  const context = await readSqlObject(
    async () => [
      {
        ...fixture,
        "Database Collation": "utf8mb4_bin",
      },
    ],
    "fixture",
    server,
    routine,
  );
  expect(compareSqlObjectMetadata(actual, context)).toBe("incompatible");
});
