import { describe, expect, it } from "vitest";
import { parseDdl } from "../packages/core/dist/ddl.js";
import { compareTable } from "../packages/core/dist/comparator.js";
const origin = { line: 1, column: 1, byteOffset: 0 };
const span = { start: origin, end: origin };
function definition(lines) {
  return {
    table: "t",
    elements: lines.map((line) => parseDdl(line, origin)),
    span,
  };
}
function metadata() {
  return {
    database: "db",
    name: "t",
    server: {
      version: "8.4.13",
      lowerCaseTableNames: 0,
      sqlMode: "STRICT_TRANS_TABLES",
      charset: "utf8mb4",
      collation: "utf8mb4_0900_ai_ci",
    },
    table: {
      TABLE_TYPE: "BASE TABLE",
      ENGINE: "InnoDB",
      TABLE_COLLATION: "utf8mb4_0900_ai_ci",
      CHARACTER_SET_NAME: "utf8mb4",
      DATABASE_CHARACTER_SET: "utf8mb4",
      DATABASE_COLLATION: "utf8mb4_0900_ai_ci",
      TABLE_COMMENT: "",
      CREATE_OPTIONS: "",
    },
    columns: [
      {
        COLUMN_NAME: "id",
        COLUMN_TYPE: "int",
        IS_NULLABLE: "YES",
        COLUMN_DEFAULT: null,
        EXTRA: "",
        COLUMN_COMMENT: "",
        CHARACTER_SET_NAME: null,
        COLLATION_NAME: null,
        GENERATION_EXPRESSION: "",
      },
    ],
    indexes: [],
    foreignKeys: [],
    checks: [],
    partitions: [{ PARTITION_NAME: null }],
    createStatement: "",
  };
}
describe("semantic table comparison", () => {
  it.each(["id INT", "id INTEGER", "id INT NULL", "id INT DEFAULT NULL"])(
    "normalizes %s",
    (line) =>
      expect(compareTable(definition([line]), metadata()).equivalent).toBe(
        true,
      ),
  );
  it.each([
    ["id INT NOT NULL", "columns"],
    ["id BIGINT", "columns"],
    ["id INT DEFAULT 3", "columns"],
    ["id INT COMMENT 'a'", "columns"],
    ["id INT\nENGINE MyISAM", "table.engine"],
    ["id INT\nCOLLATE utf8mb4_bin", "table.collation"],
  ])("detects significant differences %s", (source, category) => {
    const result = compareTable(definition(source.split("\n")), metadata());
    expect(result.equivalent).toBe(false);
    expect(result.differences).toContain(category);
    expect(result.diagnostic.code).toBe("TABLE_STRUCTURE_MISMATCH");
  });
  it("normalizes decimal defaults without Number", () => {
    const m = metadata();
    m.columns[0].COLUMN_TYPE = "decimal(30,2)";
    m.columns[0].COLUMN_DEFAULT = "9007199254740993.00";
    expect(
      compareTable(definition(["id NUMERIC(30,2) DEFAULT 9007199254740993"]), m)
        .equivalent,
    ).toBe(true);
    expect(
      compareTable(definition(["id DECIMAL(30,2) DEFAULT 9007199254740992"]), m)
        .equivalent,
    ).toBe(false);
  });
  it("normalizes integer aliases with explicit defaults", () => {
    const m = metadata();
    m.columns[0].COLUMN_DEFAULT = "42";
    expect(
      compareTable(definition(["id INTEGER DEFAULT 42"]), m).equivalent,
    ).toBe(true);
  });
  it("preserves column order", () => {
    const m = metadata();
    m.columns.push({ ...m.columns[0], COLUMN_NAME: "other" });
    expect(
      compareTable(definition(["other INT", "id INT"]), m).equivalent,
    ).toBe(false);
  });
  it("normalizes integer display width", () => {
    const m = metadata();
    m.columns[0].COLUMN_TYPE = "int(11)";
    expect(compareTable(definition(["id INT"]), m).equivalent).toBe(true);
  });
  it("checks index order and name", () => {
    const m = metadata();
    m.indexes = [
      {
        INDEX_NAME: "idx",
        SEQ_IN_INDEX: 1,
        NON_UNIQUE: 1,
        COLUMN_NAME: "id",
        INDEX_TYPE: "BTREE",
        COLLATION: "A",
        SUB_PART: null,
        EXPRESSION: null,
        IS_VISIBLE: "YES",
        INDEX_COMMENT: "",
      },
    ];
    expect(
      compareTable(definition(["id INT", "INDEX idx (id)"]), m).equivalent,
    ).toBe(true);
    expect(
      compareTable(definition(["id INT", "INDEX other (id)"]), m).equivalent,
    ).toBe(false);
  });
  it("normalizes generated expressions structurally", () => {
    const m = metadata();
    m.columns[0].EXTRA = "VIRTUAL GENERATED";
    m.columns[0].GENERATION_EXPRESSION = "(1 + 2)";
    expect(
      compareTable(definition(["id INT GENERATED ALWAYS AS (1+2) VIRTUAL"]), m)
        .equivalent,
    ).toBe(true);
    expect(
      compareTable(definition(["id INT GENERATED ALWAYS AS (1+2) STORED"]), m)
        .equivalent,
    ).toBe(false);
  });
  it.each([
    "partition",
    "comment",
    "extra",
    "expression-index",
    "table-option",
  ])("rejects unsupported %s", (kind) => {
    const m = metadata();
    if (kind === "partition") m.partitions[0].PARTITION_NAME = "p";
    if (kind === "comment") m.table.TABLE_COMMENT = "secret";
    if (kind === "extra") m.columns[0].EXTRA = "INVISIBLE";
    if (kind === "expression-index")
      m.indexes = [{ EXPRESSION: "secret", INDEX_NAME: "x" }];
    if (kind === "table-option") m.table.CREATE_OPTIONS = "row_format=COMPACT";
    expect(() => compareTable(definition(["id INT"]), m)).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          code: "UNSUPPORTED_STRUCTURE_ELEMENT",
        }),
      }),
    );
  });
  it("respects lower_case_table_names", () => {
    const d = definition(["id INT"]);
    d.table = "T";
    const m = metadata();
    expect(compareTable(d, m).equivalent).toBe(false);
    m.server.lowerCaseTableNames = 1;
    expect(compareTable(d, m).equivalent).toBe(true);
  });
});
it("normalizes MySQL charset introducers in CHECK literals", () => {
  const m = metadata();
  m.checks = [
    {
      CONSTRAINT_NAME: "c",
      CHECK_CLAUSE: "(`id` > _utf8mb4'1')",
      ENFORCED: "YES",
    },
  ];
  expect(
    compareTable(definition(["id INT", "CONSTRAINT c CHECK (id > '1')"]), m)
      .equivalent,
  ).toBe(true);
  m.checks[0].CHECK_CLAUSE = "(`id` > _latin1'1')";
  expect(() =>
    compareTable(definition(["id INT", "CONSTRAINT c CHECK (id > '1')"]), m),
  ).toThrow(
    expect.objectContaining({
      diagnostic: expect.objectContaining({
        code: "UNSUPPORTED_STRUCTURE_ELEMENT",
      }),
    }),
  );
});
it("decodes server ENUM escaping without changing CBRF DDL strings", () => {
  const m = metadata();
  m.columns[0].COLUMN_TYPE = String.raw`enum('it\'s','a\\b')`;
  m.columns[0].CHARACTER_SET_NAME = "utf8mb4";
  m.columns[0].COLLATION_NAME = "utf8mb4_0900_ai_ci";
  expect(
    compareTable(definition([String.raw`id ENUM('it''s','a\b')`]), m)
      .equivalent,
  ).toBe(true);
});
it("respects NO_BACKSLASH_ESCAPES in server literals", () => {
  const m = metadata();
  m.server.sqlMode = "NO_BACKSLASH_ESCAPES";
  m.columns[0].COLUMN_TYPE = String.raw`enum('a\b')`;
  m.columns[0].CHARACTER_SET_NAME = "utf8mb4";
  m.columns[0].COLLATION_NAME = "utf8mb4_0900_ai_ci";
  expect(
    compareTable(definition([String.raw`id ENUM('a\b')`]), m).equivalent,
  ).toBe(true);
});
it.each(["comment", "default", "tablespace"])(
  "rejects unrepresentable significant %s",
  (kind) => {
    const m = metadata();
    if (kind === "comment") m.columns[0].COLUMN_COMMENT = "line\nbreak";
    if (kind === "default") m.columns[0].COLUMN_DEFAULT = "line\nbreak";
    if (kind === "tablespace") m.partitions[0].TABLESPACE_NAME = "custom";
    expect(() => compareTable(definition(["id INT"]), m)).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          code: "UNSUPPORTED_STRUCTURE_ELEMENT",
        }),
      }),
    );
  },
);
it("infers charset from explicitly supplied table collation", () => {
  const m = metadata();
  m.table.CHARACTER_SET_NAME = "latin1";
  m.table.TABLE_COLLATION = "latin1_swedish_ci";
  expect(
    compareTable(definition(["id INT", "COLLATE latin1_swedish_ci"]), m)
      .equivalent,
  ).toBe(true);
});
it("normalizes dictionary-escaped generated/default SQL expressions", () => {
  const m = metadata();
  m.columns[0].COLUMN_TYPE = "varchar(30)";
  m.columns[0].COLUMN_DEFAULT = String.raw`_utf8mb4\'it\\\'s\'`;
  m.columns[0].EXTRA = "DEFAULT_GENERATED";
  m.columns[0].CHARACTER_SET_NAME = "utf8mb4";
  m.columns[0].COLLATION_NAME = "utf8mb4_0900_ai_ci";
  expect(
    compareTable(definition(["id VARCHAR(30) DEFAULT ('it''s')"]), m)
      .equivalent,
  ).toBe(true);
  m.columns[0].COLUMN_DEFAULT = null;
  m.columns[0].EXTRA = "STORED GENERATED";
  m.columns[0].GENERATION_EXPRESSION = String.raw`_utf8mb4\'it\\\'s\'`;
  expect(
    compareTable(
      definition(["id VARCHAR(30) GENERATED ALWAYS AS ('it''s') STORED"]),
      m,
    ).equivalent,
  ).toBe(true);
});
it("normalizes typed BIT and binary defaults exactly", () => {
  const m = metadata();
  m.columns[0].COLUMN_TYPE = "bit(8)";
  m.columns[0].COLUMN_DEFAULT = "b'101'";
  expect(compareTable(definition(["id BIT(8) DEFAULT 5"]), m).equivalent).toBe(
    true,
  );
  m.columns[0].COLUMN_TYPE = "binary(3)";
  m.columns[0].COLUMN_DEFAULT = "0x41";
  expect(
    compareTable(definition(["id BINARY(3) DEFAULT 'A'"]), m).equivalent,
  ).toBe(true);
  expect(
    compareTable(definition(["id BINARY(3) DEFAULT '0x41'"]), m).equivalent,
  ).toBe(false);
});
it("compares FLOAT defaults after type-specific rounding", () => {
  const m = metadata();
  m.columns[0].COLUMN_TYPE = "float";
  m.columns[0].COLUMN_DEFAULT = "0.1";
  expect(
    compareTable(definition(["id FLOAT DEFAULT 0.10000000149011612"]), m)
      .equivalent,
  ).toBe(true);
});
