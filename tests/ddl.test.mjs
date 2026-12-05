import { describe, expect, it } from "vitest";
import { parseDdl } from "../packages/core/dist/ddl.js";

const origin = { line: 3, column: 2, byteOffset: 6 };
const parse = (text) => parseDdl(text, origin);

describe("finite DDL profile", () => {
  it.each([
    "id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT",
    "price DECIMAL(65,30) DEFAULT -1.25e+2",
    "v NUMERIC DEFAULT (+1 * 2)",
    "v DOUBLE PRECISION",
    "v FLOAT",
    "v CHAR",
    "v VARCHAR(8)",
    "v BINARY",
    "v VARBINARY(8)",
    "v LONGBLOB",
    "v LONGTEXT",
    "v DATE",
    "v YEAR",
    "v DATETIME(6)",
    "v TIME(6)",
    "v TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)",
    "v BIT(8)",
    "v JSON",
    "v ENUM('a','b''c')",
    "v SET('a','b')",
    "v INT GENERATED ALWAYS AS (price * quantity) STORED",
    "v INT GENERATED ALWAYS AS ((price + 2) * quantity) VIRTUAL",
    "v VARCHAR(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci COMMENT 'a\\b''c'",
  ])("parses a typed column: %s", (source) => {
    const node = parse(source);
    expect(node.kind).toBe("column");
    expect(node.type.name).toBeTypeOf("string");
    expect(node.span.start).toEqual(origin);
    expect(node.span.end.column).toBe(origin.column + [...source].length);
  });

  it.each([
    ["PRIMARY KEY (a,b)", "primary"],
    ["CONSTRAINT pk PRIMARY KEY (a)", "primary"],
    ["UNIQUE KEY uq (a,b)", "unique"],
    ["INDEX idx (name(12) DESC,a ASC)", "index"],
    [
      "CONSTRAINT fk FOREIGN KEY ix (a) REFERENCES parent (id) ON UPDATE CASCADE ON DELETE SET NULL",
      "foreign",
    ],
    [
      "CONSTRAINT positive CHECK (NOT a = 1 OR b IS NOT NULL AND c > -2) NOT ENFORCED",
      "check",
    ],
    ["ENGINE InnoDB", "table-option"],
    ["CHARACTER SET utf8mb4", "table-option"],
    ["COLLATE utf8mb4_0900_ai_ci", "table-option"],
  ])("parses %s", (source, kind) => expect(parse(source).kind).toBe(kind));

  it("preserves numeric spelling and independent DDL string escaping", () => {
    expect(
      parse("v BIGINT DEFAULT 9223372036854775807").attributes[0].value.value,
    ).toBe("9223372036854775807");
    expect(parse("v TEXT COMMENT 'a\\n''b'").attributes[0].value).toBe(
      "a\\n'b",
    );
  });

  it("represents precedence as typed postfix", () => {
    const expression = parse("CHECK (NOT a = 1 OR b + 2 * 3 > 4)").expression;
    expect(expression.postfix.map((token) => token.value)).toEqual([
      "a",
      "1",
      "=",
      "NOT",
      "b",
      "2",
      "3",
      "*",
      "+",
      "4",
      ">",
      "OR",
    ]);
  });

  it("handles deep parentheses without recursive expression parsing", () => {
    const depth = 20000;
    const node = parse(
      "CHECK (" + "(".repeat(depth) + "1" + ")".repeat(depth) + ")",
    );
    expect(node.expression.postfix).toHaveLength(1);
  });

  it.each([
    "id INT; DROP TABLE users",
    "DROP TABLE users",
    "v VARCHAR",
    "v INT(11)",
    "v INT GENERATED ALWAYS AS (ABS(a)) STORED",
    "v INT GENERATED ALWAYS AS (a + 1) 'STORED'",
    "v INT GENERATED ALWAYS AS (a + 1) `STORED`",
    "v INT GENERATED ALWAYS AS (a + 1) 'VIRTUAL'",
    "v INT GENERATED ALWAYS AS (a + 1) `VIRTUAL`",
    "ASC INT",
    "DESC INT",
    "CHECK (a +)",
    "CHECK (a + NOT b)",
    "CHECK (- NOT a)",
    "CHECK (a = b = c)",
    "CHECK (a IS NULL = b)",
    "`😀` INT",
    "`a\u0000` INT",
    "INT INT",
    "CHECK ()",
    "CHECK (SELECT 1)",
    "v JSON DEFAULT @session",
    "INDEX idx ((a+1))",
    "FOREIGN KEY (a) REFERENCES other.parent(id)",
    "v TEXT COMMENT 'unterminated",
    "v INT GENERATED ALWAYS AS (a * 2)",
    "v INT ON UPDATE now()",
  ])("rejects grammar escape: %s", (source) =>
    expect(() => parse(source)).toThrow(),
  );

  it("diagnoses unsupported commands without exposing their content", () => {
    try {
      parse("DROP TABLE confidential");
    } catch (error) {
      expect(error.diagnostic.code).toBe("UNSUPPORTED_STRUCTURE_ELEMENT");
      expect(error.diagnostic.span.start).toEqual(origin);
      expect(error.message).not.toContain("confidential");
    }
  });
});
