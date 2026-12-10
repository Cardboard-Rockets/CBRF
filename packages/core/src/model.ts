import { formatDiagnostic } from "@cbrf-local/i18n";

export interface Position {
  line: number;
  column: number;
  byteOffset: number;
}
export interface Span {
  start: Position;
  end: Position;
}
export interface SourceLine {
  text: string;
  span: Span;
  terminated: boolean;
}
export type Value =
  | { kind: "string"; value: string; span: Span }
  | { kind: "null" | "default"; span: Span };
export interface Selection {
  nameSpan?: Span;
  columnSpans?: Span[];
  id: number;
  table: string;
  columns: string[] | "*";
  mode: "strict" | "skip" | "update";
  span: Span;
}
export interface RecordEntry {
  terminatorSpan?: Span;
  selection: Selection;
  ordinal: number;
  values: Value[];
  span: Span;
}
export type ExportRestriction =
  | "non-innodb"
  | "external-reference"
  | "ddl-outside-profile"
  | "no-writable-columns";
export type ExportSchemaChangePhase =
  | "reading-definition"
  | "locking-table"
  | "checking-inventory"
  | "reading-rows";

export interface Diagnostic {
  sqlObject?: {
    formatVersion: "2.0";
    kind: "view" | "trigger" | "procedure" | "function";
    name: string;
  };
  exportSchemaChange?: { phase: ExportSchemaChangePhase; table?: string };
  exportRestriction?: { table: string; reason: ExportRestriction };
  related?: Span[];
  code: string;
  category: "encoding" | "syntax" | "semantic";
  severity: "error";
  message: string;
  span: Span;
}
export class CbrfError extends Error {
  readonly diagnostic: Diagnostic;
  constructor(
    code: string,
    span: Span,
    category: Diagnostic["category"] = "syntax",
  ) {
    super(formatDiagnostic(code));
    this.name = "CbrfError";
    this.diagnostic = {
      code,
      category,
      severity: "error",
      message: formatDiagnostic(code),
      span,
    };
  }
}
export function exportSchemaChanged(
  phase: ExportSchemaChangePhase,
  table?: string,
): CbrfError {
  const error = new CbrfError(
    "EXPORT_SCHEMA_CHANGED",
    pointSpan({ line: 1, column: 1, byteOffset: 0 }),
    "semantic",
  );
  error.diagnostic.exportSchemaChange = {
    phase,
    ...(table !== undefined ? { table } : {}),
  };
  return error;
}

export function pointSpan(position: Position): Span {
  return { start: { ...position }, end: { ...position } };
}
