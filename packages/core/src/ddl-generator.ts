import {
  parseDdl,
  type DdlNode,
  type DdlExpression,
  type DdlDefault,
  type KeyPart,
} from "./ddl.js";
import { CbrfError } from "./model.js";
import type { Definition } from "./parser.js";
import { quoteIdentifier } from "./mysql.js";
const literal = (value: string) => "'" + value.replaceAll("'", "''") + "'";
const number = (value: string): string => {
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value))
    throw new Error("Invalid typed numeric literal.");
  return value;
};
function expression(node: DdlExpression): string {
  const stack: string[] = [];
  for (const item of node.postfix) {
    if (item.kind === "identifier") stack.push(quoteIdentifier(item.value));
    else if (item.kind === "number") stack.push(number(item.value));
    else if (item.kind === "string") stack.push(literal(item.value));
    else if (item.kind === "null") stack.push("NULL");
    else {
      const op = item.value;
      if (["u+", "u-", "NOT", "IS NULL", "IS NOT NULL"].includes(op)) {
        const a = stack.pop();
        if (a === undefined) throw new Error("Invalid typed expression.");
        stack.push(
          op.startsWith("IS")
            ? `(${a} ${op})`
            : `(${op === "u+" ? "+" : op === "u-" ? "-" : "NOT "}${a})`,
        );
      } else if (
        [
          "OR",
          "AND",
          "=",
          "<>",
          "!=",
          "<",
          "<=",
          ">",
          ">=",
          "+",
          "-",
          "*",
          "/",
          "%",
          "DIV",
          "MOD",
        ].includes(op)
      ) {
        const b = stack.pop(),
          a = stack.pop();
        if (a === undefined || b === undefined)
          throw new Error("Invalid typed expression.");
        stack.push(`(${a} ${op} ${b})`);
      } else throw new Error("Invalid typed operator.");
    }
  }
  if (stack.length !== 1) throw new Error("Invalid typed expression.");
  return stack[0]!;
}
function defaultValue(value: DdlDefault): string {
  switch (value.kind) {
    case "null":
      return "NULL";
    case "number":
      return number(value.value);
    case "string":
      if (value.encoding)
        throw new Error("Internal default encoding is not source DDL.");
      return literal(value.value);
    case "current-timestamp":
      return (
        "CURRENT_TIMESTAMP" +
        (value.precision === null ? "" : `(${number(value.precision)})`)
      );
    case "expression":
      return expression(value.expression);
  }
}
function key(parts: KeyPart[]): string {
  return (
    "(" +
    parts
      .map(
        (p) =>
          quoteIdentifier(p.name) +
          (p.prefix === null ? "" : `(${number(p.prefix)})`) +
          (p.direction ? " " + p.direction : ""),
      )
      .join(", ") +
    ")"
  );
}
function element(node: DdlNode): string {
  const named = (name: string | null) =>
    name === null ? "" : "CONSTRAINT " + quoteIdentifier(name) + " ";
  switch (node.kind) {
    case "column": {
      const t = node.type;
      let sql = quoteIdentifier(node.name) + " " + t.name;
      if (t.parameters.length)
        sql +=
          "(" +
          t.parameters
            .map((p) =>
              ["ENUM", "SET"].includes(t.name) ? literal(p) : number(p),
            )
            .join(",") +
          ")";
      if (t.unsigned) sql += " UNSIGNED";
      for (const a of node.attributes) {
        switch (a.kind) {
          case "nullability":
            sql += a.nullable ? " NULL" : " NOT NULL";
            break;
          case "auto-increment":
            sql += " AUTO_INCREMENT";
            break;
          case "primary":
            sql += " PRIMARY KEY";
            break;
          case "unique":
            sql += " UNIQUE";
            break;
          case "comment":
            sql += " COMMENT " + literal(a.value);
            break;
          case "charset":
            sql += " CHARACTER SET " + quoteIdentifier(a.value);
            break;
          case "collation":
            sql += " COLLATE " + quoteIdentifier(a.value);
            break;
          case "default":
            sql += " DEFAULT " + defaultValue(a.value);
            break;
          case "on-update":
            sql +=
              " ON UPDATE CURRENT_TIMESTAMP" +
              (a.precision === null ? "" : `(${number(a.precision)})`);
            break;
          case "generated":
            sql +=
              " GENERATED ALWAYS AS " +
              expression(a.expression) +
              " " +
              a.storage;
            break;
          case "check":
            sql +=
              " " +
              named(a.name) +
              "CHECK " +
              expression(a.expression) +
              (a.enforced ? " ENFORCED" : " NOT ENFORCED");
            break;
        }
      }
      return sql;
    }
    case "primary":
      return named(node.constraintName) + "PRIMARY KEY " + key(node.columns);
    case "unique":
      return (
        named(node.constraintName) +
        "UNIQUE KEY " +
        (node.name ? quoteIdentifier(node.name) + " " : "") +
        key(node.columns)
      );
    case "index":
      return (
        "INDEX " +
        (node.name ? quoteIdentifier(node.name) + " " : "") +
        key(node.columns)
      );
    case "foreign":
      return (
        named(node.constraintName) +
        "FOREIGN KEY " +
        (node.name ? quoteIdentifier(node.name) + " " : "") +
        key(node.columns) +
        " REFERENCES " +
        quoteIdentifier(node.referencedTable) +
        " " +
        key(node.referencedColumns) +
        (node.onDelete ? " ON DELETE " + node.onDelete : "") +
        (node.onUpdate ? " ON UPDATE " + node.onUpdate : "")
      );
    case "check":
      return (
        named(node.name) +
        "CHECK " +
        expression(node.expression) +
        (node.enforced ? " ENFORCED" : " NOT ENFORCED")
      );
    case "table-option":
      return (
        (node.option === "engine"
          ? "ENGINE"
          : node.option === "charset"
            ? "CHARACTER SET"
            : "COLLATE") +
        " " +
        quoteIdentifier(node.value)
      );
  }
}
/** Canonical single-line CBRF DDL text, not an executable statement. */
export function renderDefinitionLine(node: DdlNode): string {
  const sql = element(node);
  parseDdl(sql, node.span.start);
  return sql;
}

/** Only typed profile constructs. Session must retain strict mode and use NO_BACKSLASH_ESCAPES. */
export function generateCreateTable(
  database: string,
  definition: Definition,
): string {
  try {
    const columns: string[] = [],
      options: string[] = [];
    for (const node of definition.elements) {
      const sql = renderDefinitionLine(node);
      (node.kind === "table-option" ? options : columns).push(sql);
    }
    if (
      !columns.length ||
      !definition.elements.some((n) => n.kind === "column")
    )
      throw new Error("Empty model.");
    const engine = definition.elements.find(
      (n) => n.kind === "table-option" && n.option === "engine",
    );
    if (
      engine &&
      engine.kind === "table-option" &&
      engine.value.toLowerCase() !== "innodb"
    )
      throw new Error("Nontransactional engine.");
    if (!engine) options.push("ENGINE InnoDB");
    return (
      "CREATE TABLE " +
      quoteIdentifier(database) +
      "." +
      quoteIdentifier(definition.table) +
      " (" +
      columns.join(", ") +
      ") " +
      options.join(" ")
    );
  } catch {
    throw new CbrfError(
      "UNSUPPORTED_STRUCTURE_ELEMENT",
      definition.span,
      "semantic",
    );
  }
}
