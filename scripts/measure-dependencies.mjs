import { DependencyDisk } from "../packages/core/dist/disk-graph.js";
import process from "node:process";
import console from "node:console";
import { performance } from "node:perf_hooks";
import { stat } from "node:fs/promises";
import { join } from "node:path";
const count = Number(process.argv[2] ?? 1000);
if (!Number.isSafeInteger(count) || count < 1)
  throw new Error("Provide a positive record count");
const span = {
  start: { line: 1, column: 1, byteOffset: 0 },
  end: { line: 1, column: 1, byteOffset: 0 },
};
const baseline = process.memoryUsage().rss;
let peak = baseline;
const start = performance.now();
const disk = await DependencyDisk.create();
try {
  for (let id = 0; id < count; id++) {
    disk.append({
      ordinal: id,
      selection: {
        id: 0,
        table: "synthetic",
        columns: [],
        mode: "strict",
        span,
      },
      values: [],
      span,
    });
    if (id) disk.edge(id, id - 1);
    if (id % 256 === 0) peak = Math.max(peak, process.memoryUsage().rss);
  }
  const cycle = await disk.sort();
  if (cycle) throw new Error("Unexpected cycle");
  let emitted = 0;
  for await (const row of disk.records()) {
    if (row.ordinal !== count - 1 - emitted++)
      throw new Error("Incorrect order");
    if (emitted % 256 === 0) peak = Math.max(peak, process.memoryUsage().rss);
  }
  peak = Math.max(peak, process.memoryUsage().rss);
  console.log(
    JSON.stringify({
      records: count,
      edges: count - 1,
      emitted,
      elapsedMs: Math.round(performance.now() - start),
      peakRssBytes: peak,
      rssGrowthBytes: peak - baseline,
      diskBytes: (await stat(join(disk.directory, "graph.sqlite"))).size,
    }),
  );
} finally {
  await disk.dispose();
}
