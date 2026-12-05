import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores(["**/dist/", "**/coverage/", ".context-shears/"]),
  {
    files: ["**/*.mjs", "**/*.ts"],
    extends: [js.configs.recommended],
    languageOptions: { globals: { AbortController: "readonly" } },
  },
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.recommended],
  },
);
