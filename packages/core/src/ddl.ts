import { CbrfError, pointSpan } from "./model.js";
import type { Position, Span } from "./model.js";

interface Token {
  kind: "word" | "identifier" | "number" | "string" | "symbol";
  value: string;
  span: Span;
}
export interface ExpressionInstruction {
  kind: "identifier" | "number" | "string" | "null" | "operator";
  value: string;
  span: Span;
}
export interface DdlExpression {
  postfix: ExpressionInstruction[];
  span: Span;
}
export interface DdlType {
  name: string;
  parameters: string[];
  unsigned: boolean;
}
export type DdlAttribute =
  | { kind: "nullability"; nullable: boolean }
  | { kind: "auto-increment" | "primary" | "unique" }
  | { kind: "comment" | "charset" | "collation"; value: string }
  | { kind: "default"; value: DdlDefault }
  | { kind: "on-update"; precision: string | null }
  | {
      kind: "generated";
      expression: DdlExpression;
      storage: "VIRTUAL" | "STORED";
    }
  | {
      kind: "check";
      expression: DdlExpression;
      name: string | null;
      enforced: boolean;
    };
export type DdlDefault =
  | { kind: "null" }
  | { kind: "number" | "string"; value: string; encoding?: "base64" }
  | { kind: "current-timestamp"; precision: string | null }
  | { kind: "expression"; expression: DdlExpression };
export interface KeyPart {
  name: string;
  prefix: string | null;
  direction: "ASC" | "DESC" | null;
}
export type DdlNode =
  | {
      kind: "column";
      name: string;
      type: DdlType;
      attributes: DdlAttribute[];
      span: Span;
    }
  | {
      kind: "primary" | "unique" | "index";
      name: string | null;
      constraintName: string | null;
      columns: KeyPart[];
      span: Span;
    }
  | {
      kind: "foreign";
      name: string | null;
      constraintName: string | null;
      columns: KeyPart[];
      referencedTable: string;
      referencedColumns: KeyPart[];
      onDelete: string | null;
      onUpdate: string | null;
      span: Span;
    }
  | {
      kind: "check";
      name: string | null;
      expression: DdlExpression;
      enforced: boolean;
      span: Span;
    }
  | {
      kind: "table-option";
      option: "engine" | "charset" | "collation";
      value: string;
      span: Span;
    };

const keywords = new Set(
  "NULL NOT AUTO_INCREMENT PRIMARY KEY UNIQUE DEFAULT COMMENT CHARACTER SET COLLATE GENERATED ALWAYS AS VIRTUAL STORED ON UPDATE CURRENT_TIMESTAMP CONSTRAINT INDEX FOREIGN REFERENCES DELETE RESTRICT CASCADE NO ACTION CHECK ENFORCED ENGINE AND OR IS DIV MOD SELECT DROP ALTER CREATE INSERT TRUNCATE TINYINT SMALLINT MEDIUMINT INT INTEGER BIGINT UNSIGNED DECIMAL NUMERIC FLOAT DOUBLE PRECISION CHAR VARCHAR TINYTEXT TEXT MEDIUMTEXT LONGTEXT BINARY VARBINARY TINYBLOB BLOB MEDIUMBLOB LONGBLOB DATE YEAR TIME DATETIME TIMESTAMP ENUM BIT JSON ASC DESC".split(
    " ",
  ),
);
function tokenize(text: string, origin: Position): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let position = { ...origin };
  function advance(): string {
    const character = String.fromCodePoint(text.codePointAt(index)!);
    index += character.length;
    position = {
      line: position.line,
      column: position.column + 1,
      byteOffset: position.byteOffset + Buffer.byteLength(character),
    };
    return character;
  }
  while (index < text.length) {
    if (text[index] === " " || text[index] === "\t") {
      advance();
      continue;
    }
    const start = { ...position };
    const first = text[index]!;
    let value = "";
    let kind: Token["kind"];
    if (first === "`" || first === "'") {
      kind = first === "`" ? "identifier" : "string";
      advance();
      let closed = false;
      while (index < text.length) {
        const character = advance();
        if (character === first) {
          if (text[index] === first) {
            advance();
            value += first;
          } else {
            closed = true;
            break;
          }
        } else {
          const cp = character.codePointAt(0)!;
          if (
            character === "\r" ||
            character === "\n" ||
            (cp >= 0xd800 && cp <= 0xdfff)
          )
            throw new CbrfError("SYNTAX_ERROR", pointSpan(start));
          if (kind === "identifier" && (cp === 0 || cp > 0xffff))
            throw new CbrfError("INVALID_IDENTIFIER", pointSpan(start));
          value += character;
        }
      }
      if (!closed || (kind === "identifier" && value.length === 0))
        throw new CbrfError("SYNTAX_ERROR", pointSpan(start));
    } else if (/[A-Za-z_]/.test(first)) {
      kind = "word";
      while (index < text.length && /[A-Za-z0-9_$]/.test(text[index]!))
        value += advance();
    } else if (
      /[0-9]/.test(first) ||
      (first === "." && /[0-9]/.test(text[index + 1] ?? ""))
    ) {
      kind = "number";
      const match =
        /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/.exec(
          text.slice(index),
        )!;
      for (let count = 0; count < match[0].length; count++) value += advance();
    } else {
      kind = "symbol";
      value = advance();
      if (["<=", ">=", "<>", "!="].includes(value + (text[index] ?? "")))
        value += advance();
      if (
        ![
          "(",
          ")",
          ",",
          "+",
          "-",
          "*",
          "/",
          "%",
          "=",
          "<",
          ">",
          "<=",
          ">=",
          "<>",
          "!=",
        ].includes(value)
      )
        throw new CbrfError("SYNTAX_ERROR", pointSpan(start));
    }
    const prior = tokens.at(-1);
    if (
      prior &&
      prior.span.end.byteOffset === start.byteOffset &&
      ["word", "identifier", "number", "string"].includes(prior.kind) &&
      ["word", "identifier", "number", "string"].includes(kind)
    )
      throw new CbrfError("SYNTAX_ERROR", pointSpan(start));
    tokens.push({ kind, value, span: { start, end: { ...position } } });
  }
  return tokens;
}

class DdlParser {
  private cursor = 0;
  constructor(
    private readonly tokens: Token[],
    private readonly span: Span,
  ) {}
  private peek(): Token | undefined {
    return this.tokens[this.cursor];
  }
  private is(value: string): boolean {
    const token = this.peek();
    return (
      !!token &&
      token.kind !== "identifier" &&
      token.kind !== "string" &&
      token.value.toUpperCase() === value
    );
  }
  private take(): Token {
    const token = this.peek();
    if (!token) this.fail();
    this.cursor++;
    return token;
  }
  private accept(value: string): boolean {
    if (!this.is(value)) return false;
    this.cursor++;
    return true;
  }
  private require(value: string): void {
    if (!this.accept(value)) this.fail();
  }
  private fail(code = "SYNTAX_ERROR"): never {
    throw new CbrfError(
      code,
      pointSpan(this.peek()?.span.start ?? this.span.end),
      code === "UNSUPPORTED_STRUCTURE_ELEMENT" ? "semantic" : "syntax",
    );
  }
  private name(): string {
    const token = this.take();
    if (
      token.kind !== "identifier" &&
      (token.kind !== "word" || keywords.has(token.value.toUpperCase()))
    )
      throw new CbrfError("SYNTAX_ERROR", token.span);
    return token.value;
  }
  private integer(): string {
    const token = this.take();
    if (token.kind !== "number" || !/^[0-9]+$/.test(token.value))
      throw new CbrfError("SYNTAX_ERROR", token.span);
    return token.value;
  }
  private string(): string {
    const token = this.take();
    if (token.kind !== "string")
      throw new CbrfError("SYNTAX_ERROR", token.span);
    return token.value;
  }
  private timestamp(): string | null {
    this.require("CURRENT_TIMESTAMP");
    if (!this.accept("(")) return null;
    const precision = this.accept(")") ? null : this.integer();
    if (precision !== null) this.require(")");
    return precision;
  }
  private columns(index: boolean): KeyPart[] {
    this.require("(");
    const columns: KeyPart[] = [];
    do {
      const name = this.name();
      let prefix: string | null = null;
      let direction: KeyPart["direction"] = null;
      if (index && this.accept("(")) {
        prefix = this.integer();
        this.require(")");
      }
      if (index && this.accept("ASC")) direction = "ASC";
      else if (index && this.accept("DESC")) direction = "DESC";
      columns.push({ name, prefix, direction });
    } while (this.accept(","));
    this.require(")");
    return columns;
  }
  private action(): string {
    if (this.accept("SET")) {
      this.require("NULL");
      return "SET NULL";
    }
    if (this.accept("NO")) {
      this.require("ACTION");
      return "NO ACTION";
    }
    if (this.is("CASCADE") || this.is("RESTRICT"))
      return this.take().value.toUpperCase();
    return this.fail();
  }
  private expression(): DdlExpression {
    this.require("(");
    const begin = this.tokens[this.cursor - 1]!.span.start;
    const output: ExpressionInstruction[] = [];
    const operators: Token[] = [];
    let depth = 1;
    let operand = true;
    let allowNot = true;
    const comparisonAtDepth = new Map<number, boolean>();
    const precedence: Record<string, number> = {
      OR: 1,
      AND: 2,
      NOT: 3,
      "=": 4,
      "<>": 4,
      "!=": 4,
      "<": 4,
      "<=": 4,
      ">": 4,
      ">=": 4,
      IS: 4,
      "IS NOT": 4,
      "+": 5,
      "-": 5,
      "*": 6,
      "/": 6,
      "%": 6,
      DIV: 6,
      MOD: 6,
      "u+": 7,
      "u-": 7,
    };
    const emit = (token: Token): void => {
      output.push({ kind: "operator", value: token.value, span: token.span });
    };
    while (this.peek()) {
      const token = this.take();
      const upper = token.value.toUpperCase();
      if (token.kind === "symbol" && upper === "(") {
        if (!operand) this.fail("UNSUPPORTED_STRUCTURE_ELEMENT");
        operators.push(token);
        depth++;
        comparisonAtDepth.set(depth, false);
        allowNot = true;
        continue;
      }
      if (token.kind === "symbol" && upper === ")") {
        if (operand) throw new CbrfError("SYNTAX_ERROR", token.span);
        depth--;
        while (operators.length && operators.at(-1)!.value !== "(")
          emit(operators.pop()!);
        if (depth === 0)
          return {
            postfix: output,
            span: { start: begin, end: token.span.end },
          };
        if (operators.pop()?.value !== "(")
          throw new CbrfError("SYNTAX_ERROR", token.span);
        operand = false;
        continue;
      }
      if (
        operand &&
        (upper === "+" || upper === "-" || upper === "NOT") &&
        token.kind !== "identifier" &&
        token.kind !== "string"
      ) {
        if (upper === "NOT" && !allowNot)
          throw new CbrfError("SYNTAX_ERROR", token.span);
        if (upper !== "NOT") allowNot = false;
        operators.push({
          ...token,
          value: upper === "NOT" ? "NOT" : "u" + upper,
        });
        continue;
      }
      if (
        !operand &&
        precedence[upper] !== undefined &&
        token.kind !== "identifier" &&
        token.kind !== "string"
      ) {
        if (upper === "NOT") throw new CbrfError("SYNTAX_ERROR", token.span);
        let operator = upper;
        const comparison = precedence[upper] === 4;
        if (comparison && comparisonAtDepth.get(depth))
          throw new CbrfError("SYNTAX_ERROR", token.span);
        if (comparison) comparisonAtDepth.set(depth, true);
        if (upper === "AND" || upper === "OR")
          comparisonAtDepth.set(depth, false);
        if (upper === "IS") {
          if (this.accept("NOT")) operator = "IS NOT";
          this.require("NULL");
          while (
            operators.length &&
            operators.at(-1)!.value !== "(" &&
            precedence[operators.at(-1)!.value]! >= 4
          )
            emit(operators.pop()!);
          emit({ ...token, value: operator + " NULL" });
          continue;
        }
        while (
          operators.length &&
          operators.at(-1)!.value !== "(" &&
          precedence[operators.at(-1)!.value]! >= precedence[operator]!
        )
          emit(operators.pop()!);
        operators.push({ ...token, value: operator });
        operand = true;
        allowNot = operator === "AND" || operator === "OR";
        continue;
      }
      if (!operand)
        throw new CbrfError(
          "UNSUPPORTED_STRUCTURE_ELEMENT",
          token.span,
          "semantic",
        );
      if (token.kind === "number" || token.kind === "string")
        output.push({ kind: token.kind, value: token.value, span: token.span });
      else if (token.kind === "word" && upper === "NULL")
        output.push({ kind: "null", value: "NULL", span: token.span });
      else if (
        token.kind === "identifier" ||
        (token.kind === "word" && !keywords.has(upper))
      )
        output.push({
          kind: "identifier",
          value: token.value,
          span: token.span,
        });
      else
        throw new CbrfError(
          "UNSUPPORTED_STRUCTURE_ELEMENT",
          token.span,
          "semantic",
        );
      operand = false;
    }
    return this.fail();
  }
  private defaultValue(): DdlDefault {
    if (this.accept("NULL")) return { kind: "null" };
    if (this.peek()?.kind === "string")
      return { kind: "string", value: this.string() };
    if (this.is("CURRENT_TIMESTAMP"))
      return { kind: "current-timestamp", precision: this.timestamp() };
    if (this.is("("))
      return { kind: "expression", expression: this.expression() };
    let sign = "";
    if (this.is("+") || this.is("-")) sign = this.take().value;
    const token = this.take();
    if (token.kind !== "number")
      throw new CbrfError("SYNTAX_ERROR", token.span);
    return { kind: "number", value: sign + token.value };
  }
  private check(name: string | null): Extract<DdlAttribute, { kind: "check" }> {
    this.require("CHECK");
    const expression = this.expression();
    let enforced = true;
    if (this.accept("NOT")) {
      this.require("ENFORCED");
      enforced = false;
    } else this.accept("ENFORCED");
    return { kind: "check", expression, name, enforced };
  }
  private type(): DdlType {
    const token = this.take();
    const name = token.value.toUpperCase();
    const integer = [
      "TINYINT",
      "SMALLINT",
      "MEDIUMINT",
      "INT",
      "INTEGER",
      "BIGINT",
    ];
    const decimal = ["DECIMAL", "NUMERIC"];
    const optionalParameter = [
      "CHAR",
      "BINARY",
      "BIT",
      "TIME",
      "DATETIME",
      "TIMESTAMP",
    ];
    const noParameter = [
      "FLOAT",
      "DOUBLE",
      "DATE",
      "YEAR",
      "JSON",
      "TINYTEXT",
      "TEXT",
      "MEDIUMTEXT",
      "LONGTEXT",
      "TINYBLOB",
      "BLOB",
      "MEDIUMBLOB",
      "LONGBLOB",
    ];
    if (
      token.kind !== "word" ||
      ![
        ...integer,
        ...decimal,
        ...optionalParameter,
        ...noParameter,
        "VARCHAR",
        "VARBINARY",
        "ENUM",
        "SET",
      ].includes(name)
    )
      throw new CbrfError(
        "UNSUPPORTED_STRUCTURE_ELEMENT",
        token.span,
        "semantic",
      );
    if (name === "DOUBLE") this.accept("PRECISION");
    const parameters: string[] = [];
    if (this.accept("(")) {
      if (name === "ENUM" || name === "SET") {
        do {
          parameters.push(this.string());
        } while (this.accept(","));
      } else if (decimal.includes(name)) {
        parameters.push(this.integer());
        if (this.accept(",")) parameters.push(this.integer());
      } else if (
        optionalParameter.includes(name) ||
        name === "VARCHAR" ||
        name === "VARBINARY"
      )
        parameters.push(this.integer());
      else this.fail();
      this.require(")");
    } else if (["VARCHAR", "VARBINARY", "ENUM", "SET"].includes(name))
      this.fail();
    const unsigned =
      (integer.includes(name) || decimal.includes(name)) &&
      this.accept("UNSIGNED");
    return { name, parameters, unsigned };
  }
  parse(): DdlNode {
    let constraintName: string | null = null;
    if (this.accept("CONSTRAINT")) constraintName = this.name();
    let result: DdlNode;
    if (this.accept("PRIMARY")) {
      this.require("KEY");
      result = {
        kind: "primary",
        name: null,
        constraintName,
        columns: this.columns(false),
        span: this.span,
      };
    } else if (this.accept("UNIQUE")) {
      if (!this.accept("KEY")) this.accept("INDEX");
      const name = this.is("(") ? null : this.name();
      result = {
        kind: "unique",
        name,
        constraintName,
        columns: this.columns(false),
        span: this.span,
      };
    } else if (this.is("INDEX") || this.is("KEY")) {
      if (constraintName) this.fail();
      this.take();
      const name = this.is("(") ? null : this.name();
      result = {
        kind: "index",
        name,
        constraintName: null,
        columns: this.columns(true),
        span: this.span,
      };
    } else if (this.accept("FOREIGN")) {
      this.require("KEY");
      const name = this.is("(") ? null : this.name();
      const columns = this.columns(false);
      this.require("REFERENCES");
      const referencedTable = this.name();
      const referencedColumns = this.columns(false);
      let onDelete: string | null = null;
      let onUpdate: string | null = null;
      while (this.accept("ON")) {
        if (this.accept("DELETE")) {
          if (onDelete !== null) this.fail();
          onDelete = this.action();
        } else {
          this.require("UPDATE");
          if (onUpdate !== null) this.fail();
          onUpdate = this.action();
        }
      }
      result = {
        kind: "foreign",
        name,
        constraintName,
        columns,
        referencedTable,
        referencedColumns,
        onDelete,
        onUpdate,
        span: this.span,
      };
    } else if (this.is("CHECK")) {
      const check = this.check(constraintName);
      result = {
        kind: "check",
        name: check.name,
        expression: check.expression,
        enforced: check.enforced,
        span: this.span,
      };
    } else if (
      this.is("ENGINE") ||
      this.is("CHARACTER") ||
      this.is("COLLATE")
    ) {
      if (constraintName) this.fail();
      let option: "engine" | "charset" | "collation";
      if (this.accept("ENGINE")) option = "engine";
      else if (this.accept("CHARACTER")) {
        this.require("SET");
        option = "charset";
      } else {
        this.require("COLLATE");
        option = "collation";
      }
      result = {
        kind: "table-option",
        option,
        value: this.name(),
        span: this.span,
      };
    } else {
      if (constraintName) this.fail();
      if (
        this.peek()?.kind === "word" &&
        [
          "DROP",
          "ALTER",
          "CREATE",
          "DELETE",
          "TRUNCATE",
          "INSERT",
          "SELECT",
        ].includes(this.peek()!.value.toUpperCase())
      )
        this.fail("UNSUPPORTED_STRUCTURE_ELEMENT");
      const name = this.name();
      const type = this.type();
      const attributes: DdlAttribute[] = [];
      while (this.peek()) {
        if (this.accept("NULL"))
          attributes.push({ kind: "nullability", nullable: true });
        else if (this.accept("NOT")) {
          this.require("NULL");
          attributes.push({ kind: "nullability", nullable: false });
        } else if (this.accept("AUTO_INCREMENT"))
          attributes.push({ kind: "auto-increment" });
        else if (this.accept("PRIMARY")) {
          this.require("KEY");
          attributes.push({ kind: "primary" });
        } else if (this.accept("UNIQUE")) {
          this.accept("KEY");
          attributes.push({ kind: "unique" });
        } else if (this.accept("DEFAULT"))
          attributes.push({ kind: "default", value: this.defaultValue() });
        else if (this.accept("COMMENT"))
          attributes.push({ kind: "comment", value: this.string() });
        else if (this.accept("CHARACTER")) {
          this.require("SET");
          attributes.push({ kind: "charset", value: this.name() });
        } else if (this.accept("COLLATE"))
          attributes.push({ kind: "collation", value: this.name() });
        else if (this.accept("GENERATED")) {
          this.require("ALWAYS");
          this.require("AS");
          const expression = this.expression();
          const storage = this.take();
          if (
            storage.kind !== "word" ||
            (storage.value.toUpperCase() !== "STORED" &&
              storage.value.toUpperCase() !== "VIRTUAL")
          )
            throw new CbrfError("SYNTAX_ERROR", storage.span);
          attributes.push({
            kind: "generated",
            expression,
            storage: storage.value.toUpperCase() as "STORED" | "VIRTUAL",
          });
        } else if (this.accept("ON")) {
          this.require("UPDATE");
          attributes.push({ kind: "on-update", precision: this.timestamp() });
        } else if (this.is("CHECK") || this.is("CONSTRAINT")) {
          let checkName: string | null = null;
          if (this.accept("CONSTRAINT")) checkName = this.name();
          attributes.push(this.check(checkName));
        } else this.fail("UNSUPPORTED_STRUCTURE_ELEMENT");
      }
      result = { kind: "column", name, type, attributes, span: this.span };
    }
    if (this.peek()) this.fail();
    return result;
  }
}

export function parseDdl(text: string, position: Position): DdlNode {
  const tokens = tokenize(text, position);
  const span = {
    start: { ...position },
    end: tokens.at(-1)?.span.end ?? { ...position },
  };
  return new DdlParser(tokens, span).parse();
}
