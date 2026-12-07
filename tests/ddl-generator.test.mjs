import { it, expect } from "vitest";
import { generateCreateTable } from "../packages/core/dist/ddl-generator.js";
import { parseBytes } from "../packages/core/dist/index.js";
async function model(lines) {
  const doc = await parseBytes("fixture\n@t\n" + lines + "\n---\n");
  try {
    return doc.definitions[0];
  } finally {
    await doc.dispose();
  }
}
it("generates typed constraints expressions comments and escaped identifiers", async () => {
  const d = await model(
    "|id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT\n|label VARCHAR(30) DEFAULT 'it''s\\value' COMMENT 'safe'\n|qty INT DEFAULT 2\n|total INT GENERATED ALWAYS AS (qty + 1) STORED\n|PRIMARY KEY (id)\n|CHECK (qty >= 0)\n|ENGINE InnoDB",
  );
  const sql = generateCreateTable("db`name", d);
  expect(sql).toContain("CREATE TABLE `db``name`.`t`");
  expect(sql).toContain("DEFAULT 'it''s\\value'");
  expect(sql).toContain("GENERATED ALWAYS AS (`qty` + 1) STORED");
});
it("rejects forged arbitrary SQL fields rather than trusting a TypeScript cast", async () => {
  const d = await model("|id INT");
  d.elements[0].type.name = "INT); DROP TABLE victim; --";
  expect(() => generateCreateTable("fixture", d)).toThrow();
  d.elements[0].type.name = "INT";
  d.elements.push({
    kind: "table-option",
    option: "engine",
    value: "MyISAM",
    span: d.span,
  });
  expect(() => generateCreateTable("fixture", d)).toThrow();
});
it("quotes malicious identifiers and literals as data", async () => {
  const d = await model("|id INT\n|body VARCHAR(40) DEFAULT 'x' ");
  d.table = "x`; DROP TABLE y; --";
  const sql = generateCreateTable("fixture", d);
  expect(sql).toContain("`x``; DROP TABLE y; --`");
});
