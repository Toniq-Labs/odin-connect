// @vitest-environment node
import { OdinWs, odinChannels, OdinWsError } from "./index";
import type { OdinWebSocketLike } from "./client";
import type { WsToken } from "../core/models/ws";

class FakeSocket implements OdinWebSocketLike {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: Record<string, unknown>[] = [];
  closed = false;
  /** Answer heartbeats like a live gateway. */
  autoPong = true;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;

  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    const frame = JSON.parse(data);
    this.sent.push(frame);
    if (frame.type === "heartbeat" && this.autoPong) this.receive({ type: "pong" });
  }
  close() {
    this.closed = true;
  }
  // test helpers
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  receive(frame: unknown) {
    this.onmessage?.({ data: typeof frame === "string" ? frame : JSON.stringify(frame) });
  }
  drop() {
    this.onclose?.({});
  }
  types() {
    return this.sent.map((f) => f.type);
  }
  last(type: string) {
    return [...this.sent].reverse().find((f) => f.type === type);
  }
}

const latest = () => FakeSocket.all[FakeSocket.all.length - 1];

function token(
  granted: string[],
  { name = "t1", ttlMs = 5 * 60_000, denied = [] as WsToken["denied"] } = {}
): WsToken {
  return { token: name, expiresAt: new Date(Date.now() + ttlMs), granted, denied };
}

/** A token source that grants everything asked, recording each call. */
function grantAll(name = "anon") {
  let n = 0;
  return vi.fn(async (channels: readonly string[]) =>
    token([...channels], { name: `${name}${++n}` })
  );
}

const TRADES = odinChannels.tokenTrades("2jjj");
const BTC = odinChannels.btcPrice();

async function openWith(ws: OdinWs, channel = TRADES, handler = vi.fn()) {
  const off = ws.subscribe(channel, handler);
  await vi.advanceTimersByTimeAsync(250);
  const socket = latest();
  socket.open();
  socket.receive({ type: "auth_ack", data: { exp: 0 } });
  return { off, socket, handler };
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
});
afterEach(() => {
  vi.useRealTimers();
});

describe("OdinWs construction", () => {
  it("rejects legacy", () => {
    expect(() => new OdinWs({ env: "legacy", WebSocket: FakeSocket })).toThrow(
      expect.objectContaining({ name: "OdinWsError", code: "unsupported_env" })
    );
  });

  it("needs a WebSocket when there is no global one", () => {
    const original = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = undefined;
    try {
      expect(() => new OdinWs()).toThrow(OdinWsError);
    } finally {
      (globalThis as { WebSocket?: unknown }).WebSocket = original;
    }
  });

  it("does nothing until something is subscribed", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(ws.state).toBe("idle");
    expect(getToken).not.toHaveBeenCalled();
    expect(FakeSocket.all).toHaveLength(0);
  });
});

describe("OdinWs connection", () => {
  it("batches subscriptions into one token, connects to the env's gateway and sends auth first", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ env: "dev", WebSocket: FakeSocket, getToken });
    ws.subscribe(TRADES, vi.fn());
    ws.subscribe(BTC, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledWith([TRADES, BTC]);

    const socket = latest();
    expect(socket.url).toBe("wss://ws-dev.odin.fun/ws");
    expect(socket.url).not.toContain("anon");
    socket.open();
    expect(socket.sent).toEqual([{ type: "auth", data: { token: "anon1" } }]);
    expect(ws.state).toBe("connecting");

    socket.receive({ type: "auth_ack" });
    expect(ws.state).toBe("open");
    expect(socket.last("subscribe")).toEqual({
      type: "subscribe",
      data: { channels: [TRADES, BTC] },
    });
  });

  it("subscribes anyway when auth_ack never comes", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    latest().open();
    expect(latest().types()).toEqual(["auth"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(latest().types()).toEqual(["auth", "subscribe"]);
  });

  it("delivers typed messages with amounts as bigint and drops repeats", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket, handler } = await openWith(ws);
    socket.receive({ type: "subscription_ack", data: { subscribed: [TRADES] } });
    const frame =
      `{"type":"message","channel":"${TRADES}","seq":3,"ts":1700000000000,` +
      `"data":{"kind":"created","trade":{"id":"1","amount_btc":12345678901234567890,` +
      `"amount_token":5,"price":7,"buy":true},"token":null}}`;
    socket.receive(frame);
    socket.receive(frame); // same seq
    expect(handler).toHaveBeenCalledTimes(1);
    const msg = handler.mock.calls[0][0];
    expect(msg).toMatchObject({ channel: TRADES, kind: "created", seq: 3, ts: 1700000000000 });
    expect(msg.data.trade.amount_btc).toBe(12345678901234567890n);
    expect(msg.data.trade.amount_token).toBe(5n);
    expect(msg.data.token).toBeNull();
  });

  it("re-casts token amounts, holder totals included, to bigint", async () => {
    const TOKEN = odinChannels.tokenUpdates("2jjj");
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const handler = vi.fn();
    const { socket } = await openWith(ws, TOKEN, handler);
    socket.receive({ type: "subscription_ack", data: { subscribed: [TOKEN] } });
    socket.receive(
      `{"type":"message","channel":"${TOKEN}","seq":1,"data":{"kind":"updated","token":` +
        `{"id":"2jjj","total_supply":21000000000000000000000,"holder_top":12345678901234567890,` +
        `"holder_dev":42,"holder_count":7}}}`
    );
    const data = handler.mock.calls[0][0].data;
    expect(data.total_supply).toBe(21000000000000000000000n);
    expect(data.holder_top).toBe(12345678901234567890n);
    expect(data.holder_dev).toBe(42n);
    expect(data.holder_count).toBe(7);
  });

  it("parses balances and the BTC price", async () => {
    const BAL = odinChannels.userBalances("p");
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const balances = vi.fn();
    const price = vi.fn();
    ws.subscribe(BAL, balances);
    const { socket } = await openWith(ws, BTC, price);
    socket.receive({
      type: "message", channel: BAL, seq: 1,
      data: { kind: "balance", token: "lp_X", tokenid: "X", balance: "1000" },
    });
    socket.receive({
      type: "message", channel: BTC, seq: 2,
      data: { kind: "updated", price: { symbol: "btc", amount: 67123.5, datetime: "2026-12-03T00:00:00Z" } },
    });
    expect(balances.mock.calls[0][0].data).toEqual({ token: "lp_X", tokenid: "X", balance: 1000n });
    expect(price.mock.calls[0][0].data.amount).toBe(67123.5);
  });

  it("drops malformed frames and keeps going when a handler throws", async () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const good = vi.fn();
    ws.subscribe(TRADES, () => {
      throw new Error("app bug");
    });
    const { socket } = await openWith(ws, TRADES, good);
    socket.receive("not json");
    socket.receive({ type: "something_new" });
    socket.receive({ type: "message", channel: TRADES, seq: 1, data: { kind: "created", trade: { id: "1" }, token: null } });
    expect(good).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      "odin-connect/ws: a callback threw",
      expect.objectContaining({ message: "app bug" })
    );
  });

  it("reconnects with backoff and subscribes again, accepting seq from 1", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const { socket, handler } = await openWith(ws);
    socket.receive({ type: "message", channel: TRADES, seq: 9, data: { kind: "created", trade: { id: "1" }, token: null } });

    socket.drop();
    expect(ws.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.all).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const next = latest();
    expect(next).not.toBe(socket);
    next.drop();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    const third = latest();
    third.open();
    third.receive({ type: "auth_ack" });
    expect(third.types()).toEqual(["auth", "subscribe"]);
    expect(getToken).toHaveBeenCalledTimes(1); // the token is still good
    third.receive({ type: "message", channel: TRADES, seq: 1, data: { kind: "created", trade: { id: "2" }, token: null } });
    expect(handler).toHaveBeenCalledTimes(2);
  });

  it("closes a connection that stops answering heartbeats", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket } = await openWith(ws);
    socket.autoPong = false;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.last("heartbeat")).toEqual({ type: "heartbeat" });
    socket.receive({ type: "pong" });
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(socket.closed).toBe(true);
    expect(ws.state).toBe("reconnecting");
  });

  it("closes the connection when the last subscription goes", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket, off } = await openWith(ws);
    off();
    expect(socket.last("unsubscribe")).toEqual({ type: "unsubscribe", data: { channels: [TRADES] } });
    expect(socket.closed).toBe(true);
    expect(ws.state).toBe("idle");
  });

  it("close() is final", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket } = await openWith(ws);
    ws.close();
    expect(socket.closed).toBe(true);
    expect(ws.state).toBe("closed");
    expect(() => ws.subscribe(BTC, vi.fn())).toThrow(OdinWsError);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });
});

describe("OdinWs tokens", () => {
  it("reports channels the token denies or leaves out, and doesn't subscribe them", async () => {
    const PRIV = odinChannels.userBalances("someone");
    const getToken = vi.fn(async () =>
      token([TRADES], {
        denied: [{ channel: PRIV, code: "UNAUTHORIZED", message: "Log in" }],
      })
    );
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const onDenied = vi.fn();
    const onDeniedBtc = vi.fn();
    ws.subscribe(PRIV, vi.fn(), { onDenied });
    ws.subscribe(BTC, vi.fn(), { onDenied: onDeniedBtc });
    const { socket } = await openWith(ws);
    expect(onDenied).toHaveBeenCalledWith({ channel: PRIV, code: "UNAUTHORIZED", message: "Log in" });
    expect(onDeniedBtc).toHaveBeenCalledWith(expect.objectContaining({ channel: BTC, code: "UNAUTHORIZED" }));
    expect(socket.last("subscribe")).toEqual({ type: "subscribe", data: { channels: [TRADES] } });

    // A second handler on a refused channel hears about it too, and nothing is re-requested.
    const late = vi.fn();
    ws.subscribe(PRIV, vi.fn(), { onDenied: late });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(late).toHaveBeenCalledTimes(1);
    expect(getToken).toHaveBeenCalledTimes(1);
  });

  it("treats channels missing from subscription_ack as refused by the gateway", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const onDenied = vi.fn();
    ws.subscribe(BTC, vi.fn(), { onDenied });
    const { socket } = await openWith(ws);
    socket.receive({ type: "subscription_ack", subscribed: [TRADES] });
    expect(onDenied).toHaveBeenCalledWith(expect.objectContaining({ channel: BTC, code: "REJECTED" }));
  });

  it("asks for a wider token when a channel is added, and presents it on the open connection", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const { socket } = await openWith(ws);
    ws.subscribe(BTC, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    expect(getToken).toHaveBeenLastCalledWith([TRADES, BTC]);
    expect(socket.last("auth")).toEqual({ type: "auth", data: { token: "anon2" } });
    // BTC waits for the new token's ack.
    expect(socket.sent.filter((f) => f.type === "subscribe")).toHaveLength(1);
    socket.receive({ type: "auth_ack" });
    expect(socket.last("subscribe")).toEqual({ type: "subscribe", data: { channels: [BTC] } });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("doesn't subscribe on the ack of an older, narrower token", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    const socket = latest();
    socket.open(); // auth anon1, unanswered
    ws.subscribe(BTC, vi.fn());
    await vi.advanceTimersByTimeAsync(250); // auth anon2
    expect(socket.types()).toEqual(["auth", "auth"]);
    socket.receive({ type: "auth_ack" }); // answers anon1
    expect(socket.types()).toEqual(["auth", "auth"]);
    socket.receive({ type: "auth_ack" }); // answers anon2
    expect(socket.last("subscribe")).toEqual({ type: "subscribe", data: { channels: [TRADES, BTC] } });
  });

  it("renews 30-35 s before expiry and re-authenticates in place", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const { socket } = await openWith(ws);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 35_000 - 250 - 1);
    expect(getToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_002);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(socket.last("auth")).toEqual({ type: "auth", data: { token: "anon2" } });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("retries a failed token request after 5 s, doubling", async () => {
    const getToken = vi
      .fn()
      .mockRejectedValueOnce(new Error("503"))
      .mockRejectedValueOnce(new Error("429"))
      .mockImplementation(async (c: string[]) => token(c));
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    expect(getToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(getToken).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(getToken).toHaveBeenCalledTimes(3);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("fetches a new token when the gateway refuses one, and degrades after 3 in a row", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const { socket } = await openWith(ws);
    for (let i = 0; i < 2; i++) {
      socket.receive({ type: "auth_error", data: { code: "invalid_token" } });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(getToken).toHaveBeenCalledTimes(3);
    socket.receive({ type: "auth_error", code: "invalid_token" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ws.state).toBe("degraded");
    expect(getToken).toHaveBeenCalledTimes(3);

    ws.reconnect();
    await vi.advanceTimersByTimeAsync(250);
    expect(getToken).toHaveBeenCalledTimes(4);
  });

  it("re-sends the same token after a rate-limited auth", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const { socket } = await openWith(ws);
    const auths = () => socket.sent.filter((f) => f.type === "auth").length;
    socket.receive({ type: "auth_error", code: "rate_limited" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(auths()).toBe(2);
    expect(socket.last("auth")).toEqual({ type: "auth", data: { token: "anon1" } });
    expect(getToken).toHaveBeenCalledTimes(1);
  });
});

describe("OdinWs review fixes", () => {
  it("connects with a fresh token when the device clock runs ahead of the server's", async () => {
    // Server expiry 10 s ahead of local time: already inside the renewal lead.
    const getToken = vi.fn(async (c: readonly string[]) => token([...c], { ttlMs: 10_000 }));
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    expect(getToken).toHaveBeenCalledTimes(1);
    expect(FakeSocket.all).toHaveLength(1);
    ws.close();
  });

  it("delivers a message with seq 0, also after a reconnect", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket, handler } = await openWith(ws);
    const frame = { type: "message", channel: TRADES, seq: 0, data: { kind: "created", trade: { id: "1" }, token: null } };
    socket.receive(frame);
    expect(handler).toHaveBeenCalledTimes(1);
    socket.receive(frame);
    expect(handler).toHaveBeenCalledTimes(1);

    socket.drop();
    await vi.advanceTimersByTimeAsync(1_000);
    const next = latest();
    expect(next).not.toBe(socket);
    next.open();
    next.receive({ type: "auth_ack", data: { exp: 0 } });
    next.receive(frame);
    expect(handler).toHaveBeenCalledTimes(2);
    ws.close();
  });

  it("keeps the socket when an auth error frame degrades the client", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket, handler } = await openWith(ws);
    for (let i = 0; i < 2; i++) {
      socket.receive({ type: "auth_error", code: "invalid_token" });
      await vi.advanceTimersByTimeAsync(0);
    }
    socket.receive({ type: "error", code: "unauthorized_auth" });
    expect(ws.state).toBe("degraded");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(socket.closed).toBe(false);
    expect(FakeSocket.all).toHaveLength(1);
    socket.receive({ type: "message", channel: TRADES, seq: 1, data: { kind: "created", trade: { id: "1" }, token: null } });
    expect(handler).toHaveBeenCalledTimes(1);
    ws.close();
  });

  it("doesn't report an earlier denial after close()", async () => {
    const PRIV = odinChannels.userBalances("someone");
    const getToken = vi.fn(async () => token([TRADES]));
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    ws.subscribe(PRIV, vi.fn());
    await openWith(ws);
    const late = vi.fn();
    ws.subscribe(PRIV, vi.fn(), { onDenied: late });
    ws.close();
    await vi.advanceTimersByTimeAsync(0);
    expect(late).not.toHaveBeenCalled();
  });

  it("drops a balance message without a usable balance", async () => {
    const BAL = odinChannels.userBalances("p");
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const balances = vi.fn();
    const { socket } = await openWith(ws, BAL, balances);
    socket.receive({ type: "message", channel: BAL, seq: 1, data: { kind: "balance", token: "X", tokenid: "X" } });
    socket.receive({ type: "message", channel: BAL, seq: 2, data: { kind: "balance", token: "X", tokenid: "X", balance: "1.5" } });
    socket.receive({ type: "message", channel: BAL, seq: 3, data: { kind: "balance", tokenid: "X", balance: "1" } });
    expect(balances).not.toHaveBeenCalled();
    socket.receive({ type: "message", channel: BAL, seq: 4, data: { kind: "balance", token: "X", tokenid: "X", balance: "1" } });
    expect(balances).toHaveBeenCalledTimes(1);
    ws.close();
  });
});

describe("OdinWs PR #50 review fixes", () => {
  const msg = (channel: string, seq: number) => ({
    type: "message",
    channel,
    seq,
    data: { kind: "created", trade: { id: String(seq) }, token: null },
  });

  it("leaves degraded and reconnects when the connection drops", async () => {
    const getToken = grantAll();
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    const { socket } = await openWith(ws);
    for (let i = 0; i < 2; i++) {
      socket.receive({ type: "auth_error", code: "invalid_token" });
      await vi.advanceTimersByTimeAsync(0);
    }
    socket.receive({ type: "error", code: "unauthorized_auth" });
    expect(ws.state).toBe("degraded");
    expect(getToken).toHaveBeenCalledTimes(3);

    socket.drop();
    expect(ws.state).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(getToken).toHaveBeenCalledTimes(4);
    const next = latest();
    expect(next).not.toBe(socket);
    next.open();
    next.receive({ type: "auth_ack" });
    expect(ws.state).toBe("open");
    ws.close();
  });

  it("times out each subscribe batch on its own deadline", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const { socket } = await openWith(ws); // batch [TRADES], ack lost
    await vi.advanceTimersByTimeAsync(4_000);
    const onDenied = vi.fn();
    ws.subscribe(BTC, vi.fn(), { onDenied });
    await vi.advanceTimersByTimeAsync(250);
    socket.receive({ type: "auth_ack" });
    expect(socket.last("subscribe")).toEqual({ type: "subscribe", data: { channels: [BTC] } });
    // The first batch times out; the second, sent ~4 s later, still waits.
    await vi.advanceTimersByTimeAsync(1_000);
    socket.receive({ type: "subscription_ack", subscribed: [] });
    expect(onDenied).toHaveBeenCalledWith(expect.objectContaining({ channel: BTC, code: "REJECTED" }));
    ws.close();
  });

  it("doesn't charge an empty ack to the wrong batch while several wait", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    const onDeniedTrades = vi.fn();
    const trades = vi.fn();
    ws.subscribe(TRADES, trades, { onDenied: onDeniedTrades });
    const { socket } = await openWith(ws, BTC); // batch [TRADES, BTC], ack lost
    const ETH = odinChannels.tokenTrades("eth");
    ws.subscribe(ETH, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    socket.receive({ type: "auth_ack" }); // batch [ETH]
    socket.receive({ type: "subscription_ack", subscribed: [] });
    expect(onDeniedTrades).not.toHaveBeenCalled();
    socket.receive(msg(TRADES, 1));
    expect(trades).toHaveBeenCalledTimes(1);
    ws.close();
  });

  it("renews on time when the device clock runs behind the server's", async () => {
    // Clock 6 minutes behind: a 5-minute token looks like it lives 11.
    const getToken = vi.fn(async (c: readonly string[]) => token([...c], { ttlMs: 11 * 60_000 }));
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    await openWith(ws);
    expect(getToken).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 30_000);
    expect(getToken).toHaveBeenCalledTimes(2);
    ws.close();
  });

  it("a login never pushes a streaming channel out of the 32", async () => {
    const BAL = odinChannels.userBalances("p");
    const anon = vi.fn(async (c: readonly string[]) =>
      token(c.filter((x) => x !== BAL), {
        denied: c.includes(BAL) ? [{ channel: BAL, code: "UNAUTHORIZED", message: "Log in" }] : [],
      })
    );
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: anon });
    const onDeniedBal = vi.fn();
    ws.subscribe(BAL, vi.fn(), { onDenied: onDeniedBal });
    await vi.advanceTimersByTimeAsync(250);
    expect(onDeniedBal).toHaveBeenCalledWith(expect.objectContaining({ code: "UNAUTHORIZED" }));

    const channels = Array.from({ length: 32 }, (_, i) => odinChannels.tokenTrades(`t${i}`));
    const handlers = channels.map(() => ({ handler: vi.fn(), onDenied: vi.fn() }));
    channels.forEach((c, i) => ws.subscribe(c, handlers[i].handler, { onDenied: handlers[i].onDenied }));
    await vi.advanceTimersByTimeAsync(250);
    const socket = latest();
    socket.open();
    socket.receive({ type: "auth_ack" });
    socket.receive({ type: "subscription_ack", subscribed: channels });

    ws.setUser({ getWsToken: grantAll("user") });
    await vi.advanceTimersByTimeAsync(0);
    for (const h of handlers) expect(h.onDenied).not.toHaveBeenCalled();
    expect(onDeniedBal).toHaveBeenLastCalledWith(expect.objectContaining({ code: "TOO_MANY_CHANNELS" }));
    socket.receive(msg(channels[31], 1));
    expect(handlers[31].handler).toHaveBeenCalledTimes(1);
    ws.close();
  });
});

describe("OdinWs PR #50 review nits", () => {
  it("lets a token request in flight land when more channels arrive, then asks for a wider one", async () => {
    const resolvers: ((t: WsToken) => void)[] = [];
    const calls: string[][] = [];
    const getToken = vi.fn((c: readonly string[]) => {
      calls.push([...c]);
      return new Promise<WsToken>((r) => resolvers.push(r));
    });
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken });
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    ws.subscribe(BTC, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    expect(getToken).toHaveBeenCalledTimes(1);

    resolvers[0](token([TRADES], { name: "first" }));
    await vi.advanceTimersByTimeAsync(0);
    const socket = latest();
    socket.open();
    expect(socket.last("auth")).toEqual({ type: "auth", data: { token: "first" } });
    await vi.advanceTimersByTimeAsync(250);
    expect(calls[1]).toEqual([TRADES, BTC]);
    ws.close();
  });

  it("never sends a heartbeat before the first auth frame", async () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    const socket = latest();
    let resolveUser!: (t: WsToken) => void;
    ws.setUser({ getWsToken: vi.fn(() => new Promise<WsToken>((r) => (resolveUser = r))) });
    socket.open(); // the anonymous token was dropped: nothing to present yet
    await vi.advanceTimersByTimeAsync(20_000);
    expect(socket.sent).toEqual([]);

    resolveUser(token([TRADES], { name: "user1" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.types()[0]).toBe("auth");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(socket.types()).toContain("heartbeat");
    ws.close();
  });
});

describe("OdinWs.setUser", () => {
  it("logging in swaps the token on the open connection", async () => {
    const anon = grantAll("anon");
    const user = { getWsToken: grantAll("user") };
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: anon });
    const { socket } = await openWith(ws);
    ws.setUser(user);
    ws.setUser(user); // same user: no-op
    await vi.advanceTimersByTimeAsync(0);
    expect(user.getWsToken).toHaveBeenCalledTimes(1);
    expect(user.getWsToken).toHaveBeenCalledWith([TRADES]);
    expect(socket.last("auth")).toEqual({ type: "auth", data: { token: "user1" } });
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("retries channels refused to the anonymous token once a user is set", async () => {
    const BAL = odinChannels.userBalances("p");
    const anon = vi.fn(async (c: readonly string[]) =>
      token(c.filter((x) => x !== BAL), {
        denied: [{ channel: BAL, code: "UNAUTHORIZED", message: "Log in" }],
      })
    );
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: anon });
    const onDenied = vi.fn();
    ws.subscribe(BAL, vi.fn(), { onDenied });
    const { socket } = await openWith(ws);
    expect(onDenied).toHaveBeenCalledTimes(1);

    ws.setUser({ getWsToken: grantAll("user") });
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ type: "auth_ack" });
    expect(socket.last("subscribe")).toEqual({ type: "subscribe", data: { channels: [BAL] } });
  });

  it("logging out reconnects with an anonymous token and reports lost channels", async () => {
    const BAL = odinChannels.userBalances("p");
    const anon = vi.fn(async (c: readonly string[]) =>
      token(c.filter((x) => x !== BAL), {
        denied: [{ channel: BAL, code: "UNAUTHORIZED", message: "Log in" }],
      })
    );
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: anon });
    ws.setUser({ getWsToken: grantAll("user") });
    const onDenied = vi.fn();
    const balances = vi.fn();
    ws.subscribe(BAL, balances, { onDenied });
    const { socket } = await openWith(ws);
    expect(socket.last("auth")).toEqual({ type: "auth", data: { token: "user1" } });

    ws.setUser(null);
    expect(socket.closed).toBe(true);
    // Anything still arriving on the old socket is ignored.
    socket.receive({ type: "message", channel: BAL, seq: 1, data: { kind: "balance", token: "X", tokenid: "X", balance: "1" } });
    expect(balances).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(onDenied).toHaveBeenCalledWith(expect.objectContaining({ channel: BAL, code: "UNAUTHORIZED" }));
    const next = latest();
    expect(next).not.toBe(socket);
    next.open();
    expect(next.last("auth")).toEqual({ type: "auth", data: { token: "t1" } });
  });

  it("ignores a token that arrives for the previous user", async () => {
    let resolveOld!: (t: WsToken) => void;
    const old = { getWsToken: vi.fn(() => new Promise<WsToken>((r) => (resolveOld = r))) };
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    ws.setUser(old);
    ws.subscribe(TRADES, vi.fn());
    await vi.advanceTimersByTimeAsync(250);
    ws.setUser(null);
    await vi.advanceTimersByTimeAsync(0);
    resolveOld(token([TRADES], { name: "stale" }));
    await vi.advanceTimersByTimeAsync(0);
    latest().open();
    expect(latest().last("auth")).toEqual({ type: "auth", data: { token: "anon1" } });
  });
});

describe("odinChannels", () => {
  it("builds the agreed names", () => {
    expect(odinChannels.tokenTrades("2jjj")).toBe("odin.2jjj.token-trades");
    expect(odinChannels.userBalances("abc-def")).toBe("odin.abc-def.user-balances");
    expect(odinChannels.communityCommentsPrivate("c")).toBe("odin.c.community-comments-private");
    expect(odinChannels.allTrades()).toBe("odin.all.trade");
    expect(odinChannels.btcPrice()).toBe("odin.btc.price");
  });

  it("rejects ids that would form another channel", () => {
    expect(() => odinChannels.tokenTrades("")).toThrow(OdinWsError);
    expect(() => odinChannels.tokenTrades("a.b")).toThrow(
      expect.objectContaining({ code: "invalid_channel" })
    );
  });
});

describe("message types", () => {
  it("follow the channel name", () => {
    const ws = new OdinWs({ WebSocket: FakeSocket, getToken: grantAll() });
    ws.subscribe(odinChannels.tokenTrades("x"), (m) => {
      expectTypeOf(m.data.trade.amount_btc).toEqualTypeOf<bigint>();
    });
    ws.subscribe(odinChannels.userBalances("p"), (m) => {
      expectTypeOf(m.kind).toEqualTypeOf<"balance">();
      expectTypeOf(m.data.balance).toEqualTypeOf<bigint>();
    });
    ws.subscribe(odinChannels.tokenComments("x"), (m) => {
      if (m.kind === "banned") expectTypeOf(m.data.is_banned).toEqualTypeOf<boolean>();
    });
    ws.subscribe(odinChannels.allTokenPosts(), (m) => {
      expectTypeOf(m.data).toEqualTypeOf<Record<string, unknown>>();
    });
    ws.close();
  });
});
