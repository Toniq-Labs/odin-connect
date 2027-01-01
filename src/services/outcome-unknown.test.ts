import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Connect, resetRedirectOutcomes } from "./connect";
import type { ConnectedUser } from "./connected-user";
import { POPUP_CLOSED_GRACE_MS, POPUP_CLOSED_POLL_MS } from "./canister";
import type { OdinAction, OdinFailureCode, OdinState } from "./state";
import { apiAccepts, odinConnectMessage } from "../../test/odin-page";

type Popup = { closed: boolean } & Window;

const UNKNOWN: OdinFailureCode = "outcome_unknown";
const TRANSFER_UNKNOWN =
  "Transfer outcome unknown: check the balance or activity before retrying";
const TRANSFER_FAILED = "Transfer failed or was cancelled";

function popup(): Popup {
  return { closed: false } as Popup;
}

function send(
  connect: Connect,
  source: Window,
  message: string,
  {
    path = "/authorize/transfer",
    origin = connect.origin,
    detail,
  }: { path?: string; origin?: string; detail?: unknown } = {}
) {
  window.dispatchEvent(
    new MessageEvent("message", {
      origin,
      source,
      data: { path, message, ...(detail !== undefined ? { detail } : {}) },
    })
  );
}

/** Close the popup and let the poll and the whole grace period pass. */
function close(win: Popup) {
  win.closed = true;
  vi.advanceTimersByTime(POPUP_CLOSED_POLL_MS + POPUP_CLOSED_GRACE_MS);
}

async function connected(): Promise<{ connect: Connect; user: ConnectedUser }> {
  const connect = new Connect({ name: "test", env: "dev", mode: "popup" });
  await connect.ready();
  vi.spyOn(connect.api, "verifyConnect").mockImplementation(apiAccepts());
  const win = popup();
  const open = vi.spyOn(window, "open").mockReturnValue(win);
  const promise = connect.connect({ requires_api: true });
  const url = open.mock.calls[0][0] as URL;
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: connect.origin,
      source: win,
      data: {
        path: "/authorize/connect",
        message: await odinConnectMessage(url),
      },
    })
  );
  const user = await promise;
  open.mockRestore();
  return { connect, user };
}

/** A connected user with a pending transfer in `win`. */
async function transferring() {
  const { connect, user } = await connected();
  const win = popup();
  vi.spyOn(window, "open").mockReturnValue(win);
  const promise = user.transfer({
    token: "2jjj",
    amount: 1n,
    destination: "aaaaa-aa",
  });
  const states: OdinState[] = [];
  connect.subscribe((state) => states.push(state));
  return { connect, user, win, promise, states };
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  window.history.replaceState(null, "", "/app");
  sessionStorage.clear();
  localStorage.clear();
  resetRedirectOutcomes();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("popup closed while an action may be running", () => {
  it.each<{ name: string; messages: string[]; unknown: boolean }>([
    { name: "nothing sent", messages: [], unknown: false },
    { name: "submitted", messages: ["submitted"], unknown: true },
    {
      name: "submitted, not_submitted",
      messages: ["submitted", "not_submitted"],
      unknown: false,
    },
    {
      name: "submitted twice, one not_submitted",
      messages: ["submitted", "submitted", "not_submitted"],
      unknown: true,
    },
    {
      name: "a stray not_submitted does not hide the next submitted",
      messages: ["not_submitted", "submitted"],
      unknown: true,
    },
  ])("$name", async ({ messages, unknown }) => {
    const { connect, user, win, promise, states } = await transferring();
    for (const message of messages) send(connect, win, message);
    // neither message settles the request or changes the state
    expect(states).toEqual([]);
    expect(connect.state.request?.status).toBe("pending");

    close(win);
    await expect(promise).rejects.toThrow(
      unknown ? TRANSFER_UNKNOWN : TRANSFER_FAILED
    );
    expect(connect.state.request).toMatchObject(
      unknown
        ? { status: "failed", error: UNKNOWN }
        : { status: "rejected", error: "popup_closed" }
    );
    expect(states).toHaveLength(1);
    expect(connect.user).toBe(user);
  });

  it("counts a submitted that lands during the grace period", async () => {
    const { connect, win, promise } = await transferring();
    win.closed = true;
    vi.advanceTimersByTime(POPUP_CLOSED_POLL_MS);
    send(connect, win, "submitted");
    vi.advanceTimersByTime(POPUP_CLOSED_GRACE_MS);
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
    expect(connect.state.request?.error).toBe(UNKNOWN);
  });

  it("does not carry an open attempt over to the next request", async () => {
    const { connect, user, win, promise } = await transferring();
    send(connect, win, "submitted");
    close(win);
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);

    const next = popup();
    vi.spyOn(window, "open").mockReturnValue(next);
    const retry = user.transfer({
      token: "2jjj",
      amount: 1n,
      destination: "aaaaa-aa",
    });
    close(next);
    await expect(retry).rejects.toThrow(TRANSFER_FAILED);
    expect(connect.state.request?.error).toBe("popup_closed");
  });
});

describe("another answer while an attempt is open", () => {
  it("settles outcome_unknown", async () => {
    const { connect, win, promise, states } = await transferring();
    send(connect, win, "submitted");
    send(connect, win, "rejected");
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
    expect(connect.state.request).toMatchObject({
      status: "failed",
      error: UNKNOWN,
    });
    // the popup closing afterwards changes nothing
    close(win);
    expect(states).toHaveLength(1);
  });

  it("settles outcome_unknown on a message the SDK doesn't know", async () => {
    const { connect, win, promise } = await transferring();
    send(connect, win, "submitted");
    send(connect, win, "something_new");
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
    expect(connect.state.request).toMatchObject({
      status: "failed",
      error: UNKNOWN,
    });
  });

  it("keeps the plain failure for an unknown message when nothing was sent", async () => {
    const { connect, win, promise } = await transferring();
    send(connect, win, "something_new");
    await expect(promise).rejects.toThrow(TRANSFER_FAILED);
    expect(connect.state.request).toMatchObject({
      status: "failed",
      error: TRANSFER_FAILED,
    });
  });

  it("stays rejected once the attempt definitely failed", async () => {
    const { connect, win, promise } = await transferring();
    send(connect, win, "submitted");
    send(connect, win, "not_submitted");
    send(connect, win, "rejected");
    await expect(promise).rejects.toThrow(TRANSFER_FAILED);
    expect(connect.state.request?.status).toBe("rejected");
    expect(connect.state.request).not.toHaveProperty("error");
  });

  it("session_revoked still logs the user out, after the settled request", async () => {
    const { connect, win, promise, states } = await transferring();
    send(connect, win, "submitted");
    send(connect, win, "rejected", { detail: { reason: "session_revoked" } });
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
    await vi.waitFor(() => expect(connect.user).toBeNull());
    expect(connect.state.logoutReason).toBe("revoked");
    expect(connect.api.apiKey).toBeNull();
    expect(connect.isSessionValid()).toBe(false);
    expect(connect.state.request).toMatchObject({
      status: "failed",
      error: UNKNOWN,
    });
    expect(states[0].user).not.toBeNull();
    expect(states[0].request?.error).toBe(UNKNOWN);
  });

  it("another reject reason keeps the user", async () => {
    const { connect, user, win, promise } = await transferring();
    send(connect, win, "submitted");
    send(connect, win, "rejected", { detail: { reason: "no_action" } });
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
    await vi.advanceTimersByTimeAsync(0);
    expect(connect.user).toBe(user);
  });

  it("session_revoked for a superseded request leaves the user alone, as before", async () => {
    const { connect, user, win, promise } = await transferring();
    send(connect, win, "submitted");
    vi.spyOn(window, "open").mockReturnValue(popup());
    void user.buy({ token: "2jjj", btcAmount: 1n });
    send(connect, win, "rejected", { detail: { reason: "session_revoked" } });
    await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
    await vi.advanceTimersByTimeAsync(0);
    expect(connect.user).toBe(user);
    expect(connect.state.request).toMatchObject({
      action: "buy",
      status: "pending",
    });
  });
});

describe("success after submitted", () => {
  it("settles success", async () => {
    const { connect, win, promise, states } = await transferring();
    send(connect, win, "submitted");
    send(connect, win, "transferred");
    await expect(promise).resolves.toBe(true);
    close(win);
    expect(states.map((s) => s.request?.status)).toEqual(["success"]);
    expect(connect.state.request).not.toHaveProperty("error");
  });

  it("settles success during the grace period", async () => {
    const { connect, win, promise, states } = await transferring();
    send(connect, win, "submitted");
    win.closed = true;
    vi.advanceTimersByTime(POPUP_CLOSED_POLL_MS + 200);
    send(connect, win, "transferred");
    await expect(promise).resolves.toBe(true);
    vi.advanceTimersByTime(POPUP_CLOSED_GRACE_MS * 2);
    expect(states.map((s) => s.request?.status)).toEqual(["success"]);
  });
});

describe("messages that are not this popup's", () => {
  const foreign: Array<{
    name: string;
    source?: Window;
    options?: { path?: string; origin?: string };
  }> = [
    { name: "origin", options: { origin: "https://evil.example" } },
    { name: "window", source: popup() },
    { name: "path", options: { path: "/authorize/buy" } },
  ];

  it.each(foreign)(
    "ignores submitted from another $name",
    async ({ source, options }) => {
      const { connect, win, promise } = await transferring();
      send(connect, source ?? win, "submitted", options);
      close(win);
      await expect(promise).rejects.toThrow(TRANSFER_FAILED);
      expect(connect.state.request?.error).toBe("popup_closed");
    }
  );

  it.each(foreign)(
    "ignores not_submitted from another $name",
    async ({ source, options }) => {
      const { connect, win, promise } = await transferring();
      send(connect, win, "submitted");
      send(connect, source ?? win, "not_submitted", options);
      close(win);
      await expect(promise).rejects.toThrow(TRANSFER_UNKNOWN);
      expect(connect.state.request?.error).toBe(UNKNOWN);
    }
  );
});

describe("every action has its own text", () => {
  const actions: Record<
    OdinAction,
    { start: (user: ConnectedUser) => Promise<unknown>; text: string }
  > = {
    buy: {
      start: (user) => user.buy({ token: "t", btcAmount: 1n }),
      text: "Purchase outcome unknown: check the balance or activity before retrying",
    },
    sell: {
      start: (user) => user.sell({ token: "t", tokenAmount: 1n }),
      text: "Sell outcome unknown: check the balance or activity before retrying",
    },
    transfer: {
      start: (user) =>
        user.transfer({ token: "t", amount: 1n, destination: "aaaaa-aa" }),
      text: TRANSFER_UNKNOWN,
    },
    swap: {
      start: (user) =>
        user.swap({ fromToken: "a", toToken: "b", fromAmount: 1n }),
      text: "Swap outcome unknown: check the balance or activity before retrying",
    },
    add_liquidity: {
      start: (user) => user.addLiquidity({ token: "t", btcAmount: 1n }),
      text: "Add liquidity outcome unknown: check the balance or activity before retrying",
    },
    remove_liquidity: {
      start: (user) => user.removeLiquidity({ token: "t", lpAmount: 1n }),
      text: "Remove liquidity outcome unknown: check the balance or activity before retrying",
    },
    icrc_approve: {
      start: (user) =>
        user.icrcApprove({ token: "t", spender: "aaaaa-aa", amount: 1n }),
      text: "ICRC approve outcome unknown: check the allowance before retrying",
    },
    create_token: {
      start: (user) =>
        user.createToken({
          name: "Test",
          ticker: "TEST",
          image: new File(["x"], "x.png", { type: "image/png" }),
        }),
      text: "Token creation outcome unknown: check the created tokens before retrying",
    },
  };

  it.each(Object.entries(actions))("%s", async (action, { start, text }) => {
    const { connect, user } = await connected();
    vi.spyOn(connect.api, "uploadImage").mockResolvedValue("image-url");
    const win = popup();
    const open = vi.spyOn(window, "open").mockReturnValue(win);
    const promise = start(user);
    // create_token opens its popup only after the image upload
    await vi.waitFor(() => expect(open).toHaveBeenCalled());
    send(connect, win, "submitted", { path: `/authorize/${action}` });
    close(win);
    await expect(promise).rejects.toThrow(text);
    expect(connect.state.request).toMatchObject({
      action,
      status: "failed",
      error: UNKNOWN,
    });
  });
});
