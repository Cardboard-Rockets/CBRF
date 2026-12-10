import { Buffer } from "node:buffer";
import {
  BaseErrorListener,
  CharStream,
  CommonTokenStream,
  Token,
} from "antlr4ng";
import { MySQLLexer } from "./generated-mysql/MySQLLexer.js";
import {
  CommonTableExpressionContext,
  FunctionCallContext,
  MySQLParser,
  PreparedStatementContext,
  ProcedureRefContext,
  TableRefContext,
  TriggerFollowsPrecedesClauseContext,
} from "./generated-mysql/MySQLParser.js";
import type { ParseTree } from "antlr4ng";
import SqlModes from "./generated-mysql/SqlModes.js";
import { CbrfError, pointSpan, type Diagnostic, type Span } from "./model.js";
import { objectSql, type SqlObjectDefinition } from "./sql-object.js";

export interface SqlObjectContext {
  /** For example, 80413 for Oracle MySQL 8.4.13. */
  serverVersion?: number;
  /** Exact target connection mode when the file has no stored SQL_MODE. */
  sqlMode?: string;
}

export type SqlObjectCheck =
  | { status: "checked" }
  | { status: "unresolved"; reason: "server-version" | "sql-mode" }
  | { status: "invalid"; diagnostic: Diagnostic };

type Attempt = { code: string; line: number; column: number };
const maxSqlBytes = 512 * 1024;
const maxTokens = 60_000;

function prefixFor(object: SqlObjectDefinition): string {
  const name = "\x60" + object.name.replaceAll("\x60", "\x60\x60") + "\x60";
  return "CREATE " + object.kind.toUpperCase() + " " + name + " ";
}

function diagnostic(
  object: SqlObjectDefinition,
  code: string,
  line: number,
  column: number,
  prefix: string,
): Diagnostic {
  const fragment = object.fragments[line - 1];
  let span: Span = object.nameSpan;
  if (fragment) {
    const offset = Math.max(0, column - (line === 1 ? [...prefix].length : 0));
    const codePoints = [...fragment.text].slice(0, offset);
    span = pointSpan({
      line: fragment.span.start.line,
      column: fragment.span.start.column + codePoints.length,
      byteOffset:
        fragment.span.start.byteOffset + Buffer.byteLength(codePoints.join("")),
    });
  } else if (line > object.fragments.length && object.fragments.length) {
    span = pointSpan(object.fragments.at(-1)!.span.end);
  }
  const error = new CbrfError(code, span);
  error.diagnostic.sqlObject = {
    formatVersion: "2.0",
    kind: object.kind,
    name: object.name,
  };
  return error.diagnostic;
}

function parseSingleCreate(
  sql: string,
  version: number,
  mode: string,
):
  | Attempt
  | {
      tree: NonNullable<
        ReturnType<
          ReturnType<MySQLParser["simpleStatement"]>["createStatement"]
        >
      >;
      tokens: Token[];
    } {
  const lexer = new MySQLLexer(CharStream.fromString(sql));
  lexer.serverVersion = version;
  lexer.sqlModes = SqlModes.sqlModeFromString(mode);
  lexer.supportMle = false;
  const tokens = new CommonTokenStream(lexer);
  const parser = new MySQLParser(tokens);
  parser.serverVersion = version;
  parser.sqlModes = SqlModes.sqlModeFromString(mode);
  parser.supportMle = false;
  const errors: Attempt[] = [];
  class Listener extends BaseErrorListener {
    override syntaxError(
      _recognizer: unknown,
      _offending: unknown,
      line: number,
      column: number,
    ): void {
      if (!errors.length)
        errors.push({ code: "INVALID_SQL_OBJECT", line, column });
    }
  }
  lexer.removeErrorListeners();
  lexer.addErrorListener(new Listener());
  parser.removeErrorListeners();
  parser.addErrorListener(new Listener());
  try {
    tokens.fill();
    if (tokens.size > maxTokens)
      return { code: "SQL_OBJECT_COMPLEXITY_LIMIT", line: 1, column: 0 };
    if (errors.length) return errors[0]!;
    const badComment = tokens
      .getTokens()
      .find((token) => token.type === MySQLLexer.INVALID_BLOCK_COMMENT);
    if (badComment || lexer.isInVersionComment()) {
      const bad = badComment ?? tokens.getTokens().at(-1);
      return {
        code: "INVALID_SQL_OBJECT",
        line: bad?.line ?? 1,
        column: bad?.column ?? 0,
      };
    }
    const tree = parser.simpleStatement().createStatement();
    if (errors.length) return errors[0]!;
    if (!tree) return { code: "INVALID_SQL_OBJECT", line: 1, column: 0 };
    if (tokens.LA(1) === MySQLLexer.SEMICOLON_SYMBOL) tokens.consume();
    const trailing = tokens.LT(1);
    if (trailing && trailing.type !== Token.EOF)
      return {
        code: "SQL_OBJECT_EXTRA_STATEMENT",
        line: trailing.line,
        column: trailing.column,
      };
    return { tree, tokens: tokens.getTokens() };
  } catch (error) {
    if (error instanceof RangeError)
      return { code: "SQL_OBJECT_COMPLEXITY_LIMIT", line: 1, column: 0 };
    throw error;
  }
}

function parseWithContext(
  object: SqlObjectDefinition,
  prefix: string,
  body: string,
  version: number,
  mode: string,
): Attempt | undefined {
  const result = parseSingleCreate(prefix + body, version, mode);
  if ("code" in result) return result;
  const { tree } = result;
  const matched =
    object.kind === "view"
      ? tree.createView()
      : object.kind === "trigger"
        ? tree.createTrigger()
        : object.kind === "procedure"
          ? tree.createProcedure()
          : tree.createFunction();
  return matched
    ? undefined
    : { code: "INVALID_SQL_OBJECT", line: 1, column: 0 };
}

/** Check one MySQL CREATE without invoking the server or executing its body. */
export function checkSqlObject(
  object: SqlObjectDefinition,
  context: SqlObjectContext = {},
): SqlObjectCheck {
  const body = objectSql(object);
  const prefix = prefixFor(object);
  if (Buffer.byteLength(body) > maxSqlBytes)
    return {
      status: "invalid",
      diagnostic: diagnostic(
        object,
        "SQL_OBJECT_COMPLEXITY_LIMIT",
        1,
        0,
        prefix,
      ),
    };
  const declaredMode = object.metadata.find(({ key }) => key === "SQL_MODE");
  const mode =
    typeof declaredMode?.value === "string"
      ? declaredMode.value
      : context.sqlMode;
  if (context.serverVersion !== undefined && mode !== undefined) {
    const result = parseWithContext(
      object,
      prefix,
      body,
      context.serverVersion,
      mode,
    );
    return result
      ? {
          status: "invalid",
          diagnostic: diagnostic(
            object,
            result.code,
            result.line,
            result.column,
            prefix,
          ),
        }
      : { status: "checked" };
  }

  // Probe representative grammar modes but don't claim server readiness.
  // Version-gated SQL comments are context-dependent even when these samples agree.
  if (context.serverVersion === undefined && body.includes("/*!"))
    return { status: "unresolved", reason: "server-version" };
  const versions =
    context.serverVersion === undefined
      ? [80000, 80024, 80031, 80046, 80413, 90704]
      : [context.serverVersion];
  const modes =
    mode === undefined
      ? [
          "",
          "ANSI_QUOTES",
          "NO_BACKSLASH_ESCAPES",
          "ANSI_QUOTES,NO_BACKSLASH_ESCAPES",
        ]
      : [mode];
  const unresolved: SqlObjectCheck = {
    status: "unresolved",
    reason: context.serverVersion === undefined ? "server-version" : "sql-mode",
  };
  let commonError: Attempt | undefined;
  for (const version of versions) {
    for (const candidate of modes) {
      const current = parseWithContext(
        object,
        prefix,
        body,
        version,
        candidate,
      );
      if (!current) return unresolved;
      if (
        commonError &&
        (commonError.code !== current.code ||
          commonError.line !== current.line ||
          commonError.column !== current.column)
      )
        return unresolved;
      commonError = current;
    }
  }
  return commonError
    ? {
        status: "invalid",
        diagnostic: diagnostic(
          object,
          commonError.code,
          commonError.line,
          commonError.column,
          prefix,
        ),
      }
    : unresolved;
}

export function checkComposedCreate(
  kind: SqlObjectDefinition["kind"],
  sql: string,
  version: number,
  mode: string,
): boolean {
  if (Buffer.byteLength(sql) > maxSqlBytes) return false;
  const parsed = parseSingleCreate(sql, version, mode);
  if ("code" in parsed) return false;
  const { tree } = parsed;
  return !!(kind === "view"
    ? tree.createView()
    : kind === "trigger"
      ? tree.createTrigger()
      : kind === "procedure"
        ? tree.createProcedure()
        : tree.createFunction());
}

export interface SqlObjectDependency {
  kind: "relation" | "procedure" | "function" | "trigger";
  name: string;
  schema?: string;
}
export interface ServerCreate {
  kind: SqlObjectDefinition["kind"];
  name: string;
  schema?: string;
  tail: string;
  tokenSignature: string;
  dependencies: SqlObjectDependency[];
  dynamicDependencies: boolean;
  definerUser: string;
  definerHost: string;
  algorithm?: "UNDEFINED" | "MERGE" | "TEMPTABLE";
  security?: "DEFINER" | "INVOKER";
  routineSecurity?: "DEFINER" | "INVOKER";
}

function serverNamePart(text: string): string | undefined {
  // SHOW CREATE emits quoted identifiers when needed. Decline unknown quoting
  // instead of guessing at escaping or splitting an account at its last @.
  const quote = text[0];
  if (quote === "\x60" || quote === '"') {
    if (!text.endsWith(quote) || text.length < 2) return undefined;
    return text.slice(1, -1).replaceAll(quote + quote, quote);
  }
  if (quote === "'") {
    if (!text.endsWith(quote) || text.length < 2 || text.includes("\\"))
      return undefined;
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (/^[A-Za-z0-9_$%.:-]+$/.test(text)) return text;
  return undefined;
}

/** Decode server output only after consuming an exact typed CREATE. */
export function extractServerCreate(
  kind: ServerCreate["kind"],
  sql: string,
  version: number,
  mode: string,
): ServerCreate | undefined {
  if (Buffer.byteLength(sql) > maxSqlBytes) return undefined;
  const parsed = parseSingleCreate(sql, version, mode);
  if ("code" in parsed) return undefined;
  const { tree, tokens } = parsed;
  const view = kind === "view" ? tree.createView() : undefined;
  const routine =
    kind === "procedure"
      ? tree.createProcedure()
      : kind === "function"
        ? tree.createFunction()
        : undefined;
  const trigger = kind === "trigger" ? tree.createTrigger() : undefined;
  const definition = view ?? routine ?? trigger;
  if (!definition || view?.viewReplaceOrAlgorithm()?.REPLACE_SYMBOL())
    return undefined;
  if ((routine ?? trigger)?.ifNotExists()) return undefined;
  const nameNode =
    view?.viewName() ??
    trigger?.triggerName() ??
    (kind === "function"
      ? tree.createFunction()?.functionName()
      : tree.createProcedure()?.procedureName());
  const qualified = nameNode?.qualifiedIdentifier();
  if (!qualified || !nameNode?.stop) return undefined;
  const first = serverNamePart(qualified.identifier().getText());
  const dotted = qualified.dotIdentifier();
  const second = dotted
    ? serverNamePart(dotted.identifier().getText())
    : undefined;
  if (first === undefined || (dotted && second === undefined)) return undefined;
  const name = dotted ? second! : first;
  const schema = dotted ? first : undefined;
  const account = definition.definerClause()?.user().userIdentifierOrText();
  const hostText = account?.userVariable()?.getText();
  if (!account || !hostText?.startsWith("@")) return undefined;
  const definerUser = serverNamePart(account.textOrIdentifier().getText());
  const definerHost = serverNamePart(hostText.slice(1));
  if (definerUser === undefined || definerHost === undefined) return undefined;
  const offset = nameNode.stop.stop + 1;
  const tail = [...sql]
    .slice(offset)
    .join("")
    .replace(/^[ \t]+/, "");
  const normalized = tokens.filter(
    (token) =>
      token.start >= offset &&
      token.type !== Token.EOF &&
      !/^[ \t\r\n]+$/.test(token.text ?? ""),
  );
  if (normalized.at(-1)?.type === MySQLLexer.SEMICOLON_SYMBOL) normalized.pop();
  if (!normalized.some((token) => token.channel === Token.DEFAULT_CHANNEL))
    return undefined;
  const tokenSignature = JSON.stringify(
    normalized.map(({ type, text }) => [type, text]),
  );
  const dependencies: SqlObjectDependency[] = [];
  let dynamicDependencies = false;
  const stack: ParseTree[] = [definition];
  const ctes = new Set<string>();
  const entries: Array<{
    kind: SqlObjectDependency["kind"];
    name: string;
    schema?: string;
  }> = [];
  while (stack.length) {
    const node = stack.pop()!;
    if (node instanceof PreparedStatementContext) dynamicDependencies = true;
    if (node instanceof TriggerFollowsPrecedesClauseContext) {
      const name = serverNamePart(node.textOrIdentifier().getText());
      if (name) entries.push({ kind: "trigger", name });
      else dynamicDependencies = true;
    }
    if (node instanceof CommonTableExpressionContext) {
      const alias = serverNamePart(node.identifier().getText());
      if (alias) ctes.add(alias.toLowerCase());
      else dynamicDependencies = true;
    }
    const kind =
      node instanceof TableRefContext
        ? "relation"
        : node instanceof ProcedureRefContext
          ? "procedure"
          : node instanceof FunctionCallContext
            ? "function"
            : undefined;
    if (kind) {
      const qualified = (
        node as TableRefContext | ProcedureRefContext | FunctionCallContext
      ).qualifiedIdentifier();
      if (qualified) {
        const first = serverNamePart(qualified.identifier().getText());
        const dot = qualified.dotIdentifier();
        const second = dot
          ? serverNamePart(dot.identifier().getText())
          : undefined;
        if (first === undefined || (dot && second === undefined))
          dynamicDependencies = true;
        else
          entries.push({
            kind,
            name: second ?? first,
            ...(second === undefined ? {} : { schema: first }),
          });
      } else if (node instanceof FunctionCallContext) {
        const name = serverNamePart(node.pureIdentifier()?.getText() ?? "");
        if (name) entries.push({ kind, name });
        else dynamicDependencies = true;
      } else if (node instanceof TableRefContext) {
        const name = serverNamePart(
          node.dotIdentifier()?.identifier().getText() ?? "",
        );
        if (name) entries.push({ kind, name });
        else dynamicDependencies = true;
      }
    }
    for (let index = 0; index < node.getChildCount(); index++) {
      const child = node.getChild(index);
      if (child) stack.push(child);
    }
  }
  const seen = new Set<string>();
  for (const ref of entries) {
    if (
      ref.kind === "relation" &&
      !ref.schema &&
      ctes.has(ref.name.toLowerCase())
    ) {
      // A routine can contain multiple CTE scopes. The online dependency
      // inventory decides whether this name is a local alias or persistent.
      dynamicDependencies = true;
      continue;
    }
    const key = JSON.stringify(ref);
    if (!seen.has(key)) dependencies.push(ref);
    seen.add(key);
  }
  if (!view) {
    const securityClauses =
      routine?.routineCreateOption().flatMap((option) => {
        const value = option.routineOption();
        return value?.SECURITY_SYMBOL()
          ? [
              value.INVOKER_SYMBOL()
                ? ("INVOKER" as const)
                : ("DEFINER" as const),
            ]
          : [];
      }) ?? [];
    if (securityClauses.length > 1) return undefined;
    return {
      kind,
      name,
      ...(schema === undefined ? {} : { schema }),
      tail,
      tokenSignature,
      dependencies,
      dynamicDependencies,
      definerUser,
      definerHost,
      ...(routine ? { routineSecurity: securityClauses[0] ?? "DEFINER" } : {}),
    };
  }
  const declaredAlgorithm = view.viewReplaceOrAlgorithm()?.viewAlgorithm();
  const algorithm = declaredAlgorithm?.MERGE_SYMBOL()
    ? "MERGE"
    : declaredAlgorithm?.TEMPTABLE_SYMBOL()
      ? "TEMPTABLE"
      : "UNDEFINED";
  const security = view.viewSuid()?.INVOKER_SYMBOL() ? "INVOKER" : "DEFINER";
  return {
    kind,
    name,
    ...(schema === undefined ? {} : { schema }),
    tail,
    tokenSignature,
    dependencies,
    dynamicDependencies,
    definerUser,
    definerHost,
    algorithm,
    security,
  };
}
