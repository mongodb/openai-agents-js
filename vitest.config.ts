import { defineConfig } from "vitest/config";

// Package-wide tests live in tests/; each integration's in <integration>/tests/.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "*/tests/**/*.test.ts"],
    exclude: ["**/node_modules/**"],
  },
});
