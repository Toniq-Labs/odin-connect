import {
  SDK_VERSION,
  readSdkOutdated,
  resetSdkOutdatedWarning,
  warnIfSdkOutdated,
} from "./sdk-version";

describe("SDK_VERSION", () => {
  it("is injected at build time", () => {
    expect(SDK_VERSION).toBe("9.9.9-test");
  });
});

describe("readSdkOutdated", () => {
  it("accepts latest with an optional min_supported", () => {
    expect(readSdkOutdated({ latest: "2.2.0" })).toEqual({ latest: "2.2.0" });
    expect(
      readSdkOutdated({ latest: "2.2.0", min_supported: "2.0.1" })
    ).toEqual({ latest: "2.2.0", min_supported: "2.0.1" });
  });

  it("drops a malformed min_supported but keeps latest", () => {
    expect(
      readSdkOutdated({ latest: "2.2.0", min_supported: "<b>x</b>" })
    ).toEqual({ latest: "2.2.0" });
  });

  it("rejects anything else", () => {
    for (const value of [
      undefined,
      null,
      "2.2.0",
      {},
      { latest: 2 },
      { latest: "latest" },
      { latest: "2.2.0\nfake log line" },
    ]) {
      expect(readSdkOutdated(value)).toBeUndefined();
    }
  });
});

describe("warnIfSdkOutdated", () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    resetSdkOutdatedWarning();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it("warns once per page", () => {
    warnIfSdkOutdated({ latest: "3.0.0", min_supported: "2.0.1" });
    warnIfSdkOutdated({ latest: "3.0.0" });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("9.9.9-test");
    expect(warn.mock.calls[0][0]).toContain("3.0.0");
    expect(warn.mock.calls[0][0]).toContain("below 2.0.1");
  });

  it("warns again when a later notice adds min_supported", () => {
    warnIfSdkOutdated({ latest: "3.0.0" });
    warnIfSdkOutdated({ latest: "3.0.0", min_supported: "2.5.0" });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls[0][0]).not.toContain("no longer supported");
    expect(warn.mock.calls[1][0]).toContain(
      "Versions below 2.5.0 are no longer supported"
    );
  });

  it("logs a min_supported notice only once", () => {
    warnIfSdkOutdated({ latest: "3.0.0", min_supported: "2.5.0" });
    warnIfSdkOutdated({ latest: "3.0.0", min_supported: "2.5.0" });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays silent without a notice", () => {
    warnIfSdkOutdated(undefined);
    warnIfSdkOutdated({ latest: "nope" });
    expect(warn).not.toHaveBeenCalled();
  });
});
