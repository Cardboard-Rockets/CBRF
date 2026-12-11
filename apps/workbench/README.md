# CBRF for classic MySQL Workbench 8.0

The plugin adds **CBRF Import** and **CBRF Export** under **Tools → Utilities**. Launch from a SQL Editor to prefill the host, port and user of an open TCP connection; export can also prefill the default schema. The **(manual connection)** entries work without an open editor. The plugin does not read Workbench or Keychain passwords or reuse Workbench SSH tunnels and sockets.

## Install

1. Install **[Node.js 24 LTS or later](https://nodejs.org/en/download)**. Workbench must be able to find it outside your interactive shell. No separate Python or CBRF CLI is required.
2. Extract a Workbench ZIP from [GitHub Releases](https://github.com/Cardboard-Rockets/CBRF/releases). Choose a 2.0-capable build for 2.0 files.
3. In classic **MySQL Workbench 8.0**, choose **Scripting → Install Plugin/Module File**, select `cbrf_grt.py`, and restart Workbench.

## Export and import

In **CBRF Export**, enter the database or use **List databases…**. Format 1.0 is selected by default. Choose **CBRF 2.0** and a mode that includes structure to select views, triggers, stored procedures or stored functions. Review any missing dependencies before including or excluding them. **Data only** does not include SQL objects or table DDL. Select **Export** before choosing the directory and filename.

In **CBRF Import**, open a `.cbrf` file and run **Dry Run**. The first line names the existing target schema. Check the planned rows, objects and dependencies before confirming import. The default 2.0 policy preserves the file's `DEFINER` and blocks import if affected existing triggers could run. Only opt in to an execution-account change or existing-trigger behavior after reviewing the plan.

Import SQL definitions only from trusted files. New tables and SQL objects can remain after a row rollback. If rows committed but trigger installation did not finish, check the reported results and the database before resuming; do not simply replay the rows.

Passwords are not saved and are passed to the bundled engine over standard input, not as command-line arguments. Remote connections require verified TLS; **Local plaintext only** is limited to loopback.

## Build from source

```sh
npm ci
npm run build:workbench
```

Install the generated `apps/workbench/dist/cbrf_grt.py`, not the source template. To uninstall, delete the installed user module from Workbench's `modules` directory and restart it.

The packaged bridge is checked on Ubuntu, macOS and Windows. Native dialog tests for the 2.0 build were run in Workbench 8.0.47 on Ubuntu; that does not verify the current native dialogs on Windows and macOS. Workbench 26.x uses a different plugin API and is not supported.

[2.0 guide](https://github.com/Cardboard-Rockets/CBRF/blob/main/docs/using-cbrf-2.md) · [Compatibility](https://github.com/Cardboard-Rockets/CBRF/blob/main/docs/compatibility.md)
