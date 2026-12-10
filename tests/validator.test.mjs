import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { Readable } from "node:stream";
import * as net from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
  validateDocument,
  parseBytes,
  validateParsedDocument,
} from "../packages/core/dist/index.js";
const root = new URL("./fixtures/grammar/", import.meta.url);
const cases = JSON.parse(
  readFileSync(new URL("manifest.json", root), "utf8"),
).cases;
const validate = (text) => validateDocument(Readable.from([Buffer.from(text)]));
describe("autonomous corpus validation", () => {
  it.each(cases)("$id", async (entry) => {
    const result = await validateDocument(
      Readable.from([readFileSync(new URL(entry.file, root))]),
      entry.id === "version-before-body"
        ? { maxFormatVersion: "1.0" }
        : undefined,
    );
    if (entry.expected.status === "invalid") {
      expect(result.status).toBe("invalid");
      expect(result.diagnostics[0]).toMatchObject({
        code: entry.expected.diagnostic.code,
        span: {
          start: {
            line: entry.expected.diagnostic.line,
            column: entry.expected.diagnostic.column,
          },
        },
      });
      if (entry.expected.diagnostic.related)
        expect(result.diagnostics[0].related[0].start).toMatchObject(
          entry.expected.diagnostic.related[0],
        );
    } else expect(result.diagnostics).toEqual([]);
  });
});
it("unresolved wildcard is server-required", async () => {
  const r = await validate('db\n|t|\n|*\n---\n!"1"\n---');
  expect(r.status).toBe("server-required");
  expect(r.serverRequired.map((c) => c.check)).toContain("wildcard-columns");
});
it("known wildcard excludes generated and includes auto increment", async () => {
  const r = await validate(
    'db\n@t\n|id INT AUTO_INCREMENT\n|g INT GENERATED ALWAYS AS (id+1) VIRTUAL\n---\n|t|\n|*\n---\n!"1"\n---',
  );
  expect(r.diagnostics).toEqual([]);
  expect(r.serverRequired.map((c) => c.check)).not.toContain(
    "wildcard-columns",
  );
});
it.each([
  ["|t|\n|missing\n---", "COLUMN_NOT_FOUND"],
  ["|t|\n|id\n---\n!NULL\n---", "VALUE_CONVERSION_ERROR"],
  ["|t|\n|g\n---", "GENERATED_COLUMN_SELECTED"],
])("known columns and nullability", async (body, code) => {
  const r = await validate(
    "db\n@t\n|id INT NOT NULL\n|g INT GENERATED ALWAYS AS (id+1) STORED\n---\n" +
      body,
  );
  expect(r.diagnostics[0].code).toBe(code);
});
it("checks local foreign key and expression references", async () => {
  const r = await validate("db\n@t\n|id INT\n|CHECK (missing > 0)\n---");
  expect(r.diagnostics[0].code).toBe("COLUMN_NOT_FOUND");
});
it("unknown referenced table is deferred", async () => {
  const r = await validate(
    "db\n@t\n|id INT\n|FOREIGN KEY (id) REFERENCES parent (id)\n---",
  );
  expect(r.diagnostics).toEqual([]);
  expect(r.serverRequired.map((c) => c.check)).toContain("table-metadata");
});
it("takes complete document definitions even after selection", async () => {
  const r = await validate('db\n|t|\n|id\n---\n!"1"\n---\n@t\n|id INT\n---');
  expect(r.diagnostics).toEqual([]);
  expect(r.recordsChecked).toBe(1);
});
it("no inheritance between repeated selections", async () => {
  const r = await validate(
    'db\n|t|?\n|a\n|b\n---\n!"1"\n!"2"\n---\n|t|\n|b\n---\n!DEFAULT\n---',
  );
  expect(r.diagnostics).toEqual([]);
  expect(r.recordsChecked).toBe(2);
});
it("preserves ownership when validating caller document", async () => {
  const d = await parseBytes('db\n|t|\n|id\n---\n!"1"\n---');
  try {
    await validateParsedDocument(d);
    let count = 0;
    for await (const record of d.spool.records()) {
      expect(record.values).toHaveLength(1);
      count++;
    }
    expect(count).toBe(1);
  } finally {
    await d.dispose();
  }
});
it("does not connect to a network", async () => {
  const connect = vi.spyOn(net.default, "connect").mockImplementation(() => {
    throw new Error("network prohibited");
  });
  try {
    expect((await validate("db")).diagnostics).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
  }
});
it("supports cancellation", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    validateDocument(Readable.from([Buffer.from("db")]), {
      signal: controller.signal,
    }),
  ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
});
it("keeps Unicode identity checks explicit without guessing MySQL rules", async () => {
  const r = await validate("db\n@t\n|`Имя` INT\n---\n|t|\n|`имя`\n---\n");
  expect(r.diagnostics).toEqual([]);
  expect(r.serverRequired.map((c) => c.check)).toContain("column-identity");
});
it("checks local foreign key arity", async () => {
  const r = await validate(
    "db\n@t\n|id INT\n|FOREIGN KEY (id) REFERENCES t (id,id)\n---",
  );
  expect(r.diagnostics[0].code).toBe("INVALID_STRUCTURE");
});
