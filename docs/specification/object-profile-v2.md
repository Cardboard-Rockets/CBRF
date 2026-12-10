# CBRF 2.0 object profile

This document specifies the 2.0 object envelope and required behavior. It does not claim that a build without the corresponding reader, planner and exporter implements it. See [the envelope grammar](document-grammar-v2.ebnf) and [the unchanged table DDL profile](ddl-profile.md).

## Version and byte contract

The first physical line names one existing target schema, as in 1.0. The optional directive is legal only on physical line 2. Its absence selects 1.0; 2.0 must be explicit. The reader rejects late, duplicate or unrecognized directives. An explicit 1.0 file cannot contain a 2.0 object block. Preserve 1.0 behavior and writer defaults for callers that do not request 2.0. Asking the 1.0 writer to include a new object fails unless the user explicitly chooses to exclude it. Changing the version line by hand is not conversion.

Names follow the 1.0 identifier grammar. An object header is `view@name`, `trigger@name`, `procedure@name` or `function@name`, case-sensitive before the name. No space is allowed around `@`. Names may be backtick-quoted. A definition cannot contain another block. An unprefixed `---` ends the block. The active table selection survives any new object definition. In 2.0 `|*` is the wildcard and a backtick-quoted `*` is a column name; keep the historic quoted-single-wildcard behavior in 1.0. Table and view names share the same namespace. Never assume server-dependent names are equivalent by lowercasing them in the client.

Remove only the first `|` marker and any whitespace before it. Each marked row contributes one SQL fragment; join the fragments with LF. A marked empty row contributes an empty fragment. A line with `|---` contributes `---` to SQL, not a terminator. Preserve SQL indentation, quotes, backslashes, internal blank lines and SQL comments. The outer whitespace and comments allowed by the envelope do not add SQL rows. The lexer records a physical row and code-point column mapping for each fragment. Reject a block with no SQL tokens after lexical comments are accounted for. An unmarked line in a block is not SQL.

## SQL objects

The header provides the exact kind and object name. The marked body is the tail of the corresponding CREATE, not a complete CREATE command. A dialect-aware boundary recognizer must consume exactly that statement and optional terminal semicolon, plus trivia. Semicolons inside a literal or compound statement are not boundaries. There is no client DELIMITER command or top-level SQL escape hatch. Reject boundary ambiguity rather than accepting a partial parse. Offline validation cannot replace server-specific confirmation of names, privileges, supported grammar, metadata or behavior, and must not run user object bodies.

| Kind      | SQL tail and critical fields                                                                                                                                                                                                                                         |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VIEW      | Optional column list, `AS` query expression, optional LOCAL/CASCADED CHECK OPTION. Support MySQL query constructs including joins, subqueries and CTEs. The algorithm, security context and definer precede the object name in reconstructed SQL.                    |
| TRIGGER   | BEFORE/AFTER, INSERT/UPDATE/DELETE, ON table, FOR EACH ROW, optional FOLLOWS/PRECEDES and valid single or compound MySQL body. Track table+event+timing and order. Render order relative to an existing trigger only after the plan verifies its identity and group. |
| PROCEDURE | Parameter list with default IN or IN/OUT/INOUT, routine characteristics, valid single or compound body. Support local declarations, control flow, handlers, cursors, CALL, SIGNAL, and server-allowed dynamic SQL subject to the dependency policy.                  |
| FUNCTION  | Parameter list, RETURNS type, routine characteristics and valid body. Applies to a stored function, never a loadable function. Server binary logging and privilege restrictions stay in force.                                                                       |

See the [golden files](../../tests/fixtures/format-v2) for full examples, accepted physical locations and negative expectations. The positive SQL forms are exercised against real Oracle MySQL separately from CBRF parser conformance.

## Metadata

A row starts with `|%` before the first SQL row. The key must be followed by one or more ASCII spaces/tabs, then its value. Keys are uppercase, unique and from the table. The value is a CBRF JSON string escape form unless specified otherwise. The reader rejects unknown, late, duplicated or inapplicable keys. An immediate `%` after the marker is reserved throughout the block; it is not passed through as a SQL row. SQL and metadata may not declare a field twice.

| Key                                         | Applies to                      | Value                                                                                                |
| ------------------------------------------- | ------------------------------- | ---------------------------------------------------------------------------------------------------- |
| ALGORITHM                                   | View                            | `"UNDEFINED"`, `"MERGE"` or `"TEMPTABLE"`                                                            |
| SQL_SECURITY                                | View                            | `"DEFINER"` or `"INVOKER"`; routine security stays in the SQL tail                                   |
| DEFINER_USER / DEFINER_HOST                 | All four                        | Pair of account strings; either both or neither                                                      |
| CHARACTER_SET_CLIENT / COLLATION_CONNECTION | All four when supplied by MySQL | Retained character set and connection collation names                                                |
| SQL_MODE                                    | Procedure, function, trigger    | Exact comma-separated mode string; empty string is explicit, absence inherits target session context |
| DATABASE_COLLATION                          | Procedure, function, trigger    | Database collation at creation                                                                       |
| ACTION_ORDER                                | Trigger                         | Positive decimal integer, without a sign, fraction or leading zero                                   |

The server supplies the set of allowable mode names, charset/collation pair and exact account capabilities. Preserve metadata when provided; never synthesize it to make an unavailable definition look exportable. If context is missing in a hand-written file, use the actual target session and record it; leave context-dependent offline checks unresolved when necessary. Compare/recheck the resolved mode before creation. Different database collations must not be reconciled by changing the target schema. `SQL_MODE` can affect token boundaries, notably ANSI_QUOTES and NO_BACKSLASH_ESCAPES. Server-version executable comments are not ordinary comments: apply the matching server version and tokenize their possible active content, or return unresolved/reject if a unique accepted boundary cannot be demonstrated.

Canonical 2.0 output uses UTF-8 without BOM, LF and final LF, quotes identifiers as in 1.0, writes 2.0 explicitly, and preserves significant SQL content. Serialize metadata in the fixed order **ALGORITHM, SQL_SECURITY, DEFINER_USER, DEFINER_HOST, CHARACTER_SET_CLIENT, COLLATION_CONNECTION, SQL_MODE, DATABASE_COLLATION, ACTION_ORDER**, omitting only absent fields. Export a dependency-aware stable object order for a fixed snapshot; do not infer a guarantee of table row order or byte-identical SHOW CREATE across server versions.

## Architectural decisions

1. **Boundary and MySQL semantics.** Separate the portable CBRF envelope, typed metadata, and the MySQL-mode-aware parser. A valid envelope is not executable SQL proof. The boundary parser requires EOF after one recognized kind, and dependency extraction works from parsed statements and/or server metadata. Unsupported syntax or unresolved semantic context cannot silently mark a plan ready. The compiler builds one CREATE for a verified object on a dedicated connection; multiStatements remains off. Test suites should use synthetically invalid multiple-statement examples, not execute them. Preserve server errors and source spans.
2. **Definer.** Default strict policy preserves the recorded account and requires explicit approval for foreign execution privileges. CURRENT_USER substitution is a separate explicit opt-in with reason and report; never silently change SQL SECURITY. No account creation, privilege grants or global option changes.
3. **Dependencies.** Existing objects are verified as equivalent or incompatible; unproven equivalence is unresolved. Resolve tables, views, routines and trigger order by schema-aware identity. Cross-schema references are denied by default. Allow unresolved dynamic dependencies only under the explicitly approved policy and keep them marked unverified; this is not offline proof of safety.
4. **Snapshot.** Plan read-only. Verify freshness, establish tables, create routines/views in dependency order, apply rows transactionally, and only then create new triggers in saved order. Existing triggers on touched tables block safe 2.0 snapshot import; only explicit normal-DML opt-in permits their effects. Do not remove and recreate triggers to simulate disablement. Preserve the 1.0 behavior.
5. **Partial results.** MySQL DDL and already committed rows cannot be rolled back as one unit. Track confirmed operations and uncertain outcomes in the journal. Never clean up unknown pre-existing objects with DROP, ALTER or CREATE OR REPLACE. Restore connection context or close the dedicated connection.

MySQL references: [CREATE VIEW](https://dev.mysql.com/doc/refman/8.4/en/create-view.html), [CREATE TRIGGER](https://dev.mysql.com/doc/refman/8.4/en/create-trigger.html), [CREATE PROCEDURE/FUNCTION](https://dev.mysql.com/doc/refman/8.4/en/create-procedure.html), [TRIGGERS metadata](https://dev.mysql.com/doc/refman/8.4/en/information-schema-triggers-table.html), [routine metadata](https://dev.mysql.com/doc/refman/8.4/en/information-schema-routines-table.html).

## Parser dependency decision

Use the Oracle-derived MySQL grammar from [ANTLR grammars-v4, Oracle profile](https://github.com/antlr/grammars-v4/tree/ed7602ed3793c0d64db51c3eec804d0803a0d87a/sql/mysql/Oracle) at the pinned revision shown in that link. The grammar and the tested antlr4ng 3.0.16 runtime are BSD-3-Clause. Retain their full third-party license notices, pin the generator, and verify reproducibility before making this a build dependency. Use the same Node-compatible parser in both tools. Do not copy upstream examples or unrelated targets into the packages. Load it only for 2.0 object SQL, not the 1.0 table path.

A local Node 24 probe accepted each of the five positive CREATE examples with parser version switches 80046, 80413 and 90704; this verifies grammar use, **not** live-server behavior. The probe's unminified bundle, including the runtime, was about 3.4 MB (0.45 MB gzip); measure installed product impact when it is integrated. node-sql-parser 5.4.0 rejected the compound trigger, procedure and function. dt-sql-parser 4.6.1 did not load directly in Node ESM; after bundling it rejected the view with ALGORITHM. Neither is used as a fallback.

Parse only a single top-level statement and require the exact matching CREATE subtree, no lexer/parser recovery errors, and EOF after at most one optional terminal semicolon. Preserve the target's mode/version switches, reject unsupported context, and confirm semantics and versions on MySQL. The upstream grammar is not proof of complete coverage of all current MySQL syntax. If it cannot prove the required statement boundary, return a diagnostic rather than use regex or a second loose parser.

The validation implementation uses antlr-ng 1.0.10 to generate the pinned
parser with Node only. A successful boundary check is not a ready import plan.
Checks that depend on the target connection or server version remain pending
when that context is not known. This validator limits one SQL body to 512 KiB
and 60,000 tokens; a resource-limit diagnostic never makes a plan executable.
