import { expect, it } from "vitest";
import { exportSchemaFingerprint as hash } from "../packages/core/dist/export-mysql-metadata.js";

const create = (counter, comment = " AUTO_INCREMENT=54 ", col = "INT") =>
  "CREATE TABLE `t` (\n" +
  "  `id` " +
  col +
  " NOT NULL AUTO_INCREMENT,\n" +
  "  PRIMARY KEY (`id`)\n" +
  ") /*!50100 TABLESPACE `data` */ ENGINE=InnoDB" +
  (counter ? " AUTO_INCREMENT=" + counter : "") +
  " DEFAULT CHARSET=utf8mb4 COMMENT='" +
  comment +
  "'";

const fixture = {
  database: "db",
  name: "t",
  server: { sqlMode: "" },
  table: { ENGINE: "InnoDB", TABLE_COLLATION: "utf8mb4_0900_ai_ci" },
  columns: [{ COLUMN_NAME: "id", ORDINAL_POSITION: 1 }],
  indexes: [{ INDEX_NAME: "PRIMARY", SEQ_IN_INDEX: 1, CARDINALITY: 4 }],
  foreignKeys: [],
  checks: [
    { CONSTRAINT_NAME: "a", CHECK_CLAUSE: "id > 0" },
    { CONSTRAINT_NAME: "b", CHECK_CLAUSE: "id < 100" },
  ],
  partitions: [],
  createStatement: create(6),
};

it("ignores metadata row ordering, cardinality, and volatile counters after a tablespace clause", () => {
  const refreshed = {
    ...fixture,
    createStatement: create(8),
    checks: [...fixture.checks].reverse(),
    indexes: [{ CARDINALITY: 55, SEQ_IN_INDEX: 1, INDEX_NAME: "PRIMARY" }],
  };
  expect(hash(fixture)).toBe(hash(refreshed));
  expect(hash(fixture)).toBe(
    hash({ ...refreshed, createStatement: create(null) }),
  );
});

it("does not hide real changes to column types, checks, or an AUTO_INCREMENT-like literal", () => {
  expect(hash(fixture)).not.toBe(
    hash({ ...fixture, createStatement: create(8, " AUTO_INCREMENT=24 ") }),
  );
  expect(hash(fixture)).not.toBe(
    hash({
      ...fixture,
      createStatement: create(8, " AUTO_INCREMENT=54 ", "BIGINT"),
    }),
  );
  expect(hash(fixture)).not.toBe(
    hash({ ...fixture, checks: [fixture.checks[0]] }),
  );
});

it("normalizes only table-header capitalization in macOS-style case mode", () => {
  const mixed = {
    ...fixture,
    name: "medicalCards",
    server: { ...fixture.server, lowerCaseTableNames: 2 },
    createStatement: fixture.createStatement.replace(
      "CREATE TABLE `t`",
      "CREATE TABLE `medicalCards`",
    ),
  };
  const lower = {
    ...mixed,
    createStatement: mixed.createStatement.replace(
      "CREATE TABLE `medicalCards`",
      "CREATE TABLE `medicalcards`",
    ),
  };
  expect(hash(mixed)).toBe(hash(lower));
  const caseSensitive = { ...mixed.server, lowerCaseTableNames: 0 };
  expect(hash({ ...mixed, server: caseSensitive })).not.toBe(
    hash({ ...lower, server: caseSensitive }),
  );
  expect(hash(mixed)).not.toBe(
    hash({
      ...lower,
      createStatement: lower.createStatement.replace(
        "CREATE TABLE `medicalcards`",
        "CREATE TABLE `another`",
      ),
    }),
  );
  expect(hash(mixed)).not.toBe(
    hash({
      ...lower,
      createStatement: lower.createStatement.replace("`id` INT", "`id` BIGINT"),
    }),
  );
});
