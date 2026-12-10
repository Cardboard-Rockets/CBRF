import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { exportFile, parseFile } from "../packages/core/dist/index.js";
import { exportSqlObject } from "../packages/core/dist/export-sql-object.js";

const object = { kind: "view", name: "v" };
const metadata = {
  status: "available",
  object,
  definition: {
    ...object,
    tail: "AS SELECT 1\n\n# note",
    tokenSignature: "test",
    dependencies: [],
    dynamicDependencies: false,
    definerUser: "reader",
    definerHost: "localhost",
    algorithm: "UNDEFINED",
    security: "INVOKER",
  },
  context: {
    characterSetClient: "utf8mb4",
    collationConnection: "utf8mb4_0900_ai_ci",
  },
};

function mock(current = metadata) {
  return {
    database: "fixture_db",
    listTables: vi.fn(async () => []),
    listSqlObjects: vi.fn(async () => [object]),
    sqlObject: vi.fn(async () => current),
    inspect: vi.fn(),
    begin: vi.fn(async () => {}),
    rows: vi.fn(),
    finish: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}
async function withTarget(test) {
  const temp = await mkdtemp(join(tmpdir(), "cbrf-v2-export-test-"));
  try {
    await test(join(temp, "out.cbrf"), temp);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

it("exports 2.0 objects without tables and loads the newly written file", async () => {
  await withTarget(async (file) => {
    const source = mock();
    const result = await exportFile(file, source, {
      mode: "structure",
      version: "2.0",
      objects: [object],
    });
    expect(result).toMatchObject({
      status: "exported",
      version: "2.0",
      tables: [],
      objects: [object],
    });
    expect(source.begin).toHaveBeenCalledWith([], undefined);
    expect(source.rows).not.toHaveBeenCalled();
    const bytes = await readFile(file, "utf8");
    expect(bytes).toContain("%CBRF 2.0\n");
    expect(bytes.endsWith("\n---\n")).toBe(true);
    const parsed = await parseFile(file);
    try {
      expect(parsed.objects[0].fragments.map(({ text }) => text)).toEqual([
        "AS SELECT 1",
        "",
        "# note",
      ]);
      expect(parsed.objects[0].metadata.map(({ key }) => key)).toEqual([
        "ALGORITHM",
        "SQL_SECURITY",
        "DEFINER_USER",
        "DEFINER_HOST",
        "CHARACTER_SET_CLIENT",
        "COLLATION_CONNECTION",
      ]);
    } finally {
      await parsed.dispose();
    }
  });
});

it.each([{ mode: "structure" }, { mode: "data", version: "2.0" }])(
  "does not silently omit requested objects for %s",
  async (options) =>
    withTarget(async (file, temp) => {
      const source = mock();
      await expect(
        exportFile(file, source, { ...options, objects: [object] }),
      ).rejects.toMatchObject({
        diagnostic: { code: "EXPORT_OBJECTS_REQUIRE_V2_STRUCTURE" },
      });
      expect(source.begin).not.toHaveBeenCalled();
      expect(await readdir(temp)).toEqual([]);
    }),
);

it("previews missing dependencies and includes known tables only on demand", async () => {
  await withTarget(async (file, temp) => {
    const source = mock({
      ...metadata,
      definition: {
        ...metadata.definition,
        dependencies: [{ kind: "relation", name: "base" }],
      },
    });
    source.listTables.mockResolvedValue(["base"]);
    const options = { mode: "structure", version: "2.0", objects: [object] };
    const plan = await exportFile(file, source, options);
    expect(plan).toMatchObject({
      status: "needs-decision",
      missingDependencies: ["base"],
    });
    expect(await readdir(temp)).toEqual([]);
    const base = await parseFileFromString("fixture_db\n@base\n|id INT\n---\n");
    source.inspect.mockResolvedValue({
      name: "base",
      fingerprint: "stable",
      dependencies: [],
      columns: ["id"],
      definition: base,
    });
    const result = await exportFile(file, source, {
      ...options,
      dependencyPolicy: "include",
    });
    expect(result).toMatchObject({ status: "exported", tables: ["base"] });
  });
});

async function parseFileFromString(text) {
  const { parseBytes } = await import("../packages/core/dist/index.js");
  const document = await parseBytes(text);
  try {
    return document.definitions[0];
  } finally {
    await document.dispose();
  }
}

it("does not publish an object whose definition changed during export", async () => {
  await withTarget(async (file, temp) => {
    const source = mock();
    source.sqlObject.mockResolvedValueOnce(metadata).mockResolvedValueOnce({
      ...metadata,
      definition: { ...metadata.definition, tail: "AS SELECT 2" },
    });
    await expect(
      exportFile(file, source, {
        mode: "structure",
        version: "2.0",
        objects: [object],
      }),
    ).rejects.toMatchObject({ diagnostic: { code: "EXPORT_OBJECTS_CHANGED" } });
    expect(await readdir(temp)).toEqual([]);
    expect(source.close).toHaveBeenCalledOnce();
  });
});

it("refuses an SQL tail that would be altered by the format envelope", () => {
  expect(() =>
    exportSqlObject({
      ...metadata,
      definition: { ...metadata.definition, tail: "\n%not_metadata" },
    }),
  ).toThrow();
});
