import { createReadStream } from "node:fs";
import { CbrfError, pointSpan } from "./model.js";
import type { Position, SourceLine } from "./model.js";

/** Decodes only through the next requested line, retaining at most one line. */
export async function* readLines(
  source: AsyncIterable<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<SourceLine> {
  let position: Position = { line: 1, column: 1, byteOffset: 0 };
  let start = { ...position };
  let text = "";
  let pieces: string[] = [];
  let sequence: number[] = [];
  let sequenceStart = { ...position };
  let needed = 0;
  let cr: Position | undefined;
  const invalid = (at: Position): never => {
    throw new CbrfError("INVALID_ENCODING", pointSpan(at), "encoding");
  };
  const iterator = source[Symbol.asyncIterator]();
  try {
    while (true) {
      signal?.throwIfAborted();
      let abort: (() => void) | undefined;
      const cancelled = new Promise<never>((_, reject) => {
        if (signal) {
          abort = () => reject(signal.reason ?? new Error("CANCELLED"));
          signal.addEventListener("abort", abort, { once: true });
        }
      });
      let next: IteratorResult<Uint8Array>;
      try {
        next = await Promise.race([iterator.next(), cancelled]);
      } finally {
        if (abort) signal?.removeEventListener("abort", abort);
      }
      if (next.done) break;
      for (const byte of next.value) {
        signal?.throwIfAborted();
        if (cr && byte !== 10) invalid(cr);
        if (sequence.length === 0) {
          sequenceStart = { ...position };
          needed =
            byte < 0x80
              ? 1
              : byte >= 0xc2 && byte <= 0xdf
                ? 2
                : byte >= 0xe0 && byte <= 0xef
                  ? 3
                  : byte >= 0xf0 && byte <= 0xf4
                    ? 4
                    : invalid(position);
        } else if (byte < 0x80 || byte > 0xbf) invalid(sequenceStart);
        sequence.push(byte);
        position.byteOffset++;
        if (sequence.length < needed) continue;
        let code =
          sequence[0]! & (needed === 1 ? 0x7f : (1 << (7 - needed)) - 1);
        for (let index = 1; index < needed; index++)
          code = (code << 6) | (sequence[index]! & 0x3f);
        if (
          (needed === 2 && code < 0x80) ||
          (needed === 3 && code < 0x800) ||
          (needed === 4 && code < 0x10000) ||
          code > 0x10ffff ||
          (code >= 0xd800 && code <= 0xdfff)
        )
          invalid(sequenceStart);
        sequence = [];
        if (sequenceStart.byteOffset === 0 && code === 0xfeff) {
          start = { ...position };
          continue;
        }
        if (cr && code !== 10) invalid(cr);
        if (code === 13) {
          cr = { ...sequenceStart };
          continue;
        }
        if (code === 10) {
          const end = cr ?? sequenceStart;
          const line: SourceLine = {
            text: pieces.join("") + text,
            span: { start, end },
            terminated: true,
          };
          position = {
            line: position.line + 1,
            column: 1,
            byteOffset: position.byteOffset,
          };
          start = { ...position };
          text = "";
          pieces = [];
          cr = undefined;
          yield line;
        } else {
          text += String.fromCodePoint(code);
          if (text.length >= 4096) {
            pieces.push(Buffer.from(text).toString("utf8"));
            text = "";
          }
          position.column++;
        }
      }
    }
    if (sequence.length) invalid(sequenceStart);
    if (cr) invalid(cr);
    yield {
      text: pieces.join("") + text,
      span: { start, end: { ...position } },
      terminated: false,
    };
  } finally {
    // Do not await a stalled source's return after cancellation.
    const closing = iterator.return?.();
    if (signal?.aborted) void Promise.resolve(closing).catch(() => undefined);
    else await closing;
  }
}

/** Defer stream creation until the consuming iterator is ready to see errors. */
export async function* readFileChunks(
  path: string,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of createReadStream(path, signal ? { signal } : {}))
    yield chunk as Buffer;
}
