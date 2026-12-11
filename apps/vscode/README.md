# CBRF for VS Code

Validate `.cbrf` files and transfer supported tables, rows and SQL objects between Oracle MySQL 8.0, 8.4 and 9.x. Requires desktop VS Code 1.149.0 or later in the 1.x line. No separate CLI or Workbench plugin is required.

## Quick start

1. Download a VSIX from [GitHub Releases](https://github.com/Cardboard-Rockets/CBRF/releases) and choose **Extensions: Install from VSIX…** in the Command Palette.
2. Open a local `.cbrf` file for highlighting, snippets and diagnostics. Choose **CBRF: Open Import / Export Beside** for the tools panel. You can also use **Reopen Editor With… → CBRF Import / Export**.
3. Choose a connection profile or use **…** in the profile selector to create one. Enter the password in the panel and select **Connect**. The workspace must be trusted for MySQL operations.
4. Choose the source database only for **Export**. **Import** and **Dry Run** take the existing target schema from the first line of the saved file.
5. The operations menu contains **Validate file**, **Preview import (dry run)** and **Save last report**. **CBRF: Validate File** also checks a file without connecting to MySQL.

A 2.0-capable build reads both 1.0 and 2.0. Export defaults to 1.0. Choose 2.0 and a mode that includes structure to export views, stored procedures, stored functions or triggers. When a selection leaves out dependencies, review whether to include them or proceed without them. A cancellation or failure before publication does not replace an existing destination file.

**Dry Run** does not write to MySQL. Before confirming **Import**, check the database, objects, dependencies, `DEFINER` and `SQL SECURITY`. Import SQL definitions only from files you trust. Newly created tables and objects may remain after a row rollback. If the rows committed but trigger installation did not finish, do not replay the rows. If MySQL did not confirm the commit, verify the database before retrying.

Verified TLS is the default. Plaintext is available only through the explicit loopback option. Passwords and key contents are not stored in profiles.

[2.0 guide](https://github.com/Cardboard-Rockets/CBRF/blob/main/docs/using-cbrf-2.md) · [Compatibility](https://github.com/Cardboard-Rockets/CBRF/blob/main/docs/compatibility.md)
