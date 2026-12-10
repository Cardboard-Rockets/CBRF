import { Readable } from "node:stream";
import { readFileChunks, readLines } from "./reader.js";
import { parseIdentifier, parseValue } from "./lexer.js";
import { parseDdl, type DdlNode } from "./ddl.js";
import { RecordSpool } from "./spool.js";
import type {
  FormatVersion,
  SqlObjectDefinition,
  SqlObjectKind,
  SqlObjectMetadata,
} from "./sql-object.js";
import {
  CbrfError,
  pointSpan,
  type Position,
  type Span,
  type Selection,
  type Value,
  type SourceLine,
} from "./model.js";

export interface Definition {
  nameSpan?: Span;
  table: string;
  elements: DdlNode[];
  span: Span;
}
export interface ParsedDocument {
  database: string;
  version: FormatVersion;
  objects?: SqlObjectDefinition[];
  versionSpan?: Span;
  definitions: Definition[];
  selections: Selection[];
  spool: RecordSpool;
  dispose(): Promise<void>;
}
export interface ParseOptions {
  signal?: AbortSignal;
  tempRoot?: string;
  /** A compatibility reader can explicitly decline newer format versions. */
  maxFormatVersion?: FormatVersion;
}
const horizontal = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");

const objectHeader = /^(view|trigger|procedure|function)@/;
const maxObjectBytes = 16 * 1024 * 1024;
const maxObjectLines = 100_000;

function metadataFromLine(
  body: string,
  atPosition: (offset: number) => Position,
  kind: SqlObjectKind,
): SqlObjectMetadata {
  const match = /^\|%([A-Z_]+)([ \t]+)/.exec(body);
  const position = atPosition(0);
  const span = { start: position, end: atPosition(body.length) };
  const invalid = (): never => {
    throw new CbrfError("INVALID_OBJECT_METADATA", span);
  };
  if (!match) return invalid();
  const key = match[1];
  const literal = horizontal(body.slice(match[0].length));
  if (key === "ACTION_ORDER") {
    const value = Number(literal);
    if (
      kind !== "trigger" ||
      !/^[1-9][0-9]*$/.test(literal) ||
      !Number.isSafeInteger(value)
    )
      return invalid();
    return { key, value, span };
  }
  const parsed = parseValue(literal, atPosition(match[0].length));
  if (parsed.kind !== "string") return invalid();
  const { value } = parsed;
  switch (key) {
    case "ALGORITHM":
      if (
        kind !== "view" ||
        (value !== "UNDEFINED" && value !== "MERGE" && value !== "TEMPTABLE")
      )
        return invalid();
      return { key, value, span };
    case "SQL_SECURITY":
      if (kind !== "view" || (value !== "DEFINER" && value !== "INVOKER"))
        return invalid();
      return { key, value, span };
    case "SQL_MODE":
    case "DATABASE_COLLATION":
      if (kind === "view") return invalid();
      return { key, value, span };
    case "DEFINER_USER":
    case "DEFINER_HOST":
    case "CHARACTER_SET_CLIENT":
    case "COLLATION_CONNECTION":
      return { key, value, span };
    default:
      return invalid();
  }
}

function at(line: SourceLine, offset: number): Position {
  const prefix = line.text.slice(0, offset);
  let points = 0;
  for (const scalar of prefix) points += scalar.length > 0 ? 1 : 0;
  return {
    line: line.span.start.line,
    column: 1 + points,
    byteOffset: line.span.start.byteOffset + Buffer.byteLength(prefix),
  };
}
function databaseFromHeader(line: SourceLine): string {
  const id = parseIdentifier(line.text, line.span.start);
  if (id.length !== line.text.length)
    throw new CbrfError("INVALID_IDENTIFIER", pointSpan(line.span.start));
  return id.name;
}

/** Read the first physical line using the same decoding and grammar as import. */
export async function readCbrfDatabase(
  path: string,
  signal?: AbortSignal,
): Promise<string> {
  const maximum = 1024; // More than the escaped UTF-8 size of a 64-character MySQL schema.
  const chunks = async function* () {
    let count = 0;
    for await (const chunk of readFileChunks(path, signal)) {
      const ending = chunk.indexOf(10);
      const part = ending === -1 ? chunk : chunk.subarray(0, ending + 1);
      count += part.byteLength;
      if (count > maximum)
        throw new CbrfError(
          "INVALID_IDENTIFIER",
          pointSpan({ line: 1, column: 1, byteOffset: 0 }),
        );
      yield part;
      if (ending !== -1) return;
    }
  };
  for await (const line of readLines(chunks(), signal))
    return databaseFromHeader(line);
  throw new CbrfError(
    "INVALID_IDENTIFIER",
    pointSpan({ line: 1, column: 1, byteOffset: 0 }),
  );
}
export async function parseDocument(
  source: AsyncIterable<Uint8Array>,
  options: ParseOptions = {},
): Promise<ParsedDocument> {
  const spool = await RecordSpool.create(options.tempRoot);
  const definitions: Definition[] = [];
  const selections: Selection[] = [];
  let database = "";
  let version: FormatVersion = "1.0";
  let versionSpan: Span | undefined;
  const objects: SqlObjectDefinition[] = [];
  const objectNames = new Map<string, Span>();
  const tableNames = new Map<string, Span>();
  let object: SqlObjectDefinition | undefined;
  let objectBytes = 0;
  let totalObjectBytes = 0;
  let v2Wildcard = false;
  let active: Selection | undefined;
  let selection: Selection | undefined;
  let definition: Definition | undefined;
  let values: Value[] | undefined;
  let recordStart: Position | undefined;
  let last: Position = { line: 1, column: 1, byteOffset: 0 };
  try {
    for await (const line of readLines(source, options.signal)) {
      options.signal?.throwIfAborted();
      last = line.span.end;

      if (line.span.start.line === 1) {
        database = databaseFromHeader(line);
        continue;
      }
      const leading = line.text.match(/^[ \t]*/)?.[0].length ?? 0;
      const text = horizontal(line.text);
      if (!text || text.startsWith("#")) continue;
      const position = at(line, leading);
      if (/^\s/u.test(text))
        throw new CbrfError("INVALID_WHITESPACE", pointSpan(position));
      const fail = (code: string, offset = leading): never => {
        throw new CbrfError(code, pointSpan(at(line, offset)));
      };
      if (object) {
        if (text === "---") {
          if (!object.fragments.some(({ text }) => horizontal(text).length))
            fail("EMPTY_OBJECT_BODY");
          const definerUser = object.metadata.find(
            ({ key }) => key === "DEFINER_USER",
          );
          const definerHost = object.metadata.find(
            ({ key }) => key === "DEFINER_HOST",
          );
          if ((definerUser && !definerHost) || (!definerUser && definerHost))
            throw new CbrfError(
              "INVALID_OBJECT_METADATA",
              (definerUser ?? definerHost)!.span,
            );
          object.span.end = line.span.end;
          objects.push(object);
          object = undefined;
          continue;
        }
        if (!text.startsWith("|"))
          fail(
            objectHeader.test(text) || text.startsWith("@")
              ? "UNTERMINATED_BLOCK"
              : "INVALID_OBJECT_BODY",
          );
        const raw = line.text.slice(leading);
        const size = Buffer.byteLength(raw) + 1;
        objectBytes += size;
        totalObjectBytes += size;
        if (
          objectBytes > maxObjectBytes ||
          totalObjectBytes > 4 * maxObjectBytes ||
          object.fragments.length >= maxObjectLines
        )
          fail("OBJECT_BODY_LIMIT");
        if (raw.startsWith("|%")) {
          if (object.fragments.length) fail("INVALID_OBJECT_METADATA");
          const entry = metadataFromLine(
            raw,
            (offset) => at(line, leading + offset),
            object.kind,
          );
          if (object.metadata.some(({ key }) => key === entry.key))
            throw new CbrfError("INVALID_OBJECT_METADATA", entry.span);
          object.metadata.push(entry);
        } else {
          object.fragments.push({
            text: raw.slice(1),
            span: { start: at(line, leading + 1), end: line.span.end },
          });
        }
        continue;
      }
      if (text.startsWith("%CBRF")) {
        if (versionSpan) fail("DUPLICATE_VERSION_DECLARATION");
        if (line.span.start.line !== 2) fail("LATE_VERSION_DECLARATION");
        const match = /^%CBRF([ \t]+)([^ \t]+)$/.exec(text);
        if (!match) throw new CbrfError("SYNTAX_ERROR", pointSpan(position));
        const declared = match[2];
        if (
          declared === "1.0" ||
          (declared === "2.0" && options.maxFormatVersion !== "1.0")
        )
          version = declared;
        else fail("UNSUPPORTED_CBRF_VERSION", leading + 5 + match[1]!.length);
        versionSpan = pointSpan(at(line, leading + 5 + match[1]!.length));
        continue;
      }
      if (text === "---") {
        if (definition) {
          if (!definition.elements.length) fail("SYNTAX_ERROR");
          definition.span.end = line.span.end;
          definitions.push(definition);
          definition = undefined;
        } else if (selection) {
          if (selection.columns !== "*" && !selection.columns.length)
            fail("INVALID_COLUMN_SELECTION");
          if (
            (version === "2.0" && v2Wildcard) ||
            (version === "1.0" &&
              Array.isArray(selection.columns) &&
              selection.columns.length === 1 &&
              selection.columns[0] === "*")
          )
            selection.columns = "*";
          selection.span.end = line.span.end;
          active = selection;
          selections.push(selection);
          selection = undefined;
        } else if (values) {
          if (!active || !recordStart)
            throw new CbrfError(
              "MISSING_SELECTION",
              pointSpan(position),
              "semantic",
            );
          await spool.append(
            {
              selection: active,
              ordinal: spool.count,
              terminatorSpan: pointSpan(position),
              values,
              span: { start: recordStart, end: line.span.end },
            },
            options.signal,
          );
          values = undefined;
          recordStart = undefined;
        } else fail("SYNTAX_ERROR");
        continue;
      }
      const header = objectHeader.exec(text);
      if (header) {
        if (version !== "2.0") fail("SYNTAX_ERROR");
        if (definition || selection || values) fail("UNTERMINATED_BLOCK");
        const kind = header[1] as SqlObjectKind;
        const idPosition = at(line, leading + header[0].length);
        const rest = text.slice(header[0].length);
        const id = parseIdentifier(rest, idPosition);
        if (id.length !== rest.length) fail("SYNTAX_ERROR");
        const nameSpan = pointSpan(idPosition);
        const key = kind + "\0" + id.name;
        const previous =
          objectNames.get(key) ??
          (kind === "view" ? tableNames.get(id.name) : undefined);
        if (previous) {
          const error = new CbrfError(
            "DUPLICATE_OBJECT_DEFINITION",
            nameSpan,
            "semantic",
          );
          error.diagnostic.related = [previous];
          throw error;
        }
        objectNames.set(key, nameSpan);
        object = {
          kind,
          name: id.name,
          nameSpan,
          span: { start: position, end: line.span.end },
          fragments: [],
          metadata: [],
        };
        objectBytes = 0;
        continue;
      }
      if (text.startsWith("@")) {
        if (definition || selection || values) fail("UNTERMINATED_BLOCK");
        const rest = text.slice(1).replace(/^[ \t]+/, "");
        const pos = at(line, line.text.indexOf(rest, leading + 1));
        const id = parseIdentifier(rest, pos);
        if (id.length !== rest.length) fail("SYNTAX_ERROR");
        if (version === "2.0") {
          const previous = objectNames.get("view\0" + id.name);
          if (previous) {
            const error = new CbrfError(
              "DUPLICATE_OBJECT_DEFINITION",
              pointSpan(pos),
              "semantic",
            );
            error.diagnostic.related = [previous];
            throw error;
          }
          if (!tableNames.has(id.name)) tableNames.set(id.name, pointSpan(pos));
        }
        definition = {
          table: id.name,
          nameSpan: pointSpan(pos),
          elements: [],
          span: { start: position, end: line.span.end },
        };
        continue;
      }
      if (text.startsWith("|")) {
        const rest = text.slice(1).replace(/^[ \t]+/, "");
        const offset = leading + text.indexOf(rest, 1);
        const pos = at(line, offset);
        if (definition) {
          definition.elements.push(parseDdl(rest, pos));
          continue;
        }
        if (values) fail("UNTERMINATED_BLOCK");
        if (selection) {
          selection.columnSpans?.push(pointSpan(pos));
          if (version === "2.0") {
            if (v2Wildcard || (rest === "*" && selection.columns.length))
              fail("INVALID_COLUMN_SELECTION");
            if (rest === "*") v2Wildcard = true;
          }
          if (rest === "*") {
            if (Array.isArray(selection.columns)) selection.columns.push("*");
          } else {
            const id = parseIdentifier(rest, pos);
            if (id.length !== rest.length) fail("SYNTAX_ERROR");
            if (selection.columns !== "*") selection.columns.push(id.name);
          }
          continue;
        }
        const id = parseIdentifier(rest, pos);
        const suffix = horizontal(rest.slice(id.length));
        if (!/^\|[ \t]*[?+]?$/.test(suffix)) fail("SYNTAX_ERROR");
        v2Wildcard = false;
        selection = {
          id: selections.length,
          nameSpan: pointSpan(pos),
          columnSpans: [],
          table: id.name,
          columns: [],
          mode: suffix.endsWith("?")
            ? "skip"
            : suffix.endsWith("+")
              ? "update"
              : "strict",
          span: { start: position, end: line.span.end },
        };
        continue;
      }
      if (text.startsWith("!")) {
        if (definition || selection) fail("UNTERMINATED_BLOCK");
        const valueOffset =
          leading + 1 + (text.slice(1).match(/^[ \t]*/)?.[0].length ?? 0);
        const value = parseValue(
          line.text.slice(valueOffset),
          at(line, valueOffset),
        );
        if (!active)
          throw new CbrfError(
            "MISSING_SELECTION",
            pointSpan(position),
            "semantic",
          );
        values ??= [];
        recordStart ??= position;
        values.push(value);
        continue;
      }
      fail("SYNTAX_ERROR");
    }
    if (!database) throw new CbrfError("INVALID_IDENTIFIER", pointSpan(last));
    if (definition || selection || values || object)
      throw new CbrfError("UNTERMINATED_BLOCK", pointSpan(last));
    return {
      database,
      version,
      ...(version === "2.0" ? { objects, versionSpan: versionSpan! } : {}),
      definitions,
      selections,
      spool,
      dispose: () => spool.dispose(),
    };
  } catch (error) {
    await spool.dispose();
    if (options.signal?.aborted)
      throw new CbrfError("CANCELLED", pointSpan(last));
    throw error;
  }
}
export function parseFile(
  path: string,
  options: ParseOptions = {},
): Promise<ParsedDocument> {
  return parseDocument(readFileChunks(path, options.signal), options);
}
export function parseBytes(
  bytes: Uint8Array | string,
  options: ParseOptions = {},
): Promise<ParsedDocument> {
  if (typeof bytes === "string" && !bytes.isWellFormed()) {
    return Promise.reject(
      new CbrfError(
        "INVALID_ENCODING",
        pointSpan({ line: 1, column: 1, byteOffset: 0 }),
        "encoding",
      ),
    );
  }
  return parseDocument(
    Readable.from([typeof bytes === "string" ? Buffer.from(bytes) : bytes]),
    options,
  );
}
