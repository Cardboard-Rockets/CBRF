import { describe, it, expect } from "vitest";
import { parseBytes } from "../packages/core/dist/parser.js";
import { analyzeDependencies } from "../packages/core/dist/dependency.js";
import { DependencyDisk } from "../packages/core/dist/disk-graph.js";
import { access } from "node:fs/promises";
const pos = {
  start: { line: 1, column: 1, byteOffset: 0 },
  end: { line: 1, column: 1, byteOffset: 0 },
};
// Test resolver models INT tuples only. Actual collation/type semantics use real MySQL integration.
function resolver(existing = false) {
  return {
    table: async () => undefined,
    dependencyKey: async (_t, _c, values) =>
      JSON.stringify(
        values.map((v) => (v === null ? null : BigInt(v).toString())),
      ),
    parentExists: async () => existing,
  };
}
const parent = "@p\n|id INT PRIMARY KEY\n---\n";
const child =
  "@c\n|id INT PRIMARY KEY\n|pid INT\n|FOREIGN KEY (pid) REFERENCES p (id)\n---\n";
const row = (table, columns, values) =>
  `|${table}|\n${columns.map((c) => "|" + c).join("\n")}\n---\n${values.map((v) => "!" + (v === "NULL" || v === "DEFAULT" ? v : '"' + v + '"')).join("\n")}\n---\n`;
async function analyze(body, check, r = resolver()) {
  const doc = await parseBytes("db\n" + body);
  let result;
  try {
    result = await analyzeDependencies(doc, r);
    await check(result);
  } finally {
    await result?.dispose();
    await doc.dispose();
  }
}
describe("dependency graphs", () => {
  it("orders table creation and records; retains record spans and modes", async () =>
    analyze(
      child +
        parent +
        row("c", ["id", "pid"], ["1", "7"]) +
        row("p", ["id"], ["7"]),
      async (result) => {
        expect(result.status).toBe("ready");
        expect(result.createOrder).toEqual(["p", "c"]);
        const records = [];
        for await (const r of result.records()) records.push(r);
        expect(records.map((r) => r.ordinal)).toEqual([1, 0]);
        expect(records[1].selection.mode).toBe("strict");
        expect(records[1].span.start.line).toBeGreaterThan(1);
      },
    ));
  it("retains the source order of independent rows", async () =>
    analyze(
      parent + row("p", ["id"], ["3"]) + row("p", ["id"], ["1"]),
      async (result) => {
        const ids = [];
        for await (const r of result.records()) ids.push(r.ordinal);
        expect(ids).toEqual([0, 1]);
      },
    ));
  it("sorts self references and permits self-parent rows", async () =>
    analyze(
      "@p\n|id INT PRIMARY KEY\n|pid INT\n|FOREIGN KEY (pid) REFERENCES p (id)\n---\n" +
        row("p", ["id", "pid"], ["2", "1"]) +
        row("p", ["id", "pid"], ["1", "1"]),
      async (r) => {
        expect(r.status).toBe("ready");
        const ids = [];
        for await (const x of r.records()) ids.push(x.ordinal);
        expect(ids).toEqual([1, 0]);
      },
    ));
  it("ignores a NULL component of a foreign key", async () =>
    analyze(child + parent + row("c", ["id", "pid"], ["1", "NULL"]), (r) =>
      expect(r.status).toBe("ready"),
    ));
  it("reports a missing parent distinctly", async () =>
    analyze(child + parent + row("c", ["id", "pid"], ["1", "7"]), (r) =>
      expect(r.diagnostics[0].code).toBe("MISSING_PARENT_RECORD"),
    ));
  it("reports unknown generated parent keys without claiming a cycle", async () =>
    analyze(
      "@p\n|id INT AUTO_INCREMENT PRIMARY KEY\n---\n" +
        child +
        row("p", ["id"], ["DEFAULT"]) +
        row("c", ["id", "pid"], ["1", "7"]),
      (r) => {
        expect(r.status).toBe("unresolved");
        expect(r.diagnostics[0].code).toBe("DEPENDENCY_VALUE_UNKNOWN");
      },
    ));
  it("does not require unreferenced generated values", async () =>
    analyze(
      "@p\n|id INT AUTO_INCREMENT PRIMARY KEY\n---\n" +
        row("p", ["id"], ["DEFAULT"]),
      (r) => expect(r.status).toBe("ready"),
    ));
  it("uses an unambiguous constant DEFAULT", async () =>
    analyze(
      parent +
        "@c\n|id INT\n|pid INT DEFAULT 7\n|FOREIGN KEY (pid) REFERENCES p (id)\n---\n" +
        row("c", ["id"], ["1"]) +
        row("p", ["id"], ["7"]),
      (r) => expect(r.status).toBe("ready"),
    ));
  it("detects an impossible table creation cycle", async () =>
    analyze(
      "@p\n|id INT PRIMARY KEY\n|FOREIGN KEY (id) REFERENCES c (id)\n---\n" +
        child,
      (r) => {
        expect(r.diagnostics[0].code).toBe("CIRCULAR_DEPENDENCY");
        expect(r.chain.map((x) => x.table)).toEqual(["p", "c", "p"]);
      },
    ));
  it("detects a row cycle with source positions", async () =>
    analyze(
      "@p\n|id INT PRIMARY KEY\n|pid INT\n|FOREIGN KEY (pid) REFERENCES p (id)\n---\n" +
        row("p", ["id", "pid"], ["1", "2"]) +
        row("p", ["id", "pid"], ["2", "1"]),
      (r) => {
        expect(r.diagnostics[0].code).toBe("CIRCULAR_DEPENDENCY");
        expect(r.chain).toHaveLength(3);
      },
    ));
  it("supports composite foreign keys", async () =>
    analyze(
      "@p\n|a INT\n|b INT\n|PRIMARY KEY (a,b)\n---\n@c\n|x INT\n|y INT\n|FOREIGN KEY (x,y) REFERENCES p (a,b)\n---\n" +
        row("c", ["x", "y"], ["1", "2"]) +
        row("p", ["a", "b"], ["1", "2"]),
      (r) => expect(r.status).toBe("ready"),
    ));
  it("cancels before allocating disk state", async () => {
    const doc = await parseBytes("db\n" + parent);
    try {
      const c = new AbortController();
      c.abort();
      await expect(
        analyzeDependencies(doc, resolver(), { signal: c.signal }),
      ).rejects.toMatchObject({ diagnostic: { code: "CANCELLED" } });
    } finally {
      await doc.dispose();
    }
  });
});
it("private disk graph sorts many nodes and cleans its directory", async () => {
  const disk = await DependencyDisk.create();
  try {
    for (let i = 0; i < 2000; i++) {
      disk.append({
        ordinal: i,
        selection: {
          id: 0,
          table: "p",
          columns: [],
          mode: "strict",
          span: pos,
        },
        values: [],
        span: pos,
      });
      if (i) disk.edge(i, i - 1);
    }
    expect(await disk.sort()).toBeUndefined();
    let next = 1999;
    for await (const r of disk.records()) expect(r.ordinal).toBe(next--);
    expect(next).toBe(-1);
  } finally {
    await disk.dispose();
  }
  await expect(access(disk.directory)).rejects.toThrow();
});

it("mixed-case table cycle uses case-sensitive identity", async () =>
  analyze(
    "@P\n|id INT PRIMARY KEY\n|FOREIGN KEY (id) REFERENCES C (id)\n---\n@C\n|id INT PRIMARY KEY\n|FOREIGN KEY (id) REFERENCES P (id)\n---\n",
    (r) => expect(r.diagnostics[0].code).toBe("CIRCULAR_DEPENDENCY"),
  ));
it("referenced skip parent is uncertain until duplicate analysis", async () =>
  analyze(
    parent +
      child +
      row("c", ["id", "pid"], ["1", "7"]) +
      row("p", ["id"], ["7"]).replace("|p|", "|p|?"),
    (r) => expect(r.status).toBe("unresolved"),
  ));
it("an expression DEFAULT needed for an FK remains unknown", async () =>
  analyze(
    parent +
      "@c\n|id INT\n|pid INT DEFAULT (1+2)\n|FOREIGN KEY (pid) REFERENCES p (id)\n---\n" +
      row("c", ["id"], ["1"]),
    (r) => expect(r.status).toBe("unresolved"),
  ));
it("cancellation while sorting frees private graph after dispose", async () => {
  const disk = await DependencyDisk.create();
  try {
    for (let id = 0; id < 600; id++)
      disk.append({
        ordinal: id,
        selection: {
          id: 0,
          table: "p",
          columns: [],
          mode: "strict",
          span: pos,
        },
        values: [],
        span: pos,
      });
    const c = new AbortController();
    const pending = disk.sort(c.signal);
    c.abort();
    await expect(pending).rejects.toMatchObject({
      diagnostic: { code: "CANCELLED" },
    });
  } finally {
    await disk.dispose();
  }
  await expect(access(disk.directory)).rejects.toThrow();
});
it("preserves exact non-UTF8 binary DEFAULT from metadata without double encoding", async () => {
  const column = (name, type, def = null) => ({
    COLUMN_NAME: name,
    COLUMN_TYPE: type,
    IS_NULLABLE: "YES",
    COLUMN_DEFAULT: def,
    EXTRA: "",
  });
  const metadata = {
    p: { name: "p", columns: [column("id", "VARBINARY(2)")], foreignKeys: [] },
    c: {
      name: "c",
      columns: [column("x", "INT"), column("pid", "VARBINARY(2)", "0xff00")],
      foreignKeys: [
        {
          CONSTRAINT_NAME: "fk",
          COLUMN_NAME: "pid",
          REFERENCED_TABLE_NAME: "p",
          REFERENCED_COLUMN_NAME: "id",
          UPDATE_RULE: "RESTRICT",
          DELETE_RULE: "RESTRICT",
        },
      ],
    },
  };
  const r = {
    table: async (name) => metadata[name],
    dependencyKey: async (_t, _c, values) => JSON.stringify(values),
    parentExists: async () => false,
  };
  await analyze(
    row("c", ["x"], ["1"]) + row("p", ["id"], ["/wA="]),
    async (result) => {
      expect(result.status).toBe("ready");
      const ids = [];
      for await (const record of result.records()) ids.push(record.ordinal);
      expect(ids).toEqual([1, 0]);
    },
    r,
  );
});
