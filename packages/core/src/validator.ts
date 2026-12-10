import { Buffer } from "node:buffer";
import { CbrfError, pointSpan, type Diagnostic, type Span } from "./model.js";
import {
  parseDocument,
  type ParsedDocument,
  type ParseOptions,
  type Definition,
} from "./parser.js";
import type { DdlNode } from "./ddl.js";

type Column = Extract<DdlNode, { kind: "column" }>;
export interface ServerRequired {
  check: string;
  span: Span;
}
export interface ValidationResult {
  database?: string;
  version?: "2.0";
  status: "valid" | "invalid" | "server-required";
  diagnostics: Diagnostic[];
  serverRequired: ServerRequired[];
  checked: string[];
  recordsChecked: number;
}
const fold = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
export async function validateParsedDocument(
  document: ParsedDocument,
  signal?: AbortSignal,
): Promise<ValidationResult> {
  const pending = new Map<string, ServerRequired>();
  const checked = new Set<string>();
  let first: Diagnostic | undefined;
  let recordsChecked = 0;
  const defer = (check: string, span: Span, key = check) => {
    if (!pending.has(key)) pending.set(key, { check, span });
  };
  const error = (code: string, span: Span, related?: Span[]) => {
    const diagnostic = new CbrfError(code, span, "semantic").diagnostic;
    if (related) diagnostic.related = related;
    if (!first || span.start.byteOffset < first.span.start.byteOffset)
      first = diagnostic;
  };
  const tables = new Map<string, Definition>();
  const columns = new Map<Definition, Map<string, Column>>();
  try {
    signal?.throwIfAborted();
    const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
    defer("database-existence", origin);
    defer("mysql-version", origin);
    const views = new Map<string, Span>();
    const sqlValidator = document.objects?.length
      ? await import("./sql-object-validator.js")
      : undefined;
    for (const object of document.objects ?? []) {
      signal?.throwIfAborted();
      if (object.kind === "view") views.set(object.name, object.nameSpan);
      const result = sqlValidator!.checkSqlObject(object);
      if (result.status === "invalid") {
        if (
          !first ||
          result.diagnostic.span.start.byteOffset < first.span.start.byteOffset
        )
          first = result.diagnostic;
      } else {
        defer(
          "sql-object-validation",
          object.span,
          object.kind + "\0" + object.name,
        );
      }
      defer("identifier-comparison", object.nameSpan, "object-identity");
    }
    for (const definition of document.definitions) {
      signal?.throwIfAborted();
      const previous = tables.get(definition.table);
      if (previous)
        error(
          "DUPLICATE_TABLE_DEFINITION",
          definition.nameSpan ?? definition.span,
          [previous.nameSpan ?? previous.span],
        );
      else tables.set(definition.table, definition);
      const names = new Map<string, Column>();
      for (const item of definition.elements)
        if (item.kind === "column") {
          const previous = names.get(fold(item.name));
          if (previous)
            error("DUPLICATE_COLUMN_DEFINITION", item.span, [previous.span]);
          else names.set(fold(item.name), item);
        }
      columns.set(definition, names);
      defer("target-schema", definition.span, "schema:" + definition.table);
      defer("identifier-comparison", definition.span, "table-identity");
    }
    function findTable(name: string, span: Span): Definition | undefined {
      const exact = tables.get(name);
      if (exact) return exact;
      defer("table-metadata", span, "table:" + name);
      return undefined;
    }
    function findColumn(
      definition: Definition,
      name: string,
      span: Span,
    ): Column | undefined {
      const found = columns.get(definition)!.get(fold(name));
      if (!found) {
        if (
          /\P{ASCII}/u.test(name) ||
          [...columns.get(definition)!.keys()].some((key) =>
            /\P{ASCII}/u.test(key),
          )
        )
          defer(
            "column-identity",
            span,
            "identity:" + definition.table + ":" + name,
          );
        else error("COLUMN_NOT_FOUND", span);
      }
      return found;
    }
    for (const definition of document.definitions) {
      for (const item of definition.elements) {
        if (
          item.kind === "primary" ||
          item.kind === "unique" ||
          item.kind === "index" ||
          item.kind === "foreign"
        ) {
          for (const part of item.columns)
            findColumn(definition, part.name, item.span);
          if (item.kind === "foreign") {
            if (item.columns.length !== item.referencedColumns.length)
              error("INVALID_STRUCTURE", item.span);
            const parent = findTable(item.referencedTable, item.span);
            if (parent)
              for (const part of item.referencedColumns)
                findColumn(parent, part.name, item.span);
            defer("foreign-key-data", item.span, "fk:" + definition.table);
          }
        }
        const expressions =
          item.kind === "check"
            ? [item.expression]
            : item.kind === "column"
              ? item.attributes.flatMap((a) =>
                  a.kind === "generated" || a.kind === "check"
                    ? [a.expression]
                    : a.kind === "default" && a.value.kind === "expression"
                      ? [a.value.expression]
                      : [],
                )
              : [];
        for (const expression of expressions)
          for (const instruction of expression.postfix)
            if (instruction.kind === "identifier")
              findColumn(definition, instruction.value, instruction.span);
      }
    }
    const selected = new Map<number, (Column | undefined)[] | undefined>();
    for (const selection of document.selections) {
      signal?.throwIfAborted();
      const definition = findTable(
        selection.table,
        selection.nameSpan ?? selection.span,
      );
      const view = views.get(selection.table);
      if (view)
        error("VIEW_SELECTED_FOR_DATA", selection.nameSpan ?? selection.span, [
          view,
        ]);
      const list = selection.columns;
      if (list === "*") {
        if (definition)
          selected.set(
            selection.id,
            [...columns.get(definition)!.values()].filter(
              (c) => !c.attributes.some((a) => a.kind === "generated"),
            ),
          );
        else {
          selected.set(selection.id, undefined);
          defer(
            "wildcard-columns",
            selection.span,
            "wildcard:" + selection.table,
          );
        }
      } else {
        const seen = new Map<string, Span>();
        list.forEach((name, index) => {
          const span = selection.columnSpans?.[index] ?? selection.span;
          if (
            document.version === "1.0" &&
            list.length > 1 &&
            index === (list[0] === "*" ? 1 : list.indexOf("*"))
          )
            error(
              "INVALID_COLUMN_SELECTION",
              pointSpan({
                ...span.start,
                column: 1,
                byteOffset: span.start.byteOffset - (span.start.column - 1),
              }),
            );
          const previous = seen.get(fold(name));
          if (previous) error("DUPLICATE_COLUMN_SELECTION", span, [previous]);
          else seen.set(fold(name), span);
        });
        selected.set(
          selection.id,
          list.map((name, index) =>
            definition && (name !== "*" || document.version === "2.0")
              ? findColumn(
                  definition,
                  name,
                  selection.columnSpans?.[index] ?? selection.span,
                )
              : undefined,
          ),
        );
      }
      const known = selected.get(selection.id);
      for (const column of known ?? [])
        if (column?.attributes.some((a) => a.kind === "generated"))
          error("GENERATED_COLUMN_SELECTED", selection.span);
      defer(
        "row-constraints",
        selection.span,
        "constraints:" + selection.table,
      );
      defer("value-conversion", selection.span, "conversion:" + selection.id);
    }
    checked.add("definitions");
    checked.add("selections");
    checked.add("document-references");
    for await (const record of document.spool.records(signal)) {
      signal?.throwIfAborted();
      const list = selected.get(record.selection.id);
      const length =
        record.selection.columns === "*"
          ? list?.length
          : record.selection.columns.length;
      if (length !== undefined && record.values.length !== length)
        error("VALUE_COUNT_MISMATCH", record.terminatorSpan ?? record.span);
      record.values.forEach((value, index) => {
        const column = list?.[index];
        if (!column) return;
        if (value.kind === "null") {
          const notNull =
            column.attributes.some(
              (a) =>
                a.kind === "primary" ||
                (a.kind === "nullability" && !a.nullable),
            ) ||
            tables
              .get(record.selection.table)
              ?.elements.some(
                (a) =>
                  a.kind === "primary" &&
                  a.columns.some((p) => fold(p.name) === fold(column.name)),
              );
          if (notNull) error("VALUE_CONVERSION_ERROR", value.span);
        } else if (value.kind === "default") {
          const hasDefault = column.attributes.some(
            (a) => a.kind === "default" || a.kind === "auto-increment",
          );
          if (!hasDefault)
            defer(
              "column-default",
              value.span,
              "default:" + record.selection.table + ":" + column.name,
            );
        } else if (
          value.kind === "string" &&
          [
            "BINARY",
            "VARBINARY",
            "TINYBLOB",
            "BLOB",
            "MEDIUMBLOB",
            "LONGBLOB",
          ].includes(column.type.name)
        ) {
          if (
            Buffer.from(value.value, "base64").toString("base64") !==
            value.value
          )
            error(
              "INVALID_BASE64",
              pointSpan({
                ...value.span.start,
                column: value.span.start.column + 1,
                byteOffset: value.span.start.byteOffset + 1,
              }),
            );
        } else if (value.kind === "string" && column.type.name === "BIT") {
          const width = Number(column.type.parameters[0] ?? "1");
          if (!/^[01]+$/.test(value.value) || value.value.length !== width)
            error("VALUE_CONVERSION_ERROR", value.span);
        }
      });
      recordsChecked++;
      if (first && record.span.start.byteOffset > first.span.start.byteOffset)
        break;
    }
    checked.add("known-record-cardinality");
    checked.add("known-value-representations");
    return {
      status: first ? "invalid" : pending.size ? "server-required" : "valid",
      diagnostics: first ? [first] : [],
      serverRequired: [...pending.values()],
      checked: first ? [] : [...checked],
      recordsChecked,
    };
  } catch (errorCaught) {
    if (signal?.aborted)
      throw new CbrfError(
        "CANCELLED",
        pointSpan({ line: 1, column: 1, byteOffset: 0 }),
      );
    throw errorCaught;
  }
}
/** Owns and disposes the parsed document, including all error/cancel paths. */
export async function validateDocument(
  source: AsyncIterable<Uint8Array>,
  options: ParseOptions = {},
): Promise<ValidationResult> {
  let document: ParsedDocument | undefined;
  try {
    document = await parseDocument(source, options);
    return {
      ...(await validateParsedDocument(document, options.signal)),
      database: document.database,
      ...(document.version === "2.0" ? { version: "2.0" as const } : {}),
    };
  } catch (error) {
    if (error instanceof CbrfError && error.diagnostic.code !== "CANCELLED")
      return {
        status: "invalid",
        diagnostics: [error.diagnostic],
        serverRequired: [],
        checked: [],
        recordsChecked: 0,
      };
    throw error;
  } finally {
    await document?.dispose();
  }
}
