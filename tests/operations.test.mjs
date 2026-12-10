import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  FileOperationJournal,
  formatOperationReport,
  runOperation,
  writeOperationLog,
} from "../packages/core/dist/index.js";

it("maps offline validation to a timed report and serializes only safe UTF-8 fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-run-report-"));
  try {
    const file = join(dir, "проверка.cbrf");
    const log = join(dir, "readable.log");
    const progress = [];
    await writeFile(
      file,
      'fixture_db\n@t\n|label VARCHAR(100)\n---\n|t|\n|label\n---\n!"private-row-sentinel"\n---\n',
    );
    const report = await runOperation(
      { operation: "validate", file },
      { onProgress: (event) => progress.push(event) },
    );
    expect(report).toMatchObject({
      operation: "validate",
      status: "needs-server",
      database: "fixture_db",
      file: "проверка.cbrf",
      version: "1.0",
      transaction: "not-started",
      counts: { validated: 1 },
    });
    expect(progress.map((entry) => entry.phase)).toEqual([
      "validating",
      "complete",
    ]);
    expect(progress[1].canCancel).toBe(false);
    expect(formatOperationReport(report, "ru")).not.toContain(
      "private-row-sentinel",
    );
    await writeOperationLog(log, report, { locale: "ru" });
    const text = await readFile(log, "utf8");
    expect(text).toContain("База данных: fixture_db");
    expect(text).not.toContain(dir);
    expect(text).not.toContain("private-row-sentinel");
    await expect(writeOperationLog(log, report)).rejects.toMatchObject({
      diagnostic: { code: "EXPORT_DESTINATION_EXISTS" },
    });
    expect(await readFile(log, "utf8")).toBe(text);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("requires explicit confirmation before connecting for import", async () => {
  const report = await runOperation({
    operation: "import",
    file: "unused.cbrf",
    connection: {
      database: "fixture_db",
      user: "private-user",
      password: "private-password",
      host: "no-connection.invalid",
    },
  });
  expect(report.status).toBe("needs-confirmation");
  expect(report.transaction).toBe("not-started");
  const text = formatOperationReport(report);
  expect(text).not.toContain("private-");
  expect(text).not.toContain("no-connection");
});

it("distinguishes interrupted work from an unknown COMMIT outcome on restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-operation-journal-"));
  const journal = new FileOperationJournal(dir);
  const startedAt = "2026-01-02T03:04:05.000Z";
  const unfinished = [
    { id: randomUUID(), operation: "validate", phase: "running" },
    { id: randomUUID(), operation: "import", phase: "write-pending" },
    { id: randomUUID(), operation: "import", phase: "commit-pending" },
    {
      id: randomUUID(),
      operation: "import",
      phase: "post-commit-triggers-pending",
    },
    { id: randomUUID(), operation: "export", phase: "publish-pending" },
    { id: randomUUID(), operation: "export", phase: "finished" },
  ];
  try {
    for (const entry of unfinished)
      await journal.write({
        ...entry,
        startedAt,
        password: "ignored-extra-field",
      });
    await writeFile(join(dir, "unrelated.json"), '{"ignore":"me"}');
    expect(
      (await journal.interrupted()).map((entry) => entry.status).sort(),
    ).toEqual([
      "commit-outcome-unknown",
      "database-check-required",
      "destination-check-required",
      "interrupted",
      "rows-committed-triggers-check-required",
    ]);
    const files = await readdir(dir);
    expect(files).toHaveLength(7);
    for (const name of files)
      expect(await readFile(join(dir, name), "utf8")).not.toContain(
        "ignored-extra-field",
      );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("reports 2.0 validation without returning SQL body literals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cbrf-run-v2-report-"));
  try {
    const file = join(dir, "validate.cbrf");
    await writeFile(
      file,
      "fixture_db\n%CBRF 2.0\nview@v_report\n|AS SELECT 'private-body-token' AS value\n---\n",
    );
    const report = await runOperation({ operation: "validate", file });
    expect(report.version).toBe("2.0");
    expect(report.status).toBe("needs-server");
    expect(formatOperationReport(report, "ru")).not.toContain(
      "private-body-token",
    );
    expect(
      formatOperationReport(
        {
          ...report,
          plannedObjects: [
            {
              kind: "view",
              name: "v_report",
              status: "missing",
              dependencies: ["table:t"],
            },
          ],
          exportedObjects: [{ kind: "view", name: "v_report" }],
          warnings: ["CBRF_V2_ROWS_COMMITTED_TRIGGERS_INCOMPLETE"],
        },
        "ru",
      ),
    ).toContain("view:v_report (будет создан) → table:t");
    const text = formatOperationReport(
      {
        ...report,
        exportedObjects: [{ kind: "view", name: "v_report" }],
        warnings: ["CBRF_V2_ROWS_COMMITTED_TRIGGERS_INCOMPLETE"],
      },
      "en",
    );
    expect(text).toContain("Exported SQL objects: view:v_report");
    expect(text).toContain("Rows were committed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("rejects malformed or unexposed SQL object policy before opening a database", async () => {
  const connection = {
    database: "unused",
    user: "private-name",
    password: "private-password",
    host: "no-connection.invalid",
  };
  for (const sqlObjectPolicy of [
    { allowExistingTriggers: "true" },
    { definer: "unsafe mode" },
    { allowForeignDefiner: true },
    null,
  ]) {
    const report = await runOperation({
      operation: "dry-run",
      file: "unused.cbrf",
      connection,
      sqlObjectPolicy,
    });
    expect(report.status).toBe("failed");
    expect(report.diagnostics[0].code).toBe("CBRF_V2_POLICY_INVALID");
    expect(report.transaction).toBe("not-started");
    expect(formatOperationReport(report)).not.toContain("private-password");
  }
});
