import { spawnSync } from "node:child_process";
import process from "node:process";
import {
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
  readFile,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RecordSpool } from "../packages/core/dist/spool.js";

const roots = [];
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});
async function root() {
  const path = await mkdtemp(join(tmpdir(), "CBRF spool тест "));
  roots.push(path);
  return path;
}
const position = { line: 1, column: 1, byteOffset: 0 };
const span = { start: position, end: position };
function record(ordinal, value = '😀\n\u0000\\"9223372036854775807') {
  return {
    ordinal,
    selection: {
      id: 2,
      table: "users",
      columns: ["value"],
      mode: "skip",
      span,
    },
    values: [{ kind: "string", value, span }],
    span,
  };
}

describe("private record spool", () => {
  it("round-trips records, original order, selection and source positions through a Unicode path", async () => {
    const spool = await RecordSpool.create(await root());
    const expected = Array.from({ length: 20 }, (_, index) => record(index));
    for (const entry of expected) await spool.append(entry);
    expect(spool.count).toBe(20);
    expect(spool.bytes).toBe(
      (await stat(join(spool.directory, "records.jsonl"))).size,
    );
    expect(await Array.fromAsync(spool.records())).toEqual(expected);
    expect(await Array.fromAsync(spool.records())).toEqual(expected);
    await spool.dispose();
    await spool.dispose();
    expect(await readdir(roots[0])).toEqual([]);
  });
  it("preserves a record larger than the reader highWaterMark", async () => {
    const spool = await RecordSpool.create(await root());
    const entry = record(0, "😀".repeat(100_000));
    await spool.append(entry);
    expect(await Array.fromAsync(spool.records())).toEqual([entry]);
    await spool.dispose();
  });
  it("handles an empty successful result and blocks use after disposal", async () => {
    const spool = await RecordSpool.create(await root());
    expect(await Array.fromAsync(spool.records())).toEqual([]);
    await spool.dispose();
    await expect(spool.append(record(0))).rejects.toThrow("closed");
    await expect(Array.fromAsync(spool.records())).rejects.toThrow("closed");
  });
  it("requires bounded sequential writes and refuses disposal while busy", async () => {
    const spool = await RecordSpool.create(await root());
    const write = spool.append(record(0, "x".repeat(1_000_000)));
    await expect(spool.append(record(1))).rejects.toThrow("busy");
    await expect(spool.dispose()).rejects.toThrow("active");
    await write;
    await spool.dispose();
  });
  it("cancels before append and during sequential reading without claiming success", async () => {
    const spool = await RecordSpool.create(await root());
    const controller = new AbortController();
    controller.abort();
    await expect(
      spool.append(record(0), controller.signal),
    ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
    expect(spool.count).toBe(0);
    await spool.append(record(0));
    await spool.append(record(1));
    const reading = new AbortController();
    const records = spool.records(reading.signal);
    expect((await records.next()).value).toEqual(record(0));
    reading.abort();
    await expect(records.next()).rejects.toMatchObject({
      diagnostic: { code: "CANCELLED" },
    });
    await spool.dispose();
  });
  it("closes descriptors when the consumer stops early", async () => {
    const spool = await RecordSpool.create(await root());
    await spool.append(record(0));
    for await (const entry of spool.records()) {
      expect(entry.ordinal).toBe(0);
      break;
    }
    await spool.dispose();
  });
  it("isolates parallel operations and protects files with private POSIX modes", async () => {
    const parent = await root();
    const spools = await Promise.all([
      RecordSpool.create(parent),
      RecordSpool.create(parent),
    ]);
    expect(spools[0].directory).not.toBe(spools[1].directory);
    if (process.platform !== "win32") {
      expect((await stat(spools[0].directory)).mode & 0o777).toBe(0o700);
      expect(
        (await stat(join(spools[0].directory, "records.jsonl"))).mode & 0o777,
      ).toBe(0o600);
    }
    await Promise.all(spools.map((spool) => spool.dispose()));
  });
  it("reports failed storage creation and preserves unrelated files", async () => {
    const parent = await root();
    const file = join(parent, "user.txt");
    await writeFile(file, "private");
    await expect(RecordSpool.create(file)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("private");
  });
  it("does not recover active operations or arbitrary directories", async () => {
    const parent = await root();
    const spool = await RecordSpool.create(parent);
    expect(await RecordSpool.removeOrphan(parent)).toBe(false);
    expect(await RecordSpool.removeOrphan(spool.directory)).toBe(false);
    await writeFile(join(spool.directory, "unrelated.txt"), "keep");
    expect(await RecordSpool.removeOrphan(spool.directory)).toBe(false);
    await rm(join(spool.directory, "unrelated.txt"));
    await spool.dispose();
  });
  it("refuses a symlink during explicit recovery", async () => {
    if (process.platform === "win32") return;
    const parent = await root();
    const spool = await RecordSpool.create(parent);
    const link = join(parent, "cbrf-spool-link");
    await symlink(spool.directory, link);
    expect(await RecordSpool.removeOrphan(link)).toBe(false);
    await spool.dispose();
  });
});

it("reports corrupt internal storage without returning record content", async () => {
  const spool = await RecordSpool.create(await root());
  await spool.append(record(0));
  await writeFile(
    join(spool.directory, "records.jsonl"),
    "confidential invalid JSON\n",
  );
  await expect(Array.fromAsync(spool.records())).rejects.toThrow(
    "CBRF spool storage operation failed.",
  );
  await spool.dispose();
});

it("recovers a verified orphan after its creating process exits", async () => {
  const spool = await RecordSpool.create(await root());
  await spool.append(record(0));
  const child = spawnSync(
    process.execPath,
    ["-e", "process.stdout.write(String(process.pid))"],
    { encoding: "utf8" },
  );
  expect(child.status).toBe(0);
  const path = join(spool.directory, "owner.json");
  const marker = JSON.parse(await readFile(path, "utf8"));
  marker.pid = Number(child.stdout);
  await writeFile(path, JSON.stringify(marker));
  // Close the live descriptor before simulating recovery of a dead writer.
  // dispose cannot be used here because it would remove the fixture itself.
  const directory = spool.directory;
  const snapshot = await readFile(join(directory, "records.jsonl"));
  await spool.dispose();
  const recoveredRoot = await root();
  const orphan = await mkdtemp(join(recoveredRoot, "cbrf-spool-"));
  await writeFile(join(orphan, "owner.json"), JSON.stringify(marker));
  await writeFile(join(orphan, "records.jsonl"), snapshot);
  expect(await RecordSpool.removeOrphan(orphan)).toBe(true);
  expect(await readdir(recoveredRoot)).toEqual([]);
});
