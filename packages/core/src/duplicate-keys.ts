import { quoteIdentifier } from "./mysql.js";
import type { TableMetadata } from "./mysql-schema.js";

interface UniqueKeyPart {
  readonly column: string;
  readonly prefix: number | null;
}

export interface UniqueKey {
  readonly name: string;
  readonly parts: readonly UniqueKeyPart[];
}

function readInteger(input: unknown, min: number): number | undefined {
  if (
    typeof input !== "number" &&
    (typeof input !== "string" || !/^\d+$/.test(input))
  )
    return undefined;
  const n = Number(input);
  return Number.isSafeInteger(n) && n >= min ? n : undefined;
}

/** Server indexes, not a CREATE fragment from the input file, attest uniqueness. */
export function readUniqueKeys(
  metadata: Pick<TableMetadata, "columns" | "indexes">,
): UniqueKey[] | undefined {
  const columns = new Set(metadata.columns.map((row) => row.COLUMN_NAME));
  const groups = new Map<string, Map<number, UniqueKeyPart>>();
  const kinds = new Map<string, number>();
  for (const row of metadata.indexes) {
    const name = row.INDEX_NAME;
    const type = readInteger(row.NON_UNIQUE, 0);
    if (typeof name !== "string" || !name || (type !== 0 && type !== 1))
      return undefined;
    if (kinds.has(name) && kinds.get(name) !== type) return undefined;
    kinds.set(name, type);
    if (type !== 0) continue;
    const column = row.COLUMN_NAME;
    const position = readInteger(row.SEQ_IN_INDEX, 1);
    const prefix = row.SUB_PART === null ? null : readInteger(row.SUB_PART, 1);
    if (
      row.EXPRESSION !== null ||
      typeof column !== "string" ||
      !column ||
      !columns.has(column) ||
      position === undefined ||
      prefix === undefined
    )
      return undefined;
    let parts = groups.get(name);
    if (!parts) groups.set(name, (parts = new Map()));
    if (parts.has(position)) return undefined;
    parts.set(position, { column, prefix });
  }

  const keys: UniqueKey[] = [];
  for (const [name, group] of groups) {
    const parts: UniqueKeyPart[] = [];
    for (let position = 1; position <= group.size; position++) {
      const part = group.get(position);
      if (!part) return undefined;
      parts.push(part);
    }
    keys.push({ name, parts });
  }
  return keys;
}

/**
 * Join a target to exactly one candidate normalized in a same-schema scratch
 * table. Each comparison uses MySQL's own column types and collations.
 * Plain equality ensures NULL never counts as a unique-index collision.
 * Callers must lock matches and refuse ambiguous/unverified results.
 */
export function duplicatePredicate(keys: readonly UniqueKey[]): string | null {
  if (!keys.length) return null;
  const value = (alias: "target" | "candidate", part: UniqueKeyPart) => {
    const column = `${alias}.${quoteIdentifier(part.column)}`;
    if (part.prefix === null) return column;
    if (!Number.isSafeInteger(part.prefix) || part.prefix < 1)
      throw new Error("Invalid index prefix");
    return `LEFT(${column}, ${part.prefix})`;
  };
  return keys
    .map(({ parts }) => {
      if (!parts.length) throw new Error("Empty unique key");
      return (
        "(" +
        parts
          .map(
            (part) => `${value("target", part)} = ${value("candidate", part)}`,
          )
          .join(" AND ") +
        ")"
      );
    })
    .join(" OR ");
}
