import { defineConfig } from "vitest/config";

// Package-wide tests live in tests/; each integration's in <integration>/tests/.
// Local cross-language suites belong in <integration>/interop/ and are not collected.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "*/tests/**/*.test.ts"],
    exclude: ["*/interop/**", "**/node_modules/**"],
  },
});
