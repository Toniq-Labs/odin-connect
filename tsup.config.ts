import { defineConfig } from "tsup";
import { version } from "./package.json";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    // `odin-connect/api`: reads without OdinConnect (see src/api/index.ts).
    "api/index": "src/api/index.ts",
    // `odin-connect/ws`: the websocket client (see src/ws/index.ts).
    "ws/index": "src/ws/index.ts",
  },
  format: ["esm"],
  target: "es2022",
  dts: true,
  // Shared code (core/, the API client) ships once in a chunk both entries
  // import, so `odin-connect/api` never loads the auth/action code.
  splitting: true,
  sourcemap: false,
  clean: true,
  minify: true,
  treeshake: true,
  external: [
    "axios",
    "@apimatic/json-bigint",
    "@dfinity/identity",
    "@dfinity/principal",
  ],
  outDir: "dist",
  // sent as `sdk_v` on authorize URLs (src/services/sdk-version.ts)
  define: { __ODIN_CONNECT_VERSION__: JSON.stringify(version) },
});
