import tseslint from "typescript-eslint";
import dialogHeading from "../../packages/ui-shared/eslint-rules/dialog-heading.js";

export default tseslint.config(
  {
    files: ["src/**/*.{ts,tsx}"],
    extends: [
      ...tseslint.configs.recommended,
    ],
    plugins: { insula: { rules: { "dialog-heading": dialogHeading } } },
    rules: {
      "insula/dialog-heading": "error",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_" }],
      "no-console": "off",
    },
  },
  {
    ignores: ["dist/", "node_modules/"],
  },
);
