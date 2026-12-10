import type { Span } from "./model.js";

export type FormatVersion = "1.0" | "2.0";
export type SqlObjectKind = "view" | "trigger" | "procedure" | "function";
export type SqlObjectMetadata =
  | { key: "ALGORITHM"; value: "UNDEFINED" | "MERGE" | "TEMPTABLE"; span: Span }
  | { key: "SQL_SECURITY"; value: "DEFINER" | "INVOKER"; span: Span }
  | {
      key:
        | "DEFINER_USER"
        | "DEFINER_HOST"
        | "CHARACTER_SET_CLIENT"
        | "COLLATION_CONNECTION"
        | "SQL_MODE"
        | "DATABASE_COLLATION";
      value: string;
      span: Span;
    }
  | { key: "ACTION_ORDER"; value: number; span: Span };

export interface SqlFragment {
  text: string;
  span: Span;
}

interface SqlObjectFields {
  name: string;
  nameSpan: Span;
  span: Span;
  fragments: SqlFragment[];
  metadata: SqlObjectMetadata[];
}

export type ViewDefinition = SqlObjectFields & { kind: "view" };
export type TriggerDefinition = SqlObjectFields & { kind: "trigger" };
export type ProcedureDefinition = SqlObjectFields & { kind: "procedure" };
export type FunctionDefinition = SqlObjectFields & { kind: "function" };
export type SqlObjectDefinition =
  ViewDefinition | TriggerDefinition | ProcedureDefinition | FunctionDefinition;

export function objectSql(definition: SqlObjectDefinition): string {
  return definition.fragments.map(({ text }) => text).join("\n");
}
