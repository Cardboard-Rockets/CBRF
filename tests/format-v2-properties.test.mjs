import { Buffer } from "node:buffer";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  parseBytes,
  validateParsedDocument,
} from "../packages/core/dist/index.js";
import { checkSqlObject } from "../packages/core/dist/sql-object-validator.js";

function prng(seed) {
  let state = seed >>> 0;
  return (limit) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
}

it("preserves seeded valid row literals across 1.0, 2.0 and UTF-8 line forms", async () => {
  const rand = prng(0xc8bf2026);
  const alphabet = [
    "a",
    "я",
    "界",
    "🧪",
    "\\",
    '"',
    "\n",
    "\t",
    "---",
    ".",
    "#",
  ];
  for (let index = 0; index < 60; index++) {
    const version = index % 2 ? "1.0" : "2.0";
    const line = index % 3 ? "\n" : "\r\n";
    const value = Array.from(
      { length: rand(20) },
      () => alphabet[rand(alphabet.length)],
    ).join("");
    const parsed = await parseBytes(
      Buffer.from(
        [
          "bench_db",
          "%CBRF " + version,
          "@column_test",
          "|id INT NOT NULL PRIMARY KEY",
          "|value_text VARCHAR(99)",
          "---",
          "|column_test|",
          "|id",
          "|value_text",
          "---",
          '!"1"',
          "!" + JSON.stringify(value),
          "---",
          "",
        ].join(line),
        "utf8",
      ),
    );
    try {
      expect(parsed.version).toBe(version);
      for await (const row of parsed.spool.records())
        expect(row.values[1]).toMatchObject({ kind: "string", value });
      expect((await validateParsedDocument(parsed)).status).not.toBe("invalid");
    } finally {
      await parsed.dispose();
    }
  }
});

it("separates SQL strings and comments from top-level statement boundaries", async () => {
  const rand = prng(0x71a1b223);
  const bits = ["x", "---", "|", "a; b", "#", "漢字", "''", "/* marker */"];
  for (let index = 0; index < 40; index++) {
    const sql =
      "AS SELECT '" +
      Array.from({ length: 6 }, () => bits[rand(bits.length)]).join(" ") +
      "' AS label";
    for (const [suffix, expected] of [
      ["", "checked"],
      ["; SELECT 2", "invalid"],
    ]) {
      const parsed = await parseBytes(
        "bench_db\n%CBRF 2.0\nview@fixture_v\n|" + sql + suffix + "\n---\n",
      );
      try {
        expect(parsed.objects[0].fragments[0].text).toBe(sql + suffix);
        expect(
          checkSqlObject(parsed.objects[0], {
            serverVersion: 80413,
            sqlMode: "",
          }).status,
        ).toBe(expected);
      } finally {
        await parsed.dispose();
      }
    }
  }
});

it.each(["\u0000", "\r"])(
  "rejects raw control characters in identifier %j",
  async (control) => {
    await expect(
      parseBytes(
        "bench_db\n%CBRF 2.0\nview@`bad" +
          control +
          "name`\n|AS SELECT 1\n---\n",
      ),
    ).rejects.toHaveProperty("diagnostic");
  },
);

it("disposes spool files when a structural read fails or is cancelled", async () => {
  const tempRoot = await mkdtemp(join(tmpdir(), "cbrf-property-spool-"));
  const text = 'bench_db\n%CBRF 2.0\n|item|\n|id\n---\n!"1"\n---\n';
  try {
    await expect(
      parseBytes(text + "view@incomplete\n|AS SELECT 1\n", { tempRoot }),
    ).rejects.toHaveProperty("diagnostic");
    expect(await readdir(tempRoot)).toEqual([]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      parseBytes(text, { tempRoot, signal: controller.signal }),
    ).rejects.toMatchObject({
      diagnostic: { code: "CANCELLED" },
    });
    expect(await readdir(tempRoot)).toEqual([]);
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});

it("bounds the size of one object even across legal-looking comment fragments", async () => {
  const input =
    "bench_db\n%CBRF 2.0\nview@fixture_v\n|AS SELECT 1\n" +
    "|# a synthetic comment\n".repeat(100_000) +
    "---\n";
  await expect(parseBytes(input)).rejects.toMatchObject({
    diagnostic: { code: "OBJECT_BODY_LIMIT" },
  });
});
