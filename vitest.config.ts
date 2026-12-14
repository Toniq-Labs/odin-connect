import { defineConfig } from "vitest/config";
export default defineConfig({
  define: { __ODIN_CONNECT_VERSION__: JSON.stringify("9.9.9-test") },
  test: {
    globals: true,
    environment: "jsdom", // or 'jsdom' for frontend
    // Type-check `*.test-d.ts` (type-level tests) on every run.
    typecheck: { enabled: true, tsconfig: "./tsconfig.test.json" },
  },
});
