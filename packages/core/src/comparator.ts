import {
  parseDdl,
  type DdlNode,
  type DdlType,
  type DdlDefault,
  type DdlExpression,
  type KeyPart,
} from "./ddl.js";
import { CbrfError, type Diagnostic } from "./model.js";
import type { Definition } from "./parser.js";
import type { MetadataRow, TableMetadata } from "./mysql-schema.js";

type Column = Extract<DdlNode, { kind: "column" }>;
interface NormalColumn {
  name: string;
  type: unknown;
  nullable: boolean;
  defaultValue: unknown;
  autoIncrement: boolean;
  generated: unknown;
  onUpdate: unknown;
  comment: string;
  charset: string | null;
  collation: string | null;
}
interface NormalKey {
  kind: string;
  name: string | null;
  columns: unknown[];
}
export interface TableComparison {
  equivalent: boolean;
  differences: string[];
  diagnostic?: Diagnostic;
}
const value = (row: MetadataRow, key: string) =>
  row[key] === null || row[key] === undefined ? null : String(row[key]);
const lower = (name: string) => name.toLowerCase();
const numericTypes = new Set([
  "TINYINT",
  "SMALLINT",
  "MEDIUMINT",
  "INT",
  "INTEGER",
  "BIGINT",
  "DECIMAL",
  "NUMERIC",
  "FLOAT",
  "DOUBLE",
]);
const integerTypes = new Set([
  "TINYINT",
  "SMALLINT",
  "MEDIUMINT",
  "INT",
  "INTEGER",
  "BIGINT",
]);
function normalizedNumber(input: string): string {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(input);
  if (!match || !(match[2] || match[3])) return input;
  let digits = ((match[2] ?? "") + (match[3] ?? "")).replace(/^0+/, "");
  if (!digits) return "0";
  let exponent = BigInt(match[4] ?? "0") - BigInt((match[3] ?? "").length);
  while (digits.endsWith("0")) {
    digits = digits.slice(0, -1);
    exponent++;
  }
  return (match[1] === "-" ? "-" : "") + digits + "e" + exponent;
}
function typeModel(type: DdlType): unknown {
  const name =
    type.name === "INTEGER"
      ? "INT"
      : type.name === "NUMERIC"
        ? "DECIMAL"
        : type.name === "DOUBLE PRECISION"
          ? "DOUBLE"
          : type.name;
  let parameters = type.parameters;
  if (integerTypes.has(name) || ["DATE", "YEAR"].includes(name))
    parameters = [];
  else if (name === "DECIMAL")
    parameters = [parameters[0] ?? "10", parameters[1] ?? "0"];
  else if (["CHAR", "BINARY", "BIT"].includes(name))
    parameters = [parameters[0] ?? "1"];
  else if (["TIME", "DATETIME", "TIMESTAMP"].includes(name))
    parameters = [parameters[0] ?? "0"];
  return { name, parameters, unsigned: type.unsigned };
}
function expressionModel(expression: DdlExpression): unknown {
  return expression.postfix.map((item) => ({
    kind: item.kind,
    value:
      item.kind === "identifier"
        ? lower(item.value)
        : item.kind === "number"
          ? normalizedNumber(item.value)
          : item.kind === "operator" && item.value === "!="
            ? "<>"
            : item.value,
  }));
}
function defaultModel(
  input: DdlDefault | null,
  nullable: boolean,
  type: DdlType,
  serverRendered = false,
): unknown {
  if (!input || input.kind === "null")
    return input?.kind === "null" || nullable
      ? { kind: "null" }
      : { kind: "absent" };
  if (input.kind === "expression" && input.expression.postfix.length === 1) {
    const atom = input.expression.postfix[0]!;
    if (atom.kind === "null")
      return defaultModel({ kind: "null" }, nullable, type, serverRendered);
    if (atom.kind === "number" || atom.kind === "string")
      return defaultModel(
        { kind: atom.kind, value: atom.value },
        nullable,
        type,
        false,
      );
  }
  if (
    (input.kind === "number" || input.kind === "string") &&
    type.name === "BIT"
  ) {
    const width = Number(type.parameters[0] ?? "1");
    if (!Number.isInteger(width) || width < 1 || width > 64)
      return { kind: "invalid-bit-width" };
    const literal = serverRendered ? /^b'([01]*)'$/i.exec(input.value) : null;
    const integer = literal
      ? BigInt("0b" + (literal[1] || "0"))
      : /^[+]?[0-9]+$/.test(input.value)
        ? BigInt(input.value)
        : null;
    return integer === null
      ? { kind: "unresolved-bit", value: input.value }
      : {
          kind: "bit",
          value: integer.toString(2).padStart(width, "0"),
        };
  }
  if (
    input.kind === "string" &&
    [
      "BINARY",
      "VARBINARY",
      "TINYBLOB",
      "BLOB",
      "MEDIUMBLOB",
      "LONGBLOB",
    ].includes(type.name)
  ) {
    const hex = serverRendered
      ? /^(?:0x([0-9a-f]*)|x'([0-9a-f]*)')$/i.exec(input.value)
      : null;
    const bytes = hex
      ? Buffer.from(hex[1] ?? hex[2] ?? "", "hex")
      : Buffer.from(input.value, "utf8");
    const length =
      type.name === "BINARY" ? Number(type.parameters[0] ?? "1") : bytes.length;
    if (
      !Number.isInteger(length) ||
      length < 0 ||
      (type.name === "BINARY" && length > 255)
    )
      return { kind: "invalid-binary-length" };
    return {
      kind: "binary",
      value: bytes
        .toString("hex")
        .padEnd(Math.max(length, bytes.length) * 2, "0"),
    };
  }
  if (
    (input.kind === "number" || input.kind === "string") &&
    ["FLOAT", "DOUBLE"].includes(type.name)
  ) {
    const number = Number(input.value);
    return {
      kind: "approximate",
      value: Number.isFinite(number)
        ? String(type.name === "FLOAT" ? Math.fround(number) : number)
        : input.value,
    };
  }
  if (input.kind === "number")
    return {
      kind: numericTypes.has(type.name) ? "number" : "string",
      value: numericTypes.has(type.name)
        ? normalizedNumber(input.value)
        : input.value,
    };
  if (input.kind === "string")
    return {
      kind: numericTypes.has(type.name) ? "number" : "string",
      value: numericTypes.has(type.name)
        ? normalizedNumber(input.value)
        : input.value,
    };
  if (input.kind === "current-timestamp")
    return { kind: "current-timestamp", precision: input.precision ?? "0" };
  return input.kind === "expression"
    ? { kind: "expression", value: expressionModel(input.expression) }
    : { kind: "string", value: input.value };
}
function canonicalParts(parts: KeyPart[]): unknown[] {
  return parts.map((part) => ({
    name: lower(part.name),
    prefix: part.prefix,
    direction: part.direction ?? "ASC",
  }));
}
function sorted(items: unknown[]): unknown[] {
  return items.sort((a, b) =>
    JSON.stringify(a).localeCompare(JSON.stringify(b)),
  );
}

/** MySQL dictionary expressions can escape SQL quote delimiters one additional time. */
function dictionaryExpression(source: string): string {
  let index = 0;
  let dictionaryEscaped = false;
  while (index < source.length) {
    const character = source[index]!;
    if (character === "`" || character === "'") {
      const quote = character;
      index++;
      while (index < source.length) {
        if (source[index] === "\\") {
          index += 2;
          continue;
        }
        if (source[index++] === quote) {
          if (source[index] === quote) index++;
          else break;
        }
      }
      continue;
    }
    if (character === "_" && /^_[A-Za-z0-9]+\\'/.test(source.slice(index))) {
      dictionaryEscaped = true;
      break;
    }
    index++;
  }
  if (!dictionaryEscaped) return source;
  let result = "";
  for (index = 0; index < source.length; index++) {
    if (source[index] === "`") {
      const start = index++;
      while (index < source.length) {
        if (source[index++] === "`") {
          if (source[index] === "`") index++;
          else break;
        }
      }
      result += source.slice(start, index);
      index--;
      continue;
    }
    if (
      source[index] === "\\" &&
      (source[index + 1] === "\\" || source[index + 1] === "'")
    )
      index++;
    result += source[index]!;
  }
  return result;
}

/** Convert server-rendered SQL literals to CBRF DDL literals, preserving values. */
export function normalizeServerLiterals(
  source: string,
  charset: string | null,
  noBackslashEscapes: boolean,
): string {
  let result = "";
  let index = 0;
  while (index < source.length) {
    if (source[index] === "`") {
      const start = index++;
      while (index < source.length) {
        if (source[index++] === "`") {
          if (source[index] === "`") index++;
          else break;
        }
      }
      result += source.slice(start, index);
      continue;
    }
    if (
      source[index] === "_" &&
      (index === 0 || !/[A-Za-z0-9_$]/.test(source[index - 1]!))
    ) {
      const introducer = /^_([A-Za-z0-9]+)[ \t]*(?=')/.exec(
        source.slice(index),
      );
      if (introducer) {
        if (!charset || lower(introducer[1]!) !== lower(charset))
          throw new Error("Unsupported literal character set.");
        index += introducer[0].length;
      }
    }
    if (source[index] !== "'") {
      result += source[index++]!;
      continue;
    }
    index++;
    let decoded = "";
    let closed = false;
    while (index < source.length) {
      const character = source[index++]!;
      if (character === "'") {
        if (source[index] === "'") {
          decoded += "'";
          index++;
        } else {
          closed = true;
          break;
        }
      } else if (character === "\\" && !noBackslashEscapes) {
        if (index >= source.length)
          throw new Error("Incomplete server literal.");
        const escaped = source[index++]!;
        const escapes: Record<string, string> = {
          "0": "\0",
          b: "\b",
          n: "\n",
          r: "\r",
          t: "\t",
          Z: "\x1a",
          "'": "'",
          '"': '"',
          "\\": "\\",
        };
        decoded +=
          escaped === "%" || escaped === "_"
            ? "\\" + escaped
            : (escapes[escaped] ?? escaped);
      } else decoded += character;
    }
    if (!closed) throw new Error("Incomplete server literal.");
    // Raw CR/LF cannot be expressed inside a one-physical-line CBRF DDL string.
    if (decoded.includes("\r") || decoded.includes("\n"))
      throw new Error("Multiline server DDL literal is outside the profile.");
    result += "'" + decoded.replaceAll("'", "''") + "'";
  }
  return result;
}

/** Read-only semantic comparison. Unknown significant metadata fails explicitly. */
export function compareTable(
  definition: Definition,
  metadata: TableMetadata,
): TableComparison {
  const unsupported = (): never => {
    throw new CbrfError(
      "UNSUPPORTED_STRUCTURE_ELEMENT",
      definition.span,
      "semantic",
    );
  };
  const parse = (
    source: string,
    charset: string | null = value(metadata.table, "CHARACTER_SET_NAME"),
  ): DdlNode => {
    try {
      return parseDdl(
        normalizeServerLiterals(
          source,
          charset,
          metadata.server.sqlMode.split(",").includes("NO_BACKSLASH_ESCAPES"),
        ),
        definition.span.start,
      );
    } catch {
      return unsupported();
    }
  };
  const differences: string[] = [];
  const compare = (category: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) !== JSON.stringify(b)) differences.push(category);
  };
  const tableIdentity = (name: string) =>
    metadata.server.lowerCaseTableNames === 0 ? name : lower(name);
  if (
    value(metadata.table, "TABLE_TYPE") &&
    value(metadata.table, "TABLE_TYPE") !== "BASE TABLE"
  )
    unsupported();
  if (value(metadata.table, "TABLE_COMMENT")) unsupported();
  if (metadata.partitions.some((row) => value(row, "PARTITION_NAME") !== null))
    unsupported();
  if (
    metadata.partitions.some((row) => {
      const tablespace = value(row, "TABLESPACE_NAME");
      return tablespace !== null && tablespace !== "innodb_file_per_table";
    })
  )
    unsupported();
  const tableOptions = value(metadata.table, "CREATE_OPTIONS") ?? "";
  if (tableOptions.trim()) unsupported();
  const tableCollation = value(metadata.table, "TABLE_COLLATION");
  const tableCharset =
    value(metadata.table, "CHARACTER_SET_NAME") ??
    tableCollation?.split("_")[0] ??
    null;
  const options = new Map(
    definition.elements
      .filter(
        (n): n is Extract<DdlNode, { kind: "table-option" }> =>
          n.kind === "table-option",
      )
      .map((n) => [n.option, n.value]),
  );
  const databaseCharset =
    value(metadata.table, "DATABASE_CHARACTER_SET") ?? metadata.server.charset;
  const databaseCollation =
    value(metadata.table, "DATABASE_COLLATION") ?? metadata.server.collation;
  const desiredCharset =
    options.get("charset") ??
    (options.get("collation") === tableCollation
      ? tableCharset
      : databaseCharset);
  const desiredCollation =
    options.get("collation") ??
    (desiredCharset === databaseCharset
      ? databaseCollation
      : desiredCharset === tableCharset
        ? value(metadata.table, "CHARACTER_SET_DEFAULT_COLLATION")
        : null);
  compare(
    "table.name",
    tableIdentity(definition.table),
    tableIdentity(metadata.name),
  );
  compare(
    "table.engine",
    lower(options.get("engine") ?? "InnoDB"),
    lower(value(metadata.table, "ENGINE") ?? ""),
  );
  compare("table.charset", desiredCharset, tableCharset);
  compare("table.collation", desiredCollation, tableCollation);
  const desiredColumns = definition.elements.filter(
    (n): n is Column => n.kind === "column",
  );
  const explicitPrimary = definition.elements.find((n) => n.kind === "primary");
  const primaryNames = new Set(
    explicitPrimary && "columns" in explicitPrimary
      ? explicitPrimary.columns.map((p) => lower(p.name))
      : desiredColumns
          .filter((c) => c.attributes.some((a) => a.kind === "primary"))
          .map((c) => lower(c.name)),
  );
  const expected: NormalColumn[] = desiredColumns.map((column) => {
    const nullable =
      !primaryNames.has(lower(column.name)) &&
      !column.attributes.some((a) => a.kind === "nullability" && !a.nullable);
    const d = column.attributes.find((a) => a.kind === "default");
    const g = column.attributes.find((a) => a.kind === "generated");
    const u = column.attributes.find((a) => a.kind === "on-update");
    const charset = column.attributes.find((a) => a.kind === "charset");
    const collation = column.attributes.find((a) => a.kind === "collation");
    const comment = column.attributes.find((a) => a.kind === "comment");
    const actualColumn = metadata.columns.find(
      (row) => lower(value(row, "COLUMN_NAME") ?? "") === lower(column.name),
    );
    const columnCharset =
      charset?.kind === "charset"
        ? charset.value
        : collation?.kind === "collation" &&
            actualColumn &&
            collation.value === value(actualColumn, "COLLATION_NAME")
          ? value(actualColumn, "CHARACTER_SET_NAME")
          : desiredCharset;
    const columnCollation =
      collation?.kind === "collation"
        ? collation.value
        : columnCharset === desiredCharset
          ? desiredCollation
          : actualColumn &&
              value(actualColumn, "CHARACTER_SET_NAME") === columnCharset
            ? value(actualColumn, "CHARACTER_SET_DEFAULT_COLLATION")
            : null;
    const textual = [
      "CHAR",
      "VARCHAR",
      "TINYTEXT",
      "TEXT",
      "MEDIUMTEXT",
      "LONGTEXT",
      "ENUM",
      "SET",
    ].includes(column.type.name);
    return {
      name: lower(column.name),
      type: typeModel(column.type),
      nullable,
      defaultValue: g
        ? { kind: "generated" }
        : defaultModel(
            d?.kind === "default" ? d.value : null,
            nullable,
            column.type,
          ),
      autoIncrement: column.attributes.some((a) => a.kind === "auto-increment"),
      generated:
        g?.kind === "generated"
          ? { storage: g.storage, expression: expressionModel(g.expression) }
          : null,
      onUpdate: u?.kind === "on-update" ? (u.precision ?? "0") : null,
      comment: comment?.kind === "comment" ? comment.value : "",
      charset: textual ? columnCharset : null,
      collation: textual ? columnCollation : null,
    };
  });
  const actual: NormalColumn[] = metadata.columns.map((row) => {
    let columnType = value(row, "COLUMN_TYPE") ?? "";
    if (/\b(zerofill|srid)\b/i.test(columnType)) unsupported();
    columnType = columnType
      .replace(
        /\b(tinyint|smallint|mediumint|int|integer|bigint)\(\d+\)/gi,
        "$1",
      )
      .replace(/^year\(4\)$/i, "YEAR");
    const columnCharset = value(row, "CHARACTER_SET_NAME") ?? tableCharset;
    const node = parse("`column` " + columnType, columnCharset);
    if (node.kind !== "column") return unsupported();
    const extra = value(row, "EXTRA") ?? "";
    const remaining = extra
      .replace(
        /\b(DEFAULT_GENERATED|auto_increment|VIRTUAL GENERATED|STORED GENERATED)\b/gi,
        "",
      )
      .replace(/on update CURRENT_TIMESTAMP(?:\(\d*\))?/gi, "")
      .trim();
    if (remaining || value(row, "SRS_ID")) unsupported();
    const nullable = value(row, "IS_NULLABLE") === "YES";
    const rawDefault = value(row, "COLUMN_DEFAULT");
    if (
      /[\r\n]/.test(value(row, "COLUMN_COMMENT") ?? "") ||
      /[\r\n]/.test(rawDefault ?? "")
    )
      unsupported();
    let defaultValue: DdlDefault | null = null;
    if (rawDefault !== null) {
      if (/DEFAULT_GENERATED/i.test(extra)) {
        const parsed = parse(
          "`column` " +
            columnType +
            " DEFAULT " +
            (/^CURRENT_TIMESTAMP(?:\(|$)/i.test(rawDefault)
              ? rawDefault
              : "(" + dictionaryExpression(rawDefault) + ")"),
          columnCharset,
        );
        if (parsed.kind !== "column") return unsupported();
        const attr = parsed.attributes.find((a) => a.kind === "default");
        if (attr?.kind !== "default") return unsupported();
        defaultValue = attr.value;
      } else defaultValue = { kind: "string", value: rawDefault };
    }
    const generation = value(row, "GENERATION_EXPRESSION");
    let generated: NormalColumn["generated"] = null;
    if (generation) {
      const parsed = parse(
        "`column` " +
          columnType +
          " GENERATED ALWAYS AS (" +
          dictionaryExpression(generation) +
          ") " +
          (/STORED GENERATED/i.test(extra) ? "STORED" : "VIRTUAL"),
        columnCharset,
      );
      if (parsed.kind !== "column") return unsupported();
      const attr = parsed.attributes.find((a) => a.kind === "generated");
      if (attr?.kind !== "generated") return unsupported();
      generated = {
        storage: attr.storage,
        expression: expressionModel(attr.expression),
      };
    }
    const update = /on update CURRENT_TIMESTAMP(?:\((\d*)\))?/i.exec(extra);
    return {
      name: lower(value(row, "COLUMN_NAME") ?? ""),
      type: typeModel(node.type),
      nullable,
      defaultValue: generation
        ? { kind: "generated" }
        : defaultModel(defaultValue, nullable, node.type, true),
      autoIncrement: /auto_increment/i.test(extra),
      generated,
      onUpdate: update ? update[1] || "0" : null,
      comment: value(row, "COLUMN_COMMENT") ?? "",
      charset: value(row, "CHARACTER_SET_NAME"),
      collation: value(row, "COLLATION_NAME"),
    };
  });
  compare("columns", expected, actual);
  const expectedKeys: NormalKey[] = definition.elements
    .filter(
      (n): n is Extract<DdlNode, { kind: "primary" | "unique" | "index" }> =>
        n.kind === "primary" || n.kind === "unique" || n.kind === "index",
    )
    .map((n) => ({
      kind: n.kind,
      name: n.kind === "primary" ? "PRIMARY" : (n.name ?? n.constraintName),
      columns: canonicalParts(n.columns),
    }));
  for (const c of desiredColumns) {
    if (c.attributes.some((a) => a.kind === "primary"))
      expectedKeys.push({
        kind: "primary",
        name: "PRIMARY",
        columns: canonicalParts([
          { name: c.name, prefix: null, direction: null },
        ]),
      });
    if (c.attributes.some((a) => a.kind === "unique"))
      expectedKeys.push({
        kind: "unique",
        name: c.name,
        columns: canonicalParts([
          { name: c.name, prefix: null, direction: null },
        ]),
      });
  }
  const indexGroups = new Map<string, MetadataRow[]>();
  for (const row of metadata.indexes) {
    if (
      (value(row, "INDEX_TYPE") ?? "BTREE") !== "BTREE" ||
      value(row, "EXPRESSION") !== null ||
      (value(row, "IS_VISIBLE") ?? "YES") !== "YES" ||
      value(row, "INDEX_COMMENT")
    )
      unsupported();
    const name = value(row, "INDEX_NAME") ?? "";
    const group = indexGroups.get(name) ?? [];
    group.push(row);
    indexGroups.set(name, group);
  }
  const actualKeys: NormalKey[] = [...indexGroups].map(([name, rows]) => ({
    kind:
      name === "PRIMARY"
        ? "primary"
        : Number(rows[0]?.NON_UNIQUE) === 0
          ? "unique"
          : "index",
    name,
    columns: canonicalParts(
      rows
        .sort((a, b) => Number(a.SEQ_IN_INDEX) - Number(b.SEQ_IN_INDEX))
        .map((row) => ({
          name: value(row, "COLUMN_NAME") ?? "",
          prefix: value(row, "SUB_PART"),
          direction: value(row, "COLLATION") === "D" ? "DESC" : "ASC",
        })),
    ),
  }));
  // InnoDB creates a supporting index for a foreign key when none was declared.
  const implicitFK = definition.elements.filter(
    (n): n is Extract<DdlNode, { kind: "foreign" }> => n.kind === "foreign",
  );
  for (const key of actualKeys) {
    if (
      expectedKeys.some(
        (k) =>
          JSON.stringify(k.columns) === JSON.stringify(key.columns) &&
          k.kind === key.kind,
      )
    )
      continue;
    if (
      key.kind === "index" &&
      implicitFK.some(
        (f) =>
          JSON.stringify(canonicalParts(f.columns)) ===
          JSON.stringify(key.columns),
      )
    )
      expectedKeys.push(key);
  }
  // Omitted index names are assigned by MySQL. Explicit names remain significant.
  for (const key of expectedKeys)
    if (key.name === null) {
      const actualKey = actualKeys.find(
        (k) =>
          k.kind === key.kind &&
          JSON.stringify(k.columns) === JSON.stringify(key.columns),
      );
      if (actualKey) key.name = actualKey.name;
    }
  compare(
    "indexes",
    sorted(
      expectedKeys.map((k) => ({
        ...k,
        name: k.name === null ? null : lower(k.name),
      })),
    ),
    sorted(
      actualKeys.map((k) => ({
        ...k,
        name: k.name === null ? null : lower(k.name),
      })),
    ),
  );
  const action = (a: string | null) =>
    a === null || a === "NO ACTION" ? "RESTRICT" : a;
  const expectedFK = implicitFK.map((n) => ({
    name: n.constraintName ?? n.name,
    columns: n.columns.map((p) => lower(p.name)),
    parent: tableIdentity(n.referencedTable),
    referenced: n.referencedColumns.map((p) => lower(p.name)),
    onDelete: action(n.onDelete),
    onUpdate: action(n.onUpdate),
  }));
  const fkGroups = new Map<string, MetadataRow[]>();
  for (const row of metadata.foreignKeys) {
    if (
      value(row, "REFERENCED_TABLE_SCHEMA") !== null &&
      tableIdentity(value(row, "REFERENCED_TABLE_SCHEMA")!) !==
        tableIdentity(metadata.database)
    )
      unsupported();
    const name = value(row, "CONSTRAINT_NAME") ?? "";
    const group = fkGroups.get(name) ?? [];
    group.push(row);
    fkGroups.set(name, group);
  }
  const actualFK = [...fkGroups].map(([name, rows]) => {
    rows.sort(
      (a, b) => Number(a.ORDINAL_POSITION) - Number(b.ORDINAL_POSITION),
    );
    return {
      name,
      columns: rows.map((r) => lower(value(r, "COLUMN_NAME") ?? "")),
      parent: tableIdentity(value(rows[0]!, "REFERENCED_TABLE_NAME") ?? ""),
      referenced: rows.map((r) =>
        lower(value(r, "REFERENCED_COLUMN_NAME") ?? ""),
      ),
      onDelete: action(value(rows[0]!, "DELETE_RULE")),
      onUpdate: action(value(rows[0]!, "UPDATE_RULE")),
    };
  });
  for (const fk of expectedFK)
    if (fk.name === null) {
      const match = actualFK.find(
        (a) => JSON.stringify({ ...a, name: null }) === JSON.stringify(fk),
      );
      if (match) fk.name = match.name;
    }
  compare(
    "foreign-keys",
    sorted(
      expectedFK.map((k) => ({
        ...k,
        name: k.name === null ? null : lower(k.name),
      })),
    ),
    sorted(actualFK.map((k) => ({ ...k, name: lower(k.name) }))),
  );
  const expectedChecks = definition.elements.flatMap((n) =>
    n.kind === "check"
      ? [
          {
            name: n.name,
            enforced: n.enforced,
            expression: expressionModel(n.expression),
          },
        ]
      : n.kind === "column"
        ? n.attributes.flatMap((a) =>
            a.kind === "check"
              ? [
                  {
                    name: a.name,
                    enforced: a.enforced,
                    expression: expressionModel(a.expression),
                  },
                ]
              : [],
          )
        : [],
  );
  const actualChecks = metadata.checks.map((row) => {
    const parsed = parse(
      "CHECK (" + dictionaryExpression(value(row, "CHECK_CLAUSE") ?? "") + ")",
    );
    if (parsed.kind !== "check") return unsupported();
    return {
      name: value(row, "CONSTRAINT_NAME"),
      enforced: (value(row, "ENFORCED") ?? "YES") === "YES",
      expression: expressionModel(parsed.expression),
    };
  });
  for (const check of expectedChecks)
    if (check.name === null) {
      const match = actualChecks.find(
        (a) =>
          a.enforced === check.enforced &&
          JSON.stringify(a.expression) === JSON.stringify(check.expression),
      );
      if (match) check.name = match.name;
    }
  compare(
    "checks",
    sorted(
      expectedChecks.map((k) => ({
        ...k,
        name: k.name === null ? null : lower(k.name),
      })),
    ),
    sorted(
      actualChecks.map((k) => ({
        ...k,
        name: k.name === null ? null : lower(k.name),
      })),
    ),
  );
  return differences.length
    ? {
        equivalent: false,
        differences,
        diagnostic: new CbrfError(
          "TABLE_STRUCTURE_MISMATCH",
          definition.span,
          "semantic",
        ).diagnostic,
      }
    : { equivalent: true, differences: [] };
}
