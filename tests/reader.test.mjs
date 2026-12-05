import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { readLines } from "../packages/core/dist/reader.js";
import { parseIdentifier, parseValue } from "../packages/core/dist/lexer.js";

async function* bytes(buffer, size = 1) {
  for (let offset = 0; offset < buffer.length; offset += size)
    yield buffer.subarray(offset, offset + size);
}
const origin = { line: 5, column: 3, byteOffset: 10 };
describe("strict incremental reader", () => {
  it.each([1, 2, 3, 5, 64])(
    "preserves BOM CRLF and Unicode at chunk size %i",
    async (size) => {
      const lines = await Array.fromAsync(
        readLines(bytes(Buffer.from('\ufeffdb\r\n!"😀\ufeff"\n'), size)),
      );
      expect(lines.map((line) => line.text)).toEqual(["db", '!"😀\ufeff"', ""]);
      expect(lines[0].span.start).toEqual({
        line: 1,
        column: 1,
        byteOffset: 3,
      });
      expect(lines[1].span.end).toEqual({ line: 2, column: 6, byteOffset: 17 });
      expect(lines[2].span.start).toEqual({
        line: 3,
        column: 1,
        byteOffset: 18,
      });
    },
  );
  it.each([
    [0xff],
    [0xc0, 0x80],
    [0xed, 0xa0, 0x80],
    [0xf4, 0x90, 0x80, 0x80],
    [0xe2],
    [0xe2, 0x41],
  ])("rejects malformed UTF8 %j", async (...data) => {
    // Vitest spreads array test cases into positional arguments.
    const input = data.filter((value) => typeof value === "number");
    await expect(
      Array.fromAsync(readLines(bytes(Buffer.from(input)))),
    ).rejects.toMatchObject({
      diagnostic: {
        code: "INVALID_ENCODING",
        category: "encoding",
        span: { start: { line: 1, column: 1, byteOffset: 0 } },
      },
    });
  });
  it("rejects a lone CR at its original position", async () => {
    await expect(
      Array.fromAsync(readLines(bytes(Buffer.from("db\rX")))),
    ).rejects.toMatchObject({
      diagnostic: {
        code: "INVALID_ENCODING",
        span: { start: { line: 1, column: 3, byteOffset: 2 } },
      },
    });
  });
  it("does not consume or decode beyond a requested line", async () => {
    let chunks = 0;
    async function* source() {
      chunks++;
      yield Buffer.from("db\n");
      chunks++;
      yield Buffer.from([255]);
    }
    const lines = readLines(source());
    expect((await lines.next()).value.text).toBe("db");
    expect(chunks).toBe(1);
    await lines.return();
  });
  it("does not decode the invalid tail of the same chunk early", async () => {
    const lines = readLines(
      bytes(Buffer.concat([Buffer.from("db\n"), Buffer.from([255])]), 100),
    );
    expect((await lines.next()).value.text).toBe("db");
    await expect(lines.next()).rejects.toMatchObject({
      diagnostic: { code: "INVALID_ENCODING" },
    });
  });
  it("cancels while source next is stalled", async () => {
    const controller = new AbortController();
    const source = {
      [Symbol.asyncIterator]() {
        return {
          next: () => new Promise(() => {}),
          return: async () => ({ done: true }),
        };
      },
    };
    const pending = readLines(source, controller.signal).next();
    controller.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow("cancelled");
  });
});
describe("value and identifier lexer", () => {
  it("unescapes backticks while preserving Unicode and casing", () => {
    expect(parseIdentifier("`Та``блица`|", origin)).toEqual({
      name: "Та`блица",
      length: 11,
    });
  });
  it("preserves exact value and code point source width", () => {
    const result = parseValue('"😀\\n9223372036854775807"', origin);
    expect(result.value).toBe("😀\n9223372036854775807");
    expect(result.span.end.column).toBe(27);
  });
  it.each(['"\\uD800"', '"\\uDC00"', '"\\q"', '"\\u00"'])(
    "rejects bad escape %s",
    (text) => {
      expect(() => parseValue(text, origin)).toThrow(
        expect.objectContaining({
          diagnostic: expect.objectContaining({
            code: "INVALID_ESCAPE",
            span: {
              start: { line: 5, column: 4, byteOffset: 11 },
              end: { line: 5, column: 4, byteOffset: 11 },
            },
          }),
        }),
      );
    },
  );
  it("reports trailing garbage after emoji by code point", () => {
    expect(() => parseValue('"😀" #', origin)).toThrow(
      expect.objectContaining({
        diagnostic: expect.objectContaining({
          code: "SYNTAX_ERROR",
          span: {
            start: { line: 5, column: 7, byteOffset: 17 },
            end: { line: 5, column: 7, byteOffset: 17 },
          },
        }),
      }),
    );
  });
});
