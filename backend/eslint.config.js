import tseslint from "typescript-eslint";
import returnReply from "./eslint-rules/return-reply.js";

export default tseslint.config(
  {
    files: ["src/**/*.ts"],
    extends: [
      ...tseslint.configs.recommended,
    ],
    plugins: { insula: { rules: { "return-reply": returnReply } } },
    rules: {
      "insula/return-reply": "error",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-console": "off",
    },
  },
  {
    ignores: ["dist/", "node_modules/", "**/*.test.ts"],
  },
);
