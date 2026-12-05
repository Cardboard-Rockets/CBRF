import { CbrfError } from "./model.js";
import type { Position, Value } from "./model.js";

export function advance(position: Position, text: string): Position {
  let points = 0;
  for (const scalar of text) points += scalar.length > 0 ? 1 : 0;
  return {
    line: position.line,
    column: position.column + points,
    byteOffset: position.byteOffset + Buffer.byteLength(text),
  };
}
function fail(
  code: string,
  text: string,
  index: number,
  position: Position,
): never {
  const at = advance(position, text.slice(0, index));
  throw new CbrfError(code, { start: at, end: at });
}
export function parseIdentifier(
  text: string,
  position: Position,
): { name: string; length: number } {
  if (text.startsWith("`")) {
    let name = "";
    for (let index = 1; index < text.length; index++) {
      const char = text[index]!;
      if (char === "`") {
        if (text[index + 1] === "`") {
          name += "`";
          index++;
        } else {
          if (!name) fail("INVALID_IDENTIFIER", text, 0, position);
          return { name, length: index + 1 };
        }
      } else {
        if (
          char === "\0" ||
          char === "\r" ||
          char === "\n" ||
          (char.charCodeAt(0) >= 0xd800 && char.charCodeAt(0) <= 0xdfff)
        )
          fail("INVALID_IDENTIFIER", text, index, position);
        name += char;
      }
    }
    fail("INVALID_IDENTIFIER", text, 0, position);
  }
  const match = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text);
  if (!match) fail("INVALID_IDENTIFIER", text, 0, position);
  return { name: match[0], length: match[0].length };
}
export function parseValue(text: string, position: Position): Value {
  let index = 0;
  let kind: "string" | "null" | "default";
  let value = "";
  const pieces: string[] = [];
  if (text.startsWith('"')) {
    kind = "string";
    index = 1;
    let closed = false;
    while (index < text.length) {
      if (value.length >= 4096) {
        pieces.push(Buffer.from(value).toString("utf8"));
        value = "";
      }
      const char = text[index]!;
      if (char === '"') {
        index++;
        closed = true;
        break;
      }
      if (char.charCodeAt(0) < 32) fail("SYNTAX_ERROR", text, index, position);
      if (char !== "\\") {
        const code = text.codePointAt(index)!;
        if (code >= 0xd800 && code <= 0xdfff)
          fail("INVALID_ESCAPE", text, index, position);
        const scalar = String.fromCodePoint(code);
        value += scalar;
        index += scalar.length;
        continue;
      }
      const escapeStart = index++;
      const escaped = text[index++];
      if (escaped === "u") {
        const digits = text.slice(index, index + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(digits))
          fail("INVALID_ESCAPE", text, escapeStart, position);
        const unit = parseInt(digits, 16);
        index += 4;
        if (unit >= 0xd800 && unit <= 0xdbff) {
          if (
            text.slice(index, index + 2) !== "\\u" ||
            !/^[0-9a-fA-F]{4}$/.test(text.slice(index + 2, index + 6))
          )
            fail("INVALID_ESCAPE", text, escapeStart, position);
          const low = parseInt(text.slice(index + 2, index + 6), 16);
          if (low < 0xdc00 || low > 0xdfff)
            fail("INVALID_ESCAPE", text, escapeStart, position);
          value += String.fromCharCode(unit, low);
          index += 6;
        } else {
          if (unit >= 0xdc00 && unit <= 0xdfff)
            fail("INVALID_ESCAPE", text, escapeStart, position);
          value += String.fromCharCode(unit);
        }
      } else {
        const escapes: Record<string, string> = {
          '"': '"',
          "\\": "\\",
          "/": "/",
          b: "\b",
          f: "\f",
          n: "\n",
          r: "\r",
          t: "\t",
        };
        if (!escaped || !Object.hasOwn(escapes, escaped))
          fail("INVALID_ESCAPE", text, escapeStart, position);
        value += escapes[escaped]!;
      }
    }
    if (!closed) fail("UNTERMINATED_STRING", text, text.length, position);
  } else if (text.startsWith("NULL")) {
    kind = "null";
    index = 4;
  } else if (text.startsWith("DEFAULT")) {
    kind = "default";
    index = 7;
  } else fail("SYNTAX_ERROR", text, 0, position);
  const end = advance(position, text.slice(0, index));
  while (text[index] === " " || text[index] === "\t") index++;
  if (index !== text.length) fail("SYNTAX_ERROR", text, index, position);
  const span = { start: { ...position }, end };
  return kind === "string"
    ? { kind, value: pieces.join("") + value, span }
    : { kind, span };
}
