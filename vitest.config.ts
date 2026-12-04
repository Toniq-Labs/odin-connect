import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    globals: true,
    environment: "jsdom", // or 'jsdom' for frontend
    // Type-check `*.test-d.ts` (type-level tests) on every run.
    typecheck: { enabled: true, tsconfig: "./tsconfig.test.json" },
  },
});
