# CBRF 2.0: tables and SQL objects

A 2.0-capable build reads both 1.0 and 2.0. Export still defaults to 1.0. Both formats carry supported InnoDB tables and rows; 2.0 adds views, triggers, stored procedures and stored functions within the [object profile](specification/object-profile-v2.md).

## Try a first import

1. Create an empty schema called `demo_cbrf` on a test Oracle MySQL server. CBRF does not create databases.
2. Open the [example file](../examples/tasks-v2.cbrf). The first physical line names the target schema. The mandatory 2.0 directive, `%CBRF 2.0`, is on physical line two.
3. Select a connection in VS Code or MySQL Workbench and run **Dry Run**. Check the target schema, expected row count, object list, dependencies, `DEFINER` and `SQL SECURITY`.
4. Only then confirm **Import**. The first line of the file supplies the database name; there is no separate target database field.

See the [installation instructions](../README.md) for VS Code and classic Workbench. Workbench requires Node.js 24 LTS or later.

## Read the file

`@tasks` begins a table definition. `|tasks|` begins a column selection, and `!` lines supply values in that column order. An unprefixed `---` closes a block.

A SQL object begins with `view@name`, `trigger@name`, `procedure@name` or `function@name`. Put applicable `|%KEY value` metadata before the first SQL line. Prefix each SQL line with `|`. Write the tail of the corresponding CREATE statement, not a second CREATE or a client-side `DELIMITER` command. Semicolons inside a valid compound routine body are allowed.

Without a version directive the reader uses 1.0. In 1.0, a single backtick-quoted asterisk in a selection keeps its historic wildcard meaning. In 2.0 only `|*` is a wildcard; `` |`*` `` is a literal column name. See the [1.0 grammar](specification/document-grammar.ebnf) and [2.0 grammar](specification/document-grammar-v2.ebnf).

## Export and move between versions

Choose the source database and an export mode. **Structure only** emits definitions, **Data only** emits rows for tables that already exist at the destination, and **Structure and data** emits both. SQL objects are available with 2.0 in a structure mode. When a selection leaves out its dependencies, review the list and choose whether to include them, proceed without them, or cancel. An account's visibility limits what can be discovered and exported.

To produce a file for a 1.0-only reader, export again in 1.0 and leave out the SQL objects. Changing the directive alone is not conversion.

## Review SQL security and existing triggers

CBRF is not a SQL sandbox. An imported definition can execute database logic later. Use files you trust and only the privileges the operation needs. For remote MySQL connections, use verified TLS.

The default policy preserves the file's `DEFINER`. A foreign definer needs permission and sufficient MySQL privileges. The explicit **Use the connected account instead** option changes the execution account; it does not change `SQL SECURITY`. CBRF does not create accounts or grant privileges.

For a 2.0 snapshot, CBRF installs new triggers after the row transaction commits. Existing triggers on affected tables block the safe default import where they could run. The explicit normal-DML opt-in allows such triggers only if their side effects and transactional safety can be verified. CBRF does not disable, drop or recreate existing triggers automatically.

## Recover after a partial import

- **Plan not ready:** review the error code, object and source location. Check metadata visibility, dependencies and compatibility.
- **Rows rolled back:** check for tables and SQL objects created before the rollback; MySQL does not roll back those DDL statements with the rows.
- **Rows committed, trigger installation incomplete:** verify the persisted rows and existing triggers, then plan the missing structure separately. Do not replay the rows blindly.
- **Commit outcome unknown:** verify the actual database state before retrying. CBRF does not retry the import for you.

CBRF rechecks the input file and schema after preview. This does not prevent other MySQL clients from making changes between independent DDL operations.
