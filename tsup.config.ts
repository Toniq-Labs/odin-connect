import { defineConfig } from "tsup";
import { version } from "./package.json";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "es2022",
  dts: true,
  splitting: false,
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
