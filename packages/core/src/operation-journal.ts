import { lstat, mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { publishTextFile } from "./atomic-text.js";

export type OperationKind = "validate" | "dry-run" | "import" | "export";
export type JournalPhase =
  | "running"
  | "write-pending"
  | "commit-pending"
  | "post-commit-triggers-pending"
  | "publish-pending"
  | "finished";
export interface OperationJournalEntry {
  id: string;
  operation: OperationKind;
  startedAt: string;
  phase: JournalPhase;
}
export interface InterruptedOperation {
  id: string;
  operation: OperationKind;
  startedAt: string;
  status:
    | "interrupted"
    | "database-check-required"
    | "commit-outcome-unknown"
    | "rows-committed-triggers-check-required"
    | "destination-check-required";
}
export interface OperationJournal {
  write(entry: OperationJournalEntry): Promise<void>;
}

const identifier = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const operations = new Set(["validate", "dry-run", "import", "export"]);
const phases = new Set([
  "running",
  "write-pending",
  "commit-pending",
  "post-commit-triggers-pending",
  "publish-pending",
  "finished",
]);

export class FileOperationJournal implements OperationJournal {
  constructor(private readonly directory: string) {}

  async write(entry: OperationJournalEntry): Promise<void> {
    if (
      !identifier.test(entry.id) ||
      !operations.has(entry.operation) ||
      !phases.has(entry.phase) ||
      !Number.isFinite(Date.parse(entry.startedAt))
    )
      throw new Error("Invalid operation journal entry");
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    // The journal never receives connection settings, output paths or row values.
    const { id, operation, startedAt, phase } = entry;
    await publishTextFile(
      join(this.directory, `${id}.json`),
      JSON.stringify({ id, operation, startedAt, phase }) + "\n",
      true,
    );
  }

  /** For the owning application on startup, not while another instance is active. */
  async interrupted(): Promise<InterruptedOperation[]> {
    const names = await readdir(this.directory).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
      },
    );
    const output: InterruptedOperation[] = [];
    for (const name of names) {
      const id = name.slice(0, -5);
      if (!name.endsWith(".json") || !identifier.test(id)) continue;
      const path = join(this.directory, name);
      try {
        const info = await lstat(path);
        if (!info.isFile() || info.size > 4096) continue;
        const entry = JSON.parse(
          await readFile(path, "utf8"),
        ) as OperationJournalEntry;
        if (
          entry.id !== id ||
          !operations.has(entry.operation) ||
          !phases.has(entry.phase) ||
          entry.phase === "finished" ||
          !Number.isFinite(Date.parse(entry.startedAt))
        )
          continue;
        output.push({
          id,
          operation: entry.operation,
          startedAt: entry.startedAt,
          status:
            entry.phase === "commit-pending"
              ? "commit-outcome-unknown"
              : entry.phase === "post-commit-triggers-pending"
                ? "rows-committed-triggers-check-required"
                : entry.phase === "publish-pending"
                  ? "destination-check-required"
                  : entry.phase === "write-pending"
                    ? "database-check-required"
                    : "interrupted",
        });
      } catch {
        // An unreadable or unrelated entry cannot trigger retries or mutation.
      }
    }
    return output.sort((left, right) =>
      left.startedAt.localeCompare(right.startedAt),
    );
  }
}
