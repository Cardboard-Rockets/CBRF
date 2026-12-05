import { createReadStream } from "node:fs";
import {
  chmod,
  lstat,
  mkdtemp,
  open,
  readdir,
  readFile,
  rmdir,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { CbrfError, pointSpan } from "./model.js";
import type { RecordEntry } from "./model.js";

const markerName = "owner.json";
const dataName = "records.jsonl";

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw new CbrfError(
      "CANCELLED",
      pointSpan({ line: 1, column: 1, byteOffset: 0 }),
    );
}

function storageError(cause: unknown): Error {
  return new Error("CBRF spool storage operation failed.", { cause });
}

/** Private JSONL storage. Callers await each append, then consume records, then dispose. */
export class RecordSpool {
  readonly directory: string;
  #file: FileHandle;
  #bytes = 0;
  #count = 0;
  #writing = false;
  #disposed = false;
  #readers = new Set<ReturnType<typeof createReadStream>>();
  #disposal: Promise<void> | undefined;

  private constructor(directory: string, file: FileHandle) {
    this.directory = directory;
    this.#file = file;
  }

  get bytes(): number {
    return this.#bytes;
  }
  get count(): number {
    return this.#count;
  }

  static async create(tempRoot = tmpdir()): Promise<RecordSpool> {
    const directory = await mkdtemp(join(tempRoot, "cbrf-spool-"));
    let file: FileHandle | undefined;
    try {
      await chmod(directory, 0o700);
      const marker = await open(join(directory, markerName), "wx", 0o600);
      try {
        await marker.writeFile(
          JSON.stringify({
            format: "CBRF-spool-1",
            pid: process.pid,
            token: randomUUID(),
          }),
        );
      } finally {
        await marker.close();
      }
      file = await open(join(directory, dataName), "wx+", 0o600);
      return new RecordSpool(directory, file);
    } catch (error) {
      await file?.close();
      await RecordSpool.#remove(directory);
      throw storageError(error);
    }
  }

  async append(record: RecordEntry, signal?: AbortSignal): Promise<void> {
    cancelled(signal);
    if (this.#disposed || this.#writing || this.#readers.size > 0) {
      throw new Error(
        "CBRF spool is closed or busy. Await each append before starting another operation.",
      );
    }
    this.#writing = true;
    const offset = this.#bytes;
    try {
      const buffer = Buffer.from(JSON.stringify(record) + "\n", "utf8");
      let written = 0;
      while (written < buffer.length) {
        cancelled(signal);
        const result = await this.#file.write(
          buffer,
          written,
          buffer.length - written,
          offset + written,
        );
        if (result.bytesWritten === 0)
          throw new Error("Spool write made no progress.");
        written += result.bytesWritten;
      }
      cancelled(signal);
      this.#bytes += buffer.length;
      this.#count += 1;
    } catch (error) {
      await this.#file.truncate(offset);
      if (error instanceof CbrfError) throw error;
      throw storageError(error);
    } finally {
      this.#writing = false;
    }
  }

  async *records(signal?: AbortSignal): AsyncGenerator<RecordEntry> {
    cancelled(signal);
    if (this.#disposed || this.#writing)
      throw new Error("CBRF spool is closed or busy.");
    if (this.#bytes === 0) return;
    const stream = createReadStream(join(this.directory, dataName), {
      start: 0,
      end: this.#bytes - 1,
      highWaterMark: 64 * 1024,
      ...(signal ? { signal } : {}),
    });
    this.#readers.add(stream);
    const decoder = new StringDecoder("utf8");
    let fragments: string[] = [];
    try {
      for await (const chunk of stream) {
        cancelled(signal);
        const text = decoder.write(chunk as Buffer);
        let start = 0;
        let end = text.indexOf("\n", start);
        while (end !== -1) {
          cancelled(signal);
          fragments.push(text.slice(start, end));
          const line = fragments.join("");
          fragments = [];
          yield JSON.parse(line) as RecordEntry;
          start = end + 1;
          end = text.indexOf("\n", start);
        }
        if (start < text.length) fragments.push(text.slice(start));
      }
      const tail = decoder.end();
      if (tail || fragments.length) throw new Error("Incomplete spool record.");
    } catch (error) {
      cancelled(signal);
      if (error instanceof CbrfError) throw error;
      // JSON parse errors can embed record data in their text.
      throw storageError(
        error instanceof SyntaxError
          ? new Error("Invalid private spool record.")
          : error,
      );
    } finally {
      stream.destroy();
      // On Windows the descriptor must close before dispose can unlink the file.
      if (!stream.closed)
        await new Promise<void>((resolve) => stream.once("close", resolve));
      this.#readers.delete(stream);
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposal) return this.#disposal;
    if (this.#writing || this.#readers.size > 0)
      throw new Error("Finish active spool operations before disposal.");
    this.#disposed = true;
    this.#disposal = (async () => {
      await this.#file.close();
      await RecordSpool.#remove(this.directory);
    })().catch((error: unknown) => {
      this.#disposal = undefined;
      throw storageError(error);
    });
    return this.#disposal;
  }

  static async #remove(directory: string): Promise<void> {
    for (const name of [dataName, markerName]) {
      await unlink(join(directory, name)).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        },
      );
    }
    await rmdir(directory);
  }

  /** Explicit crash recovery, only for a verified private directory whose process is gone. */
  static async removeOrphan(directory: string): Promise<boolean> {
    if (!basename(directory).startsWith("cbrf-spool-")) return false;
    const directoryInfo = await lstat(directory);
    if (!directoryInfo.isDirectory() || directoryInfo.isSymbolicLink())
      return false;
    if (process.getuid && directoryInfo.uid !== process.getuid()) return false;
    const names = await readdir(directory);
    if (names.some((name) => name !== markerName && name !== dataName))
      return false;
    const markerInfo = await lstat(join(directory, markerName));
    if (
      !markerInfo.isFile() ||
      markerInfo.isSymbolicLink() ||
      markerInfo.size > 1024
    )
      return false;
    const marker: unknown = JSON.parse(
      await readFile(join(directory, markerName), "utf8"),
    );
    if (
      !marker ||
      typeof marker !== "object" ||
      !("format" in marker) ||
      marker.format !== "CBRF-spool-1" ||
      !("pid" in marker) ||
      !Number.isSafeInteger(marker.pid) ||
      typeof marker.pid !== "number" ||
      marker.pid <= 0 ||
      !("token" in marker) ||
      typeof marker.token !== "string" ||
      !/^[0-9a-f-]{36}$/.test(marker.token)
    )
      return false;
    try {
      process.kill(marker.pid, 0);
      return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false;
    }
    const dataInfo = await lstat(join(directory, dataName));
    if (!dataInfo.isFile() || dataInfo.isSymbolicLink()) return false;
    await RecordSpool.#remove(directory);
    return true;
  }
}
