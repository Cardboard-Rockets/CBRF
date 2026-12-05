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
export interface Diagnostic {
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
export function pointSpan(position: Position): Span {
  return { start: { ...position }, end: { ...position } };
}
