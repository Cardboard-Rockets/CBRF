import { DatabaseSync } from "node:sqlite";
import { mkdtemp, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { CbrfError, pointSpan, type RecordEntry } from "./model.js";
const origin = pointSpan({ line: 1, column: 1, byteOffset: 0 });
export function checkDependencyAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CbrfError("CANCELLED", origin, "semantic");
}
/** Private, bounded-cache SQLite graph. Only this object's owned directory is removed. */
export class DependencyDisk {
  readonly directory: string;
  readonly db: DatabaseSync;
  #closed = false;
  #appended = 0;
  #edges = 0;
  #checkpoint(): void {
    this.db.exec("COMMIT; BEGIN");
  }
  private constructor(directory: string, db: DatabaseSync) {
    this.directory = directory;
    this.db = db;
  }
  static async create(root = tmpdir()): Promise<DependencyDisk> {
    const directory = await mkdtemp(join(root, "cbrf-dependency-"));
    let db: DatabaseSync | undefined;
    try {
      await chmod(directory, 0o700);
      db = new DatabaseSync(join(directory, "graph.sqlite"));
      db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=OFF; PRAGMA cache_size=-2048; PRAGMA temp_store=FILE; PRAGMA cache_spill=ON;
        CREATE TABLE records(id INTEGER PRIMARY KEY, body TEXT NOT NULL, degree INTEGER NOT NULL DEFAULT 0, emitted INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE keys(table_name TEXT NOT NULL, columns_key TEXT NOT NULL, token TEXT NOT NULL, row_id INTEGER NOT NULL);
        CREATE INDEX key_lookup ON keys(table_name,columns_key,token,row_id);
        CREATE TABLE unknown_keys(table_name TEXT NOT NULL, columns_key TEXT NOT NULL, row_id INTEGER NOT NULL);
        CREATE INDEX unknown_lookup ON unknown_keys(table_name,columns_key);
        CREATE TABLE edges(parent INTEGER NOT NULL, child INTEGER NOT NULL, PRIMARY KEY(parent,child));
        CREATE INDEX child_edges ON edges(child,parent);
        CREATE TABLE ready(id INTEGER PRIMARY KEY);
        CREATE TABLE ordering(position INTEGER PRIMARY KEY, row_id INTEGER NOT NULL);
        CREATE TABLE walk(id INTEGER PRIMARY KEY, position INTEGER NOT NULL);
        BEGIN;`);
      return new DependencyDisk(directory, db);
    } catch (error) {
      db?.close();
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  append(record: RecordEntry): void {
    if (++this.#appended % 256 === 0) this.#checkpoint();
    this.db
      .prepare("INSERT INTO records(id,body) VALUES(?,?)")
      .run(record.ordinal, JSON.stringify(record));
  }
  edge(parent: number, child: number): void {
    if (parent === child) return;
    if (++this.#edges % 256 === 0) this.#checkpoint();
    const r = this.db
      .prepare("INSERT OR IGNORE INTO edges VALUES(?,?)")
      .run(parent, child);
    if (r.changes)
      this.db
        .prepare("UPDATE records SET degree=degree+1 WHERE id=?")
        .run(child);
  }
  async sort(signal?: AbortSignal): Promise<number[] | undefined> {
    this.#checkpoint();
    this.db.exec("INSERT INTO ready SELECT id FROM records WHERE degree=0");
    let position = 0;
    while (true) {
      checkDependencyAbort(signal);
      const row = this.db
        .prepare("SELECT id FROM ready ORDER BY id LIMIT 1")
        .get();
      if (!row) break;
      const id = Number(row.id);
      this.db.prepare("DELETE FROM ready WHERE id=?").run(id);
      this.db.prepare("INSERT INTO ordering VALUES(?,?)").run(position++, id);
      this.db.prepare("UPDATE records SET emitted=1 WHERE id=?").run(id);
      let processedEdges = 0;
      for (const edge of this.db
        .prepare("SELECT child FROM edges WHERE parent=?")
        .iterate(id)) {
        if (++processedEdges % 256 === 0) {
          await setImmediate();
          checkDependencyAbort(signal);
        }
        const child = Number(edge.child);
        this.db
          .prepare("UPDATE records SET degree=degree-1 WHERE id=?")
          .run(child);
        this.db
          .prepare(
            "INSERT OR IGNORE INTO ready SELECT id FROM records WHERE id=? AND degree=0",
          )
          .run(child);
      }
      if (position % 256 === 0) {
        this.#checkpoint();
        await setImmediate();
      }
    }
    let row = this.db
      .prepare("SELECT id FROM records WHERE emitted=0 ORDER BY id LIMIT 1")
      .get();
    if (!row) {
      this.#checkpoint();
      return undefined;
    }
    this.db.exec("DELETE FROM walk");
    // Following an un-emitted predecessor reaches a genuine cycle. Store the walk on disk.
    let step = 0;
    while (row) {
      checkDependencyAbort(signal);
      const id: number = Number(row.id);
      const seen = this.db
        .prepare("SELECT position FROM walk WHERE id=?")
        .get(id);
      if (seen) {
        // Diagnostics are intentionally bounded; full graph stays on disk.
        const chain = this.db
          .prepare(
            "SELECT id FROM walk WHERE position>=? ORDER BY position LIMIT 64",
          )
          .all(Number(seen.position))
          .map((x) => Number(x.id));
        if (step - Number(seen.position) <= 64) chain.push(id);
        this.#checkpoint();
        return chain;
      }
      this.db.prepare("INSERT INTO walk VALUES(?,?)").run(id, step++);
      row = this.db
        .prepare(
          "SELECT e.parent AS id FROM edges e JOIN records r ON r.id=e.parent WHERE e.child=? AND r.emitted=0 ORDER BY e.parent LIMIT 1",
        )
        .get(id);
      if (step % 256 === 0) {
        this.#checkpoint();
        await setImmediate();
      }
    }
    throw new Error("Invalid private dependency graph");
  }
  async *records(signal?: AbortSignal): AsyncGenerator<RecordEntry> {
    let count = 0;
    for (const row of this.db
      .prepare(
        "SELECT r.body FROM ordering o JOIN records r ON r.id=o.row_id ORDER BY o.position",
      )
      .iterate()) {
      if (++count % 256 === 0) await setImmediate();
      checkDependencyAbort(signal);
      yield JSON.parse(String(row.body)) as RecordEntry;
    }
  }
  async dispose(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();
    await rm(this.directory, { recursive: true, force: true });
  }
}
