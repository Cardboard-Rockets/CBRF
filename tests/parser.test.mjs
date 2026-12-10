import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { parseDocument, parseBytes } from "../packages/core/dist/index.js";
const root = new URL("./fixtures/grammar/", import.meta.url);
const manifest = JSON.parse(
  readFileSync(new URL("manifest.json", root), "utf8"),
);
async function* chunks(bytes, size) {
  for (let i = 0; i < bytes.length; i += size)
    yield bytes.subarray(i, i + size);
}
describe("Core parser corpus", () => {
  for (const entry of manifest.cases.filter(
    (c) => c.validationPhase !== "offline-semantic",
  )) {
    // This frozen case is specifically the version boundary of the 1.0 reader.
    const options =
      entry.id === "version-before-body"
        ? { maxFormatVersion: "1.0" }
        : undefined;
    it.each([1, 7, 65536])(`${entry.id} chunks=%i`, async (size) => {
      const bytes = readFileSync(new URL(entry.file, root));
      if (entry.expected.status === "invalid") {
        await expect(
          parseDocument(chunks(bytes, size), options),
        ).rejects.toMatchObject({
          diagnostic: {
            code: entry.expected.diagnostic.code,
            span: {
              start: {
                line: entry.expected.diagnostic.line,
                column: entry.expected.diagnostic.column,
              },
            },
          },
        });
      } else {
        const document = await parseDocument(chunks(bytes, size));
        try {
          const expected = entry.expected.model;
          if (expected.database)
            expect(document.database).toBe(expected.database);
          if (expected.version) expect(document.version).toBe(expected.version);
          if (expected.selection)
            expect(document.selections.at(-1)).toMatchObject(
              expected.selection,
            );
          const records = [];
          for await (const record of document.spool.records())
            records.push(record);
          const values = records.map((record) =>
            record.values.map((value) =>
              value.kind === "string"
                ? { kind: value.kind, value: value.value }
                : { kind: value.kind, value: null },
            ),
          );
          if (expected.records) expect(values).toEqual(expected.records);
          if (expected.recordValue)
            expect(values[0][0]).toMatchObject(expected.recordValue);
          if (expected.selections)
            expect(
              document.selections.map(({ table, columns, mode }) => ({
                table,
                columns,
                mode,
              })),
            ).toEqual(expected.selections);
        } finally {
          await document.dispose();
        }
      }
    });
  }
  it("retains selection through definitions and disposes resources", async () => {
    const result = await parseBytes(
      'db\n|t|?\n|id\n---\n!"1"\n---\n@u\n|id INT\n---\n!"2"\n---',
    );
    try {
      const records = [];
      for await (const record of result.spool.records()) records.push(record);
      expect(records.map((r) => r.selection.table)).toEqual(["t", "t"]);
      expect(records.map((r) => r.selection.mode)).toEqual(["skip", "skip"]);
    } finally {
      await result.dispose();
    }
  });
});

it("rejects malformed UTF-16 string adapter without replacement", async () => {
  await expect(
    parseBytes('db\n|t|\n|v\n---\n!"' + String.fromCharCode(0xd800) + '"\n---'),
  ).rejects.toMatchObject({ diagnostic: { code: "INVALID_ENCODING" } });
});
it("normalizes pre-cancelled parse and cleans resources", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(
    parseBytes("db", { signal: controller.signal }),
  ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
});
it("preserves mixed wildcard and duplicate choices for stage 04", async () => {
  const document = await parseBytes("db\n|t|\n|*\n|id\n|id\n---\n");
  try {
    expect(document.selections[0].columns).toEqual(["*", "id", "id"]);
  } finally {
    await document.dispose();
  }
});
it("stops consuming source once unsupported version is known", async () => {
  let consumed = 0;
  async function* source() {
    consumed++;
    yield Buffer.from("db\n%CBRF 99.0\n");
    consumed++;
    throw new Error("must not consume");
  }
  await expect(parseDocument(source())).rejects.toMatchObject({
    diagnostic: { code: "UNSUPPORTED_CBRF_VERSION" },
  });
  expect(consumed).toBe(1);
});
for (const entry of manifest.cases.filter(
  (c) => c.validationPhase === "offline-semantic",
)) {
  it(`${entry.id}: explicit stage boundary`, async () => {
    const bytes = readFileSync(new URL(entry.file, root));
    if (["record-before-selection", "sql-command"].includes(entry.id)) {
      await expect(parseBytes(bytes)).rejects.toMatchObject({
        diagnostic: {
          code: entry.expected.diagnostic.code,
          span: {
            start: {
              line: entry.expected.diagnostic.line,
              column: entry.expected.diagnostic.column,
            },
          },
        },
      });
    } else {
      const document = await parseBytes(bytes);
      try {
        expect(document.database).toBe("db");
      } finally {
        await document.dispose();
      }
    }
  });
}
