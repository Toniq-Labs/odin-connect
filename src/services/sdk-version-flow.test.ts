import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connect, resetRedirectOutcomes } from "./connect";
import { REDIRECT_RESULT_KEY } from "./redirect";
import { resetSdkOutdatedWarning } from "./sdk-version";
import { odinBackToApp, odinReturnTarget } from "../../test/odin-page";

/**
 * Odin's `sdk_outdated` hint and `sdk_unsupported` block, end to end through
 * every path a result arrives on: connect popup, action popup, redirect.
 */

const OUTDATED = { latest: "3.0.0" };
const UNSUPPORTED = { latest: "3.0.0", min_supported: "2.5.0" };

function encode(result: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(result));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Odin navigating back to return_url with `result` in the fragment. */
function returnWith(url: URL, result: Record<string, unknown>) {
  const back = odinReturnTarget(url);
  back.hash = `${REDIRECT_RESULT_KEY}=${encode({
    path: url.pathname,
    state: url.searchParams.get("state"),
    ...result,
  })}`;
  window.history.replaceState(null, "", back.href);
}

function redirectUrl(connect: Connect): () => URL {
  const navigate = vi
    .spyOn(connect["_window"], "navigate")
    .mockImplementation(() => {});
  return () => {
    expect(navigate).toHaveBeenCalledOnce();
    return navigate.mock.calls[0][0] as URL;
  };
}

/** Open a popup for `start`, answer it with `data`, return the settled result. */
async function popupAnswer(
  connect: Connect,
  start: () => Promise<unknown>,
  data: (url: URL) => Record<string, unknown>
) {
  const popup = { closed: false } as Window;
  const open = vi.spyOn(window, "open").mockReturnValue(popup);
  const promise = start();
  // wait a macrotask so the action attaches its message listener
  await new Promise((r) => setTimeout(r, 0));
  const url = open.mock.calls[0][0] as URL;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: connect.origin,
      source: popup,
      data: data(url),
    })
  );
  return promise.then(
    (value) => ({ value, error: null }),
    (error: Error) => ({ value: null, error })
  );
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  window.history.replaceState(null, "", "/app");
  localStorage.clear();
  sessionStorage.clear();
  resetRedirectOutcomes();
  resetSdkOutdatedWarning();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("popup", () => {
  it("an outdated SDK still gets the action result, plus one warning", async () => {
    const connect = new Connect({ name: "test" });
    const buy = () =>
      connect.odin.buy({ principal: "p", token: "2jjj", btcAmount: 5n });
    const answer = (url: URL) => ({
      path: url.pathname,
      message: "purchased",
      sdk_outdated: OUTDATED,
    });

    const first = await popupAnswer(connect, buy, answer);
    expect(first).toEqual({ value: true, error: null });
    expect(connect.state.request).toMatchObject({
      action: "buy",
      status: "success",
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain("the latest is 3.0.0");

    vi.mocked(window.open).mockRestore();
    await popupAnswer(connect, buy, answer);
    expect(warn).toHaveBeenCalledOnce();
  });

  it("a blocked action is rejected with sdk_unsupported", async () => {
    const connect = new Connect({ name: "test" });
    const { error } = await popupAnswer(
      connect,
      () => connect.odin.buy({ principal: "p", token: "2jjj", btcAmount: 5n }),
      (url) => ({
        path: url.pathname,
        ...odinBackToApp(url, "sdk_unsupported"),
        sdk_outdated: UNSUPPORTED,
      })
    );
    expect(error).toBeInstanceOf(Error);
    expect(connect.state.request).toMatchObject({
      action: "buy",
      status: "rejected",
      error: "sdk_unsupported",
    });
    expect(warn.mock.calls[0][0]).toContain(
      "Versions below 2.5.0 are no longer supported"
    );
  });

  it("a blocked connect is rejected with sdk_unsupported", async () => {
    const connect = new Connect({ name: "test" });
    const { error } = await popupAnswer(
      connect,
      () => connect.connect(),
      (url) => ({
        path: "/authorize/connect",
        ...odinBackToApp(url, "sdk_unsupported"),
        sdk_outdated: UNSUPPORTED,
      })
    );
    expect(error?.message).toBe("User rejected the connection");
    expect(connect.state.request).toMatchObject({
      action: "connect",
      status: "rejected",
      error: "sdk_unsupported",
    });
    expect(connect.state.user).toBeNull();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("a malformed hint is ignored", async () => {
    const connect = new Connect({ name: "test" });
    const { value } = await popupAnswer(
      connect,
      () => connect.odin.buy({ principal: "p", token: "2jjj", btcAmount: 5n }),
      (url) => ({
        path: url.pathname,
        message: "purchased",
        sdk_outdated: { latest: "<script>" },
      })
    );
    expect(value).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("redirect", () => {
  it("an outdated SDK still gets the action result, plus a warning", async () => {
    const connect = new Connect({ name: "test", mode: "redirect" });
    const url = redirectUrl(connect);
    void connect.odin.buy({ principal: "p", token: "2jjj", btcAmount: 5n });
    returnWith(url(), { message: "purchased", sdk_outdated: OUTDATED });

    const state = await new Connect({ name: "test" }).ready();
    expect(state.request).toMatchObject({ action: "buy", status: "success" });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("a blocked connect is rejected with sdk_unsupported", async () => {
    const connect = new Connect({ name: "test", mode: "redirect" });
    const url = redirectUrl(connect);
    void connect.connect();
    const sent = url();
    returnWith(sent, {
      ...odinBackToApp(sent, "sdk_unsupported"),
      sdk_outdated: UNSUPPORTED,
    });

    const state = await new Connect({ name: "test" }).ready();
    expect(state.request).toMatchObject({
      action: "connect",
      status: "rejected",
      error: "sdk_unsupported",
    });
    expect(state.user).toBeNull();
    expect(warn.mock.calls[0][0]).toContain("below 2.5.0");
  });
});
