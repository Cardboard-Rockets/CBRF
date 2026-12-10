import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  exportFile,
  parseFile,
  validateParsedDocument,
} from "../packages/core/dist/index.js";

const [, , mode, rowsValue = "100000", objectsValue = "200"] = process.argv;
const rowCount = Number(rowsValue);
const objectCount = Number(objectsValue);
assert.ok(Number.isInteger(rowCount) && rowCount > 0 && rowCount <= 1000000);
assert.ok(
  Number.isInteger(objectCount) && objectCount > 0 && objectCount <= 2000,
);
const run = promisify(execFile);

async function baseline(version, manyObjects) {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-benchmark-"));
  const file = join(temp, "snapshot.cbrf");
  const table = {
    name: "bench_rows",
    dependencies: [],
    columns: ["id", "label"],
    fingerprint: "synthetic",
  };
  const names = manyObjects
    ? Array.from({ length: objectCount }, (_, index) => ({
        kind: "procedure",
        name: `routine_${index}`,
      }))
    : [];
  const longBody = [
    "()",
    "BEGIN",
    ...Array.from({ length: 60 }, (_, i) => `  SET @benchmark_value = ${i};`),
    "END",
  ].join("\n");
  const source = {
    database: "bench_db",
    async listTables() {
      return [table.name];
    },
    async listSqlObjects() {
      return names;
    },
    async sqlObject(object) {
      return {
        status: "available",
        object,
        definition: {
          ...object,
          tail: longBody,
          dependencies: [],
          dynamicDependencies: false,
          tokenSignature: object.name,
          definerUser: "benchmark",
          definerHost: "localhost",
        },
        context: {
          characterSetClient: "utf8mb4",
          collationConnection: "utf8mb4_0900_ai_ci",
          databaseCollation: "utf8mb4_0900_ai_ci",
          sqlMode: "STRICT_TRANS_TABLES",
        },
      };
    },
    async inspect() {
      return table;
    },
    async begin() {},
    async *rows() {
      for (let i = 0; i < rowCount; i++)
        yield [String(i), "синтетическая запись " + i];
    },
    async finish() {},
    async close() {},
  };
  try {
    let stamp = performance.now();
    const exportResult = await exportFile(
      file,
      source,
      manyObjects
        ? { version, mode: "structure", objects: names }
        : { version, mode: "data" },
    );
    const exportMs = performance.now() - stamp;
    assert.equal(exportResult.status, "exported");
    assert.equal(exportResult.rows, manyObjects ? 0 : rowCount);
    const bytes = (await stat(file)).size;
    stamp = performance.now();
    const parsed = await parseFile(file);
    try {
      assert.equal(parsed.version, version);
      assert.equal(parsed.objects?.length ?? 0, names.length);
      const result = await validateParsedDocument(parsed);
      assert.notEqual(
        result.status,
        "invalid",
        JSON.stringify(result.diagnostics),
      );
      assert.equal(result.recordsChecked, manyObjects ? 0 : rowCount);
    } finally {
      await parsed.dispose();
    }
    return {
      version,
      rows: exportResult.rows,
      objects: names.length,
      bytes,
      exportMs: Math.round(exportMs),
      parseAndValidateMs: Math.round(performance.now() - stamp),
      peakRssKiB: process.resourceUsage().maxRSS,
      node: process.version,
      platform: process.platform,
    };
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

if (mode === "v1-rows" || mode === "v2-rows" || mode === "v2-objects") {
  const result = await baseline(
    mode === "v1-rows" ? "1.0" : "2.0",
    mode === "v2-objects",
  );
  process.stdout.write(JSON.stringify(result) + "\n");
} else {
  assert.equal(mode, undefined, "Run all scenarios without arguments");
  for (const kind of ["v1-rows", "v2-rows", "v2-objects"]) {
    const { stdout } = await run(
      process.execPath,
      [
        fileURLToPath(import.meta.url),
        kind,
        String(rowCount),
        String(objectCount),
      ],
      { timeout: 180000 },
    );
    process.stdout.write(stdout);
  }
}
