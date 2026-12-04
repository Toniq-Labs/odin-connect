declare const __ODIN_CONNECT_VERSION__: string | undefined;

/**
 * This package's version, sent as `sdk_v` on every authorize URL so Odin can
 * tell which SDK release opened it. Injected from package.json at build time
 * (tsup and vitest `define`); `"0.0.0-dev"` when running unbundled source.
 */
export const SDK_VERSION: string =
  typeof __ODIN_CONNECT_VERSION__ === "string"
    ? __ODIN_CONNECT_VERSION__
    : "0.0.0-dev";

/**
 * Odin's optional `sdk_outdated` field on a popup message or redirect result:
 * this SDK is older than Odin recommends (`latest`), and below `min_supported`
 * when set. A hint only: it never changes how a result is handled.
 */
export interface SdkOutdatedNotice {
  latest: string;
  min_supported?: string;
}

const SEMVER = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.-]{1,32})?$/;

/** The notice when `value` is a well-formed one, else undefined. */
export function readSdkOutdated(value: unknown): SdkOutdatedNotice | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const { latest, min_supported } = value as Record<string, unknown>;
  if (typeof latest !== "string" || !SEMVER.test(latest)) return undefined;
  if (min_supported === undefined) return { latest };
  return typeof min_supported === "string" && SEMVER.test(min_supported)
    ? { latest, min_supported }
    : { latest };
}

// once per page: every popup answer may carry the same notice
let warned = false;

/**
 * Warn the app developer (console only, never the end user) when Odin says
 * this SDK is outdated. Logs at most once per page load.
 */
export function warnIfSdkOutdated(value: unknown): void {
  const notice = readSdkOutdated(value);
  if (!notice || warned) return;
  warned = true;
  const unsupported = notice.min_supported
    ? ` Versions below ${notice.min_supported} are no longer supported by Odin.`
    : "";
  console.warn(
    `[odin-connect] This app uses odin-connect ${SDK_VERSION}; the latest is ${notice.latest}.${unsupported} Upgrade with \`npm install odin-connect@latest\`.`
  );
}

/** Test-only: allow the warning again. */
export function resetSdkOutdatedWarning(): void {
  warned = false;
}
