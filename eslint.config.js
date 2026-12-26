import obsidianmd from "eslint-plugin-obsidianmd";
import tsparser from "@typescript-eslint/parser";
import { defineConfig } from "eslint/config";

export default defineConfig([
  // Generated protobuf bindings and the esbuild bundle only.
  // 仅排除生成的协议绑定和打包产物。
  { ignores: ["src/pb/v1/sync.js", "src/pb/v1/sync.d.ts", "main.js"] },
  ...obsidianmd.configs.recommended,
  {
    files: ["**/*.ts", "**/*.tsx"],
    languageOptions: {
      parser: tsparser,
      parserOptions: { project: "./tsconfig.json" },
    },
    rules: { "obsidianmd/prefer-file-manager-trash-file": "error" },
  },
]);
