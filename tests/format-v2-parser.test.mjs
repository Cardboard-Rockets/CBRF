import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { URL } from "node:url";
import { expect, it, vi } from "vitest";
import {
  objectSql,
  parseBytes,
  planImportFile,
  validateDocument,
} from "../packages/core/dist/index.js";

it("parses the v2 golden file into the four distinct object kinds", async () => {
  const fixtures = new URL("./fixtures/format-v2/", import.meta.url);
  const bytes = await readFile(new URL("mysql-object-spec.cbrf", fixtures));
  const result = await parseBytes(bytes);
  try {
    expect(result.version).toBe("2.0");
    expect(
      result.objects.map(({ kind, name, span }) => [
        kind,
        name,
        span.start.line,
      ]),
    ).toEqual([
      ["view", "spec_active", 3],
      ["trigger", "spec_before", 10],
      ["trigger", "spec_before_second", 18],
      ["procedure", "spec_sum", 24],
      ["function", "spec_double", 38],
    ]);
  } finally {
    await result.dispose();
  }
});

it("does not interpret an object block in 1.0", async () => {
  await expect(
    parseBytes("db\n%CBRF 1.0\nview@v\n|AS SELECT 1\n---\n"),
  ).rejects.toMatchObject({ diagnostic: { span: { start: { line: 3 } } } });
});

it("distinguishes wildcard and an explicitly quoted star only in 2.0", async () => {
  const input = "db\n%CBRF 2.0\n|t|\n|\x60*\x60\n---\n|t|\n|*\n---\n";
  const result = await parseBytes(input);
  try {
    expect(result.selections.map(({ columns }) => columns)).toEqual([
      ["*"],
      "*",
    ]);
  } finally {
    await result.dispose();
  }
});

it("preserves SQL whitespace, pipes, blank fragments, CRLF and physical spans", async () => {
  const lf = [
    "\uFEFFdb",
    "%CBRF 2.0",
    "  function@\x60имя\x60",
    '\t|%SQL_MODE "PIPES_AS_CONCAT"',
    "|(p INT) RETURNS INT",
    "# ignored outer comment",
    "",
    "  |  RETURN p || 1  ",
    "|",
    "|---",
    "---",
  ];
  const result = await parseBytes(lf.join("\r\n"));
  try {
    const [fn] = result.objects;
    expect(fn.name).toBe("имя");
    expect(fn.nameSpan.start).toMatchObject({ line: 3, column: 12 });
    expect(fn.metadata).toMatchObject([
      { key: "SQL_MODE", value: "PIPES_AS_CONCAT" },
    ]);
    expect(objectSql(fn)).toBe("(p INT) RETURNS INT\n  RETURN p || 1  \n\n---");
    expect(fn.fragments[1].span.start).toMatchObject({ line: 8, column: 4 });
    expect(fn.fragments[3].span.start).toMatchObject({ line: 10, column: 2 });
  } finally {
    await result.dispose();
  }
});

it("keeps the active record selection across a 2.0 object", async () => {
  const result = await parseBytes(
    'db\n%CBRF 2.0\n|t|+\n|id\n---\n!"1"\n---\nview@v\n|AS SELECT 1\n---\n!"2"\n---\n',
  );
  try {
    const rows = await Array.fromAsync(result.spool.records());
    expect(
      rows.map(({ selection, values }) => [
        selection.table,
        selection.mode,
        values[0].value,
      ]),
    ).toEqual([
      ["t", "update", "1"],
      ["t", "update", "2"],
    ]);
  } finally {
    await result.dispose();
  }
});

it.each([
  ["view@v\n|", "EMPTY_OBJECT_BODY"],
  ['view@v\n|AS SELECT 1\n|%ALGORITHM "MERGE"', "INVALID_OBJECT_METADATA"],
  ["view@v\n|%ACTION_ORDER 1\n|AS SELECT 1", "INVALID_OBJECT_METADATA"],
  [
    'view@v\n|%ALGORITHM "MERGE"\n|%ALGORITHM "MERGE"\n|AS SELECT 1',
    "INVALID_OBJECT_METADATA",
  ],
  ['view@v\n|%DEFINER_USER "u"\n|AS SELECT 1', "INVALID_OBJECT_METADATA"],
  ["view@v\nAS SELECT 1", "INVALID_OBJECT_BODY"],
  ["view@v\n@v\n|id INT", "UNTERMINATED_BLOCK"],
  [
    "view@v\n|AS SELECT 1\n---\nview@v\n|AS SELECT 2",
    "DUPLICATE_OBJECT_DEFINITION",
  ],
  ["view@v\n|AS SELECT 1\n---\n@v\n|id INT", "DUPLICATE_OBJECT_DEFINITION"],
  ["@v\n|id INT\n---\nview@v\n|AS SELECT 1", "DUPLICATE_OBJECT_DEFINITION"],
  ["|t|\n|*\n|id", "INVALID_COLUMN_SELECTION"],
  ["|t|\n|id\n|*", "INVALID_COLUMN_SELECTION"],
])("reports an invalid 2.0 envelope (%s)", async (body, code) => {
  await expect(
    parseBytes("db\n%CBRF 2.0\n" + body + "\n---\n"),
  ).rejects.toMatchObject({
    diagnostic: { code },
  });
});

it("never marks an envelope-only object checked and rejects data selection against a known view", async () => {
  const source = "db\n%CBRF 2.0\nview@v\n|AS SELECT 1\n---\n";
  const pending = await validateDocument(Readable.from([Buffer.from(source)]));
  expect(pending.status).toBe("server-required");
  expect(pending.serverRequired).toContainEqual(
    expect.objectContaining({ check: "sql-object-validation" }),
  );
  const invalid = await validateDocument(
    Readable.from([Buffer.from(source + '|v|\n|id\n---\n!"1"\n---\n')]),
  );
  expect(invalid.diagnostics[0].code).toBe("VIEW_SELECTED_FOR_DATA");
});

it("blocks planning 2.0 with no object capabilities before exposing records", async () => {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-v2-planner-"));
  const path = join(temp, "source.cbrf");
  try {
    await writeFile(path, "db\n%CBRF 2.0\nview@v\n|AS SELECT 1\n---\n");
    const table = vi.fn();
    const plan = await planImportFile(path, {
      database: "db",
      checkDatabase: async () => true,
      table,
    });
    try {
      expect(plan.status).toBe("unresolved");
      expect(plan.diagnostics[0].code).toBe(
        "CBRF_V2_OBJECT_CONTEXT_UNAVAILABLE",
      );
      expect(table).not.toHaveBeenCalled();
      expect(() => plan.records()).toThrow();
    } finally {
      await plan.dispose();
    }
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

it("reaches v2 body syntax in the full reader but stops at the version in compatibility mode", async () => {
  const source = "db\n%CBRF 2.0\n$invalid\n";
  const current = await validateDocument(Readable.from([Buffer.from(source)]));
  const legacy = await validateDocument(Readable.from([Buffer.from(source)]), {
    maxFormatVersion: "1.0",
  });
  expect(current.diagnostics[0]).toMatchObject({
    code: "SYNTAX_ERROR",
    span: { start: { line: 3 } },
  });
  expect(legacy.diagnostics[0]).toMatchObject({
    code: "UNSUPPORTED_CBRF_VERSION",
    span: { start: { line: 2 } },
  });
});
