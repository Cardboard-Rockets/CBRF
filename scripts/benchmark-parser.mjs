import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { setInterval, clearInterval } from "node:timers";
import process from "node:process";
import console from "node:console";
import { parseDocument } from "../packages/core/dist/index.js";

const count = Number(process.argv[2] ?? 100000);
const width = Number(process.argv[3] ?? 32);
const metadataCount = Number(process.argv[4] ?? 1);
const consumerDelayMs = Number(process.argv[5] ?? 0);
if (
  ![count, width, metadataCount, consumerDelayMs].every(
    (value) => Number.isSafeInteger(value) && value >= 0,
  ) ||
  (count > 0 && metadataCount === 0)
) {
  throw new Error(
    "Expected nonnegative integers count, width, metadataCount and consumerDelayMs; records require a selection",
  );
}
const record = Buffer.from('!"' + "x".repeat(width) + '"\n---\n');
let bytes = 0;
let maximumInputChunkBytes = 0;
async function* input() {
  const header = Buffer.from("db\n");
  bytes += header.length;
  maximumInputChunkBytes = header.length;
  yield header;
  for (let index = 0; index < metadataCount; index++) {
    const selection = Buffer.from("|t|\n|v\n---\n");
    bytes += selection.length;
    maximumInputChunkBytes = Math.max(maximumInputChunkBytes, selection.length);
    yield selection;
  }
  for (let index = 0; index < count; index++) {
    bytes += record.length;
    maximumInputChunkBytes = Math.max(maximumInputChunkBytes, record.length);
    yield record;
  }
}
const initial = process.memoryUsage();
let heapPeakSampled = initial.heapUsed;
const sampleMemory = () => {
  heapPeakSampled = Math.max(heapPeakSampled, process.memoryUsage().heapUsed);
};
const samplingIntervalMs = 10;
const sampling = setInterval(sampleMemory, samplingIntervalMs);
const start = performance.now();
try {
  const document = await parseDocument(Readable.from(input()));
  try {
    const elapsed = performance.now() - start;
    sampleMemory();
    let consumerRecords = 0;
    let consumerReadMs = 0;
    if (consumerDelayMs > 0) {
      const consumerStart = performance.now();
      for await (const entry of document.spool.records()) {
        if (entry.ordinal !== consumerRecords) {
          throw new Error("Spool record order changed during benchmark");
        }
        consumerRecords++;
        await delay(consumerDelayMs);
      }
      consumerReadMs = performance.now() - consumerStart;
    }
    sampleMemory();
    console.log(
      JSON.stringify({
        status: "success",
        bytes,
        records: document.spool.count,
        metadataCount: document.selections.length,
        width,
        maximumInputChunkBytes,
        elapsedMs: elapsed,
        bytesPerSecond: bytes / (elapsed / 1000),
        consumerDelayMs,
        consumerRecords,
        consumerReadMs,
        rssInitial: initial.rss,
        maxRSS: process.resourceUsage().maxRSS * 1024,
        heapInitial: initial.heapUsed,
        heapUsed: process.memoryUsage().heapUsed,
        heapPeakSampled,
        samplingIntervalMs,
        spoolBytes: document.spool.bytes,
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        nodeFlags: process.execArgv,
      }),
    );
  } finally {
    await document.dispose();
  }
} finally {
  clearInterval(sampling);
}
