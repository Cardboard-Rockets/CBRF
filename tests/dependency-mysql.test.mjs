import { it, expect } from "vitest";
import { metadataDefinition } from "../packages/core/dist/dependency-mysql.js";
it("preserves non-UTF8 binary metadata DEFAULT bytes without decoding to text", () => {
  const model = metadataDefinition({
    name: "binary_keys",
    foreignKeys: [],
    columns: [
      {
        COLUMN_NAME: "key",
        COLUMN_TYPE: "VARBINARY(4)",
        COLUMN_DEFAULT: "0xff0080",
        IS_NULLABLE: "NO",
        EXTRA: "",
      },
    ],
  });
  const attr = model.elements[0].attributes.find((a) => a.kind === "default");
  expect(attr.value).toEqual({
    kind: "string",
    value: "/wCA",
    encoding: "base64",
  });
});
