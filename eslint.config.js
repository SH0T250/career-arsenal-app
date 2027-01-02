import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "engine/**",
      "node_modules/**",
      "coverage/**",
      "demo/**",
      "test-results/**",
      "playwright-report/**",
      "blob-report/**",
    ],
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: [
      "arsenal/**/*.ts",
      "scripts/**/*.ts",
      "tests/**/*.ts",
      "e2e/**/*.ts",
      "vitest.config.ts",
      "playwright.config.ts",
    ],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    // Browser code. tsc checks every name against the DOM types (tsconfig.browser.json),
    // so ESLint's own undefined-name rule would only repeat it without knowing the browser globals.
    files: ["arsenal/public/**/*.js"],
    languageOptions: { sourceType: "module" },
    rules: {
      "no-undef": "off",
    },
  },
);
