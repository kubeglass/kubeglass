// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import security from "eslint-plugin-security";
import simpleImportSort from "eslint-plugin-simple-import-sort";
import unusedImports from "eslint-plugin-unused-imports";
import tseslint from "typescript-eslint";

export default defineConfig([
  globalIgnores(["dist/", "coverage/", "playwright-report/", "test-results/"]),

  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
  },
  jsxA11y.flatConfigs.recommended,
  reactHooks.configs.flat["recommended-latest"],
  security.configs.recommended,

  {
    plugins: {
      "simple-import-sort": simpleImportSort,
      "unused-imports": unusedImports,
    },
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
    rules: {
      // The dashboard indexes objects by Kubernetes field names and builds
      // RegExps from user search input on purpose; these rules only produce
      // noise for that kind of code.
      "security/detect-object-injection": "off",
      "security/detect-non-literal-regexp": "off",
      "security/detect-unsafe-regex": "off",

      // unused-imports reports unused variables and can autofix unused imports.
      "@typescript-eslint/no-unused-vars": "off",
      "unused-imports/no-unused-imports": "error",
      "unused-imports/no-unused-vars": [
        "error",
        { args: "after-used", argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrors: "none" },
      ],

      "@typescript-eslint/consistent-type-imports": ["error", { prefer: "type-imports" }],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-deprecated": "error",

      "simple-import-sort/imports": "error",
      "simple-import-sort/exports": "error",

      // Only relevant when the React Compiler is enabled, which KubeGlass does not use.
      "react-hooks/incompatible-library": "off",

      "no-console": ["warn", { allow: ["warn", "error"] }],
      eqeqeq: ["error", "always", { null: "ignore" }],
      curly: ["error", "multi-line"],
      "prefer-const": "error",
      "object-shorthand": "error",
      "prefer-template": "error",
    },
  },

  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/lib/demo-data.ts", "src/lib/demo-data/**", "src/**/*.test.{ts,tsx}"],
    rules: {
      // Demo fixtures are large; keep them out of the production bundle.
      "no-restricted-imports": ["error", {
        patterns: [{
          group: ["@/lib/demo-data", "*/demo-data"],
          message: "Import demo data with a dynamic import() so it stays out of the production bundle.",
        }],
      }],
    },
  },

  {
    // The color tokens (tokens.css) are hex and rgba values, so hsl(var(--token))
    // is invalid CSS and the class draws nothing. Use the token's own utility
    // (text-status-high, bg-chart-2-muted) or var(--token).
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error",
        { selector: "Literal[value=/hsl\\(var\\(--/]", message: "The color tokens are hex: use the token's utility class or var(--token), not hsl(var(--token))." },
        { selector: "TemplateElement[value.raw=/hsl\\(var\\(--/]", message: "The color tokens are hex: use the token's utility class or var(--token), not hsl(var(--token))." },
      ],
    },
  },

  {
    // Mocks and fixtures are typed loosely on purpose, vi.mock factories are
    // async without awaiting, and expect(obj.method) passes methods unbound.
    files: ["src/**/*.test.{ts,tsx}", "src/test-setup.ts"],
    rules: {
      "@typescript-eslint/no-unsafe-argument": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-call": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-return": "off",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/unbound-method": "off",
    },
  },

  // TEMPORARY: these two files need restructuring, not patching, and are
  // rewritten in the terminal and onboarding passes of the revamp; remove
  // these blocks then.
  {
    // Terminal reads xterm's size, its search addon and its reconnect state
    // from refs while rendering (27 findings).
    files: ["src/components/terminal/Terminal.tsx"],
    rules: {
      "react-hooks/refs": "off",
    },
  },
  {
    // GuidedTour measures its popover through a ref while rendering, and
    // copies what it finds in the DOM into state from effects (4 findings).
    files: ["src/components/onboarding/GuidedTour.tsx"],
    rules: {
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
    },
  },

  {
    // Node build and check scripts.
    files: ["scripts/**/*.mjs"],
    languageOptions: { globals: { console: "readonly", process: "readonly" } },
    rules: {
      "no-console": "off",
      "security/detect-non-literal-fs-filename": "off",
    },
  },

  {
    files: ["e2e/**/*.ts", "*.config.ts", "*.config.js"],
    rules: {
      // Playwright fixtures are named `use`, which trips the hooks rules.
      "react-hooks/rules-of-hooks": "off",
    },
  },

  {
    // Not in a TypeScript project, so there is no type information. Last, so
    // it also turns off type-checked rules the blocks above turn on.
    files: ["**/*.{js,mjs}"],
    extends: [tseslint.configs.disableTypeChecked],
  },
]);
