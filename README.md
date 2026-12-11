# CardBoard Rockets Format (CBRF)

[README на русском](README.ru.md) · [Русская страница проекта](https://cardboard-rockets.github.io/CBRF/) · [English project site](https://cardboard-rockets.github.io/CBRF/en/) · [GitHub releases](https://github.com/Cardboard-Rockets/CBRF/releases)

CBRF is a line-oriented text format for moving selected InnoDB table definitions and rows between Oracle MySQL databases. Format **1.0** covers tables and rows. **2.0** also covers supported views, triggers, stored procedures and stored functions. You can read, edit and review a `.cbrf` file in Git. It is not a script to paste into a SQL editor or a full server backup.

CBRF is available for desktop VS Code and classic MySQL Workbench 8.0. There is no separate CBRF CLI or desktop app.

## A small CBRF 2.0 file

```text
demo_cbrf
%CBRF 2.0
@tasks
|id INT NOT NULL PRIMARY KEY
|title VARCHAR(100) NOT NULL
---
|tasks|
|id
|title
---
!"1"
!"Review the import"
---
view@task_list
|%SQL_SECURITY "INVOKER"
|AS SELECT id, title FROM tasks
---
```

The first line names the existing target schema, and the second explicitly enables 2.0. The table definition starts at `@tasks`. The selection `|tasks|` sets the column order; one `!` line gives each value. The view block carries the tail of its CREATE statement: write `|AS SELECT …`, not another `CREATE VIEW`. An unprefixed `---` closes a block.

[Download the full 2.0 example](examples/tasks-v2.cbrf) to see all four SQL object types. A file without a format directive is read as 1.0. A 2.0-capable build also reads 1.0, and export defaults to 1.0. Editing the directive does not convert an existing file.

## Use it in desktop VS Code

1. Use desktop **VS Code 1.149.0 or later in the 1.x line**. For 2.0, use a 2.0-capable build from [GitHub Releases](https://github.com/Cardboard-Rockets/CBRF/releases): download the VSIX and run **Extensions: Install from VSIX…** in the Command Palette. You can also find the [Marketplace listing](https://marketplace.visualstudio.com/items?itemName=cardboard-rockets.cbrf) by searching for `@id:cardboard-rockets.cbrf`; check the listed version before using a 2.0 file.
2. Open a `.cbrf` file and choose **Open Import / Export Beside**. Use **…** in the profile selector to create or edit a profile, then enter its password and connect. Use a trusted workspace for MySQL operations.
3. For **Export**, select the source database, format and mode. Choose a mode that includes structure to include 2.0 SQL objects. Review any dependencies before saving.
4. For **Import**, choose the file and review the plan before confirming. The file names the target schema; you do not select a different database in the panel. **Validate** works offline, while **Dry Run** checks the planned import on MySQL without writing.

## Use it in classic MySQL Workbench 8.0

1. Install **[Node.js 24 LTS or later](https://nodejs.org/en/download)**. Restart Workbench after installing Node.js. No separate Python or CBRF CLI is required.
2. Download a 2.0-capable Workbench ZIP from [GitHub Releases](https://github.com/Cardboard-Rockets/CBRF/releases) and extract it. In Workbench, choose **Scripting → Install Plugin/Module File**, select `cbrf_grt.py`, and restart Workbench.
3. Open **Tools → Utilities → CBRF Import** or **CBRF Export**. Import uses the schema in the file; export uses the database named in the form. Click **Export** before choosing the destination file.

## Before importing

Start in a test schema. Only import SQL definitions you trust. Review the objects, dependencies, `DEFINER` and `SQL SECURITY` in the plan. CBRF does not create schemas or user accounts or grant privileges. Remote MySQL connections require verified TLS; plaintext is an explicit loopback-only option. Connection profiles do not store passwords.

Row changes use a transaction. Table and object creation does not roll back with the rows. New triggers in a 2.0 snapshot are installed after the rows commit. If the operation is interrupted or partially completes, check the report and the actual database before attempting to resume.

[2.0 guide](docs/using-cbrf-2.md) · [Compatibility and test coverage](docs/compatibility.md) · [1.0 grammar](docs/specification/document-grammar.ebnf) · [2.0 grammar](docs/specification/document-grammar-v2.ebnf) · [2.0 object profile](docs/specification/object-profile-v2.md) · [MIT license](LICENSE)
