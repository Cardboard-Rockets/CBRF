<p align="center"><img src="docs/assets/cbrf-logo.png" alt="CBRF" width="112"></p>

# CardBoard Rockets Format

**Database structure, in plain text.** Move selected MySQL tables, rows and SQL objects in a reviewable .cbrf file.

[Русский](README.ru.md) · [**Documentation / website**](https://cardboard-rockets.github.io/CBRF/en/) · [Releases](https://github.com/Cardboard-Rockets/CBRF/releases) · [Marketplace](https://marketplace.visualstudio.com/items?itemName=cardboard-rockets.cbrf)

![From one database to another](docs/assets/workflow-en.svg)

Export selected objects and rows to a UTF-8 file. Review it in your editor, validate it, and preview the planned import on the destination server before committing changes. Support is bounded by the implemented InnoDB and SQL object profiles. It is not a full server backup, SQL sandbox, or account migration tool.

## When CBRF helps

- Move selected related tables to a test environment with an existing same-named schema.
- Keep demonstration datasets alongside source code; a text diff shows what changed.
- Transfer structure only or rows only between compatible MySQL releases.

| Tool     | Purpose                                                                                     |
| -------- | ------------------------------------------------------------------------------------------- |
| CSV      | Flat tabular data interchange; schema is usually described separately                       |
| SQL dump | SQL script for server execution; a full dump solves a different problem                     |
| CBRF     | Declarative selected supported tables, rows and objects, with validation and an import plan |

## What changes in 2.0?

| Capability                      | Format 1.0 | Format 2.0 |
| ------------------------------- | ---------- | ---------- |
| Table structure                 | Yes        | Yes        |
| Rows                            | Yes        | Yes        |
| Views                           | —          | Yes        |
| Triggers                        | —          | Yes        |
| Stored procedures and functions | —          | Yes        |
| Default export                  | Yes        | Optional   |

A 2.0-capable build reads both formats. Without a directive, 1.0 applies. Export defaults to 1.0. To downgrade, export again in 1.0 without SQL objects; editing the directive is not a conversion.

## Anatomy of a file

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
!"Draft"
---
view@task_list
|%SQL_SECURITY "INVOKER"
|AS SELECT id, title FROM tasks
---
```

CBRF describes what to transfer, not a list of SQL commands to execute. The example creates a supported table, inserts one row and defines a view. The destination schema must already exist.

| Marker           | Meaning                 |
| ---------------- | ----------------------- |
| `demo_cbrf`      | Existing target schema  |
| `%CBRF 2.0`      | Explicit format version |
| `@tasks`         | Table definition        |
| `\|tasks\|`      | Table and column order  |
| `!"1"`           | One value per line      |
| `view@task_list` | View definition         |
| `---`            | End of block            |

The sample above illustrates syntax; the download includes all four SQL object types. [**Download example 2.0**](examples/tasks-v2.cbrf).

## Install CBRF

### Desktop VS Code

[**CBRF 2.0.1 — VSIX**](https://github.com/Cardboard-Rockets/CBRF/releases/download/v2.0.1/cbrf-2.0.1.vsix) · [Marketplace](https://marketplace.visualstudio.com/items?itemName=cardboard-rockets.cbrf)

1. Desktop VS Code 1.124 or later in the 1.x line.
2. Download the VSIX. In the Command Palette, run Extensions: Install from VSIX…
3. Open a .cbrf document and choose Open Import / Export Beside. Connect using a profile.

### Classic MySQL Workbench

[**CBRF 2.0.0 — Workbench ZIP**](https://github.com/Cardboard-Rockets/CBRF/releases/download/v2.0.0/CBRF-Workbench-2.0.0.zip) · [Node.js](https://nodejs.org/en/download) · [README Workbench](apps/workbench/README.md)

1. Install Node.js 24 LTS or later; restart Workbench.
2. Unzip the Workbench package. Choose Scripting → Install Plugin/Module File and select cbrf_grt.py.
3. Restart Workbench and use Tools → Utilities → CBRF Import or CBRF Export.

There is no standalone CBRF CLI or desktop application. The Workbench plugin does not need a separate Python installation.

## First import

1. Create the empty demo_cbrf schema on a test Oracle MySQL server.
2. Open the downloadable 2.0 example. Connect to the server using a trusted profile.
3. In VS Code, run Validate offline. In either VS Code or Workbench, then run Dry Run with the connection. Review dependencies, DEFINER and SQL SECURITY.
4. Confirm Import only if the plan is correct, then inspect the report and query the database.

Export modes: structure only, data only, or structure and data. SQL objects require format 2.0 with structure. For import, the file names the target schema.

### Duplicate-key modes

| Selection syntax | Behavior                                         |
| ---------------- | ------------------------------------------------ |
| `\|tasks\|`      | Strict: conflict stops import                    |
| `\|tasks\|?`     | Skip conflicting row                             |
| `\|tasks\|+`     | Update conflicting row according to format rules |

### Safety

Import only trusted SQL definitions. Rows use a transaction; DDL can remain after rollback. New triggers are installed after the rows commit. Verify partial or unknown outcomes before retrying. Remote connections require verified TLS; passwords are not stored in profiles.

## Compatibility

| Component              | Coverage                               |
| ---------------------- | -------------------------------------- |
| Oracle MySQL           | 8.0, 8.4, 9.0–9.7 (tested series)      |
| Cross-version transfer | 8.0 → 8.4; 8.4 → 9.7 verified          |
| Desktop VS Code        | 1.124+ in 1.x with CBRF 2.0.1          |
| Workbench              | Classic 8.0; Node.js 24+               |
| Outside scope          | MariaDB, MySQL / Workbench 26.x, forks |

See exact versions, OS coverage and limitations in [Full compatibility and test coverage](docs/compatibility.md).

## Reference

- [2.0 usage guide](docs/using-cbrf-2.md)
- [Full compatibility and test coverage](docs/compatibility.md)
- [Format reference](docs/specification/format-reference.md)
- [Document grammar 1.0](docs/specification/document-grammar.ebnf)
- [Document grammar 2.0](docs/specification/document-grammar-v2.ebnf)
- [SQL object profile](docs/specification/object-profile-v2.md)
- [DDL profile](docs/specification/ddl-profile.md)
- [Diagnostics](docs/specification/diagnostics.md)
- [MIT license](LICENSE)

Developed by CardBoard Rockets · MIT license
