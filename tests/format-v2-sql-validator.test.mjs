import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { parseBytes, validateDocument } from "../packages/core/dist/index.js";
import { checkSqlObject } from "../packages/core/dist/sql-object-validator.js";

const target = { serverVersion: 80413, sqlMode: "" };
const source = (body) => "fixture_db\n%CBRF 2.0\n" + body + "\n---\n";

async function check(body, options = target) {
  const document = await parseBytes(source(body));
  try {
    return checkSqlObject(document.objects[0], options);
  } finally {
    await document.dispose();
  }
}

it.each([80046, 80413, 90704])(
  "checks all golden object types in grammar mode %s",
  async (serverVersion) => {
    const data = await readFile(
      new URL("./fixtures/format-v2/mysql-object-spec.cbrf", import.meta.url),
    );
    const document = await parseBytes(data);
    try {
      expect(
        document.objects.map((object) =>
          checkSqlObject(object, { serverVersion, sqlMode: "" }),
        ),
      ).toEqual(Array.from({ length: 5 }, () => ({ status: "checked" })));
    } finally {
      await document.dispose();
    }
  },
);

it("accepts compound routines with internal semicolons and a terminal semicolon", async () => {
  const result = await check(
    "procedure@p\n|() BEGIN\n|  IF 1=1 THEN SELECT 'a; END;'; END IF;\n|END; # closing trivia",
  );
  expect(result).toEqual({ status: "checked" });
});

it("enforces the exact target SQL mode when metadata does not supply one", async () => {
  const body = 'view@v\n|AS SELECT 1 AS "x"';
  expect(await check(body, { serverVersion: 80413 })).toMatchObject({
    status: "unresolved",
    reason: "sql-mode",
  });
  expect(
    await check(body, { serverVersion: 80413, sqlMode: "ANSI_QUOTES" }),
  ).toMatchObject({ status: "checked" });
});

it("maps a trailing statement to its source row after a multibyte literal", async () => {
  const result = await check("view@\x60имя\x60\n  |AS SELECT '🪐'; SELECT 2");
  expect(result).toMatchObject({
    status: "invalid",
    diagnostic: {
      code: "SQL_OBJECT_EXTRA_STATEMENT",
      sqlObject: { formatVersion: "2.0", kind: "view", name: "имя" },
      span: { start: { line: 4, column: 19 } },
    },
  });
});

it("maps past outer comments and metadata without disclosing SQL text", async () => {
  const body =
    'view@v\n|%ALGORITHM "MERGE"\n|AS SELECT 1;\n# omitted\n\n  |SELECT 2';
  const result = await check(body);
  expect(result).toMatchObject({
    status: "invalid",
    diagnostic: {
      code: "SQL_OBJECT_EXTRA_STATEMENT",
      span: { start: { line: 8, column: 4 } },
    },
  });
  expect(result.diagnostic.message).not.toContain("SELECT 2");
});

it("honors executable-comment version gates and never treats absent version as checked", async () => {
  const body = "view@v\n|AS SELECT 1 /*!99999 + 2 */";
  expect(await check(body, { sqlMode: "" })).toMatchObject({
    status: "unresolved",
    reason: "server-version",
  });
  expect(await check(body)).toEqual({ status: "checked" });
  expect(await check("view@v\n|AS SELECT /*!80000 1 */")).toEqual({
    status: "checked",
  });
});

it.each([
  "view@v\n|/** ordinary comment only */",
  "view@v\n|AS SELECT 1 /* unterminated",
  "view@v\n|AS SELECT 1 /*!80000 + 2",
  "procedure@p\n|() BEGIN SELECT 1;",
  "function@f\n|() RETURN 1",
  "trigger@t\n|BEFORE INSERT ON x SET NEW.id = 1",
])("rejects incomplete object SQL (%s)", async (body) => {
  expect(await check(body)).toMatchObject({
    status: "invalid",
    diagnostic: { code: "INVALID_SQL_OBJECT" },
  });
});

it("rejects the golden extra-statement file by offline validation", async () => {
  const fixture = await readFile(
    new URL("./fixtures/format-v2/second-statement.cbrf", import.meta.url),
  );
  const result = await validateDocument(Readable.from([Buffer.from(fixture)]));
  expect(result.status).toBe("invalid");
  expect(result.diagnostics[0]).toMatchObject({
    code: "SQL_OBJECT_EXTRA_STATEMENT",
    span: { start: { line: 5, column: 2 } },
  });
});

it("does not confuse backslash escaping with NO_BACKSLASH_ESCAPES", async () => {
  const body = "view@v\n|AS SELECT 'a\\' AS note";
  expect(await check(body)).toMatchObject({
    status: "invalid",
    diagnostic: { code: "INVALID_SQL_OBJECT" },
  });
  expect(
    await check(body, {
      serverVersion: 80413,
      sqlMode: "NO_BACKSLASH_ESCAPES",
    }),
  ).toEqual({ status: "checked" });
});

it("enforces the preflight SQL size limit without invoking the parser", async () => {
  const body = "view@v\n|AS SELECT '" + "x".repeat(512 * 1024) + "'";
  expect(await check(body)).toMatchObject({
    status: "invalid",
    diagnostic: { code: "SQL_OBJECT_COMPLEXITY_LIMIT" },
  });
});
