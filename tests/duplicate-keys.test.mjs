import { describe, expect, it } from "vitest";
import {
  duplicatePredicate,
  readUniqueKeys,
} from "../packages/core/dist/duplicate-keys.js";

const columns = [
  { COLUMN_NAME: "id" },
  { COLUMN_NAME: "tenant" },
  { COLUMN_NAME: "user`name" },
];
const index = (name, column, sequence, prefix = null, unique = true) => ({
  INDEX_NAME: name,
  NON_UNIQUE: unique ? "0" : 1,
  SEQ_IN_INDEX: sequence,
  COLUMN_NAME: column,
  SUB_PART: prefix,
  EXPRESSION: null,
});
const keysFrom = (...indexes) => readUniqueKeys({ columns, indexes });

describe("authoritative duplicate keys", () => {
  it("uses each complete unique key with its prefix and index ordering", () => {
    const keys = keysFrom(
      index("PRIMARY", "id", 1),
      index("uq_user", "user`name", 2, "12"),
      index("ignored", "tenant", 1, null, false),
      index("uq_user", "tenant", 1),
    );
    expect(keys).toEqual([
      { name: "PRIMARY", parts: [{ column: "id", prefix: null }] },
      {
        name: "uq_user",
        parts: [
          { column: "tenant", prefix: null },
          { column: "user`name", prefix: 12 },
        ],
      },
    ]);
    expect(duplicatePredicate(keys)).toBe(
      "(target.`id` = candidate.`id`) OR " +
        "(target.`tenant` = candidate.`tenant` AND " +
        "LEFT(target.`user``name`, 12) = LEFT(candidate.`user``name`, 12))",
    );
  });

  it("distinguishes no unique indexes from unverifiable metadata", () => {
    expect(
      duplicatePredicate(keysFrom(index("ix", "id", 1, null, false))),
    ).toBe(null);
    expect(keysFrom(index("bad", "nonexistent", 1))).toBeUndefined();
    expect(keysFrom(index("bad", "id", 2))).toBeUndefined();
    expect(keysFrom(index("bad", "id", 1, "0"))).toBeUndefined();
    expect(
      keysFrom(index("bad", "id", 1), index("bad", "tenant", 1)),
    ).toBeUndefined();
    expect(
      keysFrom(index("bad", "id", 1), index("bad", "tenant", 2, null, false)),
    ).toBeUndefined();
    expect(
      keysFrom({ ...index("bad", null, 1), EXPRESSION: "unsupported" }),
    ).toBeUndefined();
  });
});
