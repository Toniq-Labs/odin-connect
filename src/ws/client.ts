import { OdinApi } from "../api/api";
import { WS_GATEWAY_ENV } from "../core/constants";
import type { Environment } from "../core/models/environment";
import type { WsToken, WsTokenDenialCode } from "../core/models/ws";
import { OdinWsError } from "./errors";
import { ClientFrame, parseFrame, ServerFrame } from "./frames";
import { OdinWsMessage, toMessage } from "./messages";

// Timings follow odin.fun's own client (odin/src/app/services/odin-socket.ts).
/** Subscription changes within this window share one token request. */
const TOKEN_DEBOUNCE_MS = 250;
/** Renew this long (plus jitter) before the token expires… */
const TOKEN_RENEWAL_LEAD_MS = 30_000;
const TOKEN_RENEWAL_JITTER_MS = 5_000;
/** …but never sooner than this after getting it. */
const TOKEN_MIN_RENEWAL_MS = 30_000;
/**
 * Tokens live about 5 minutes. Their expiry is server time, so a device clock
 * that runs behind would make them look longer-lived: the client counts at
 * most this long from when a token arrived.
 */
const TOKEN_MAX_LIFETIME_MS = 5 * 60_000;
/** A failed token request retries after 5 s, doubling up to 60 s. */
const TOKEN_RETRY_BASE_MS = 5_000;
const TOKEN_RETRY_CAP_MS = 60_000;
/** `POST /ws/token` takes at most this many channels. */
export const MAX_CHANNELS = 32;
/** Reconnect after 1 s, doubling up to 30 s. */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_CAP_MS = 30_000;
const HEARTBEAT_INTERVAL_MS = 10_000;
const PONG_TIMEOUT_MS = 5_000;
/** An auth frame unanswered this long is taken as accepted. */
const AUTH_ACK_TIMEOUT_MS = 5_000;
/** A subscribe unanswered this long is taken as accepted (acks get lost). */
const SUBSCRIBE_ACK_TIMEOUT_MS = 5_000;
/** A rate-limited auth frame is sent again after 1 s, doubling up to 30 s. */
const AUTH_RETRY_BASE_MS = 1_000;
const AUTH_RETRY_CAP_MS = 30_000;
/** Refused tokens in a row before the client stops asking (`degraded`). */
const MAX_AUTH_REJECTIONS = 3;

/** The parts of a `WebSocket` the client uses (browser and Node 22+ match). */
export interface OdinWebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: unknown) => void) | null;
  onerror: ((event: unknown) => void) | null;
}

export type OdinWebSocketConstructor = new (url: string) => OdinWebSocketLike;

/** Where the client gets its websocket tokens. */
export type OdinWsTokenSource = (channels: readonly string[]) => Promise<WsToken>;

/** A logged-in user, as `odinConnect.state.user` (a `ConnectedUser`) is. */
export interface OdinWsUser {
  getWsToken(channels: readonly string[]): Promise<WsToken>;
}

export interface OdinWsOptions {
  /** Which Odin env to connect to. Defaults to `"prod"`. `legacy` is not supported. */
  env?: Environment;
  /**
   * A `WebSocket` implementation. Defaults to the global one (browsers and
   * Node 22+). On Node 20, pass one, for example from the `ws` package.
   */
  WebSocket?: OdinWebSocketConstructor;
  /**
   * Where anonymous tokens come from. Defaults to an anonymous
   * `POST /ws/token`. `setUser()` overrides it while a user is set.
   */
  getToken?: OdinWsTokenSource;
}

/**
 * - `idle`: nothing subscribed, no connection.
 * - `connecting`: opening the first connection.
 * - `open`: connected and authenticated.
 * - `reconnecting`: the connection dropped; trying again with backoff.
 * - `degraded`: the gateway refused tokens 3 times in a row. Channels the
 *   connection already has keep streaming; `setUser`, a new subscription or
 *   `reconnect()` try again. If the connection drops, the client goes back
 *   to `reconnecting` and tries again with backoff.
 * - `closed`: `close()` was called. Final.
 */
export type OdinWsState =
  | "idle"
  | "connecting"
  | "open"
  | "reconnecting"
  | "degraded"
  | "closed";

/**
 * Why a channel is not streaming. `INVALID_CHANNEL`, `UNAUTHORIZED` and
 * `FORBIDDEN` come from `POST /ws/token`; `REJECTED` means the gateway
 * dropped the subscription; `TOO_MANY_CHANNELS` means more than 32 channels
 * were open at once.
 */
export type OdinWsDenialCode =
  | WsTokenDenialCode
  | "REJECTED"
  | "TOO_MANY_CHANNELS";

export interface OdinWsDenial {
  channel: string;
  code: OdinWsDenialCode;
  message: string;
}

export interface OdinWsSubscribeOptions {
  /**
   * Called when the channel is refused. It is not retried until the user
   * changes (`setUser`) or it is subscribed again after every handler for it
   * unsubscribed. A `TOO_MANY_CHANNELS` refusal is not retried on a user
   * change either, nor when other channels free up: unsubscribe every
   * handler for it and subscribe again.
   */
  onDenied?: (denial: OdinWsDenial) => void;
}

type Subscription = {
  handler: (message: OdinWsMessage) => void;
  onDenied?: (denial: OdinWsDenial) => void;
};

type Entry = {
  subs: Set<Subscription>;
  /**
   * `pending`: waits for a token that covers it and an authenticated
   * connection. `subscribing`: subscribe sent, no ack yet. `active`:
   * streaming. `denied`: refused, see `denial`.
   */
  status: "pending" | "subscribing" | "active" | "denied";
  denial?: OdinWsDenial;
  /** Last `seq` delivered on this connection; older or repeated ones are dropped. */
  lastSeq: number;
};

type Timer = ReturnType<typeof setTimeout>;

/** A `subscribe` frame waiting for its `subscription_ack`. */
type SubscribeBatch = {
  channels: string[];
  /** Local time after which it is presumed accepted. */
  deadline: number;
};

/**
 * Live Odin data over the odin-ws gateway. Experimental: the API may change
 * in a minor release until the gateway protocol is versioned.
 *
 * Anonymous by default (public channels). Call `setUser(state.user)` when
 * the user logs in or out to also get their own channels. The client never
 * holds the user's API key, only short-lived tokens for the channels it has
 * open.
 *
 * ```ts
 * const ws = new OdinWs({ env: "prod" });
 * odinConnect.subscribe((s) => ws.setUser(s.user));
 * const off = ws.subscribe(odinChannels.tokenTrades("2jjj"), (msg) => {
 *   console.log(msg.kind, msg.data);
 * });
 * ```
 */
export class OdinWs {
  private readonly _url: string;
  private readonly _WebSocket: OdinWebSocketConstructor;
  private readonly _anonymous: OdinWsTokenSource;
  private _user: OdinWsUser | null = null;

  private _state: OdinWsState = "idle";
  private readonly _stateListeners = new Set<(state: OdinWsState) => void>();
  private readonly _entries = new Map<string, Entry>();

  private _socket: OdinWebSocketLike | null = null;
  /** True once `onopen` ran for the current socket. */
  private _opened = false;
  /** True once the connection had a token acknowledged (or presumed). */
  private _authed = false;
  /** `auth` frames sent on this connection and not answered yet. */
  private _pendingAuths = 0;
  private _reconnectAttempts = 0;
  private _reconnectTimer: Timer | null = null;
  private _heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private _pongTimer: Timer | null = null;
  private _authAckTimer: Timer | null = null;
  private _authRetryTimer: Timer | null = null;
  private _authRetryMs = AUTH_RETRY_BASE_MS;
  private _authRejections = 0;
  private _subscribeBatches: SubscribeBatch[] = [];
  private _subscribeAckTimer: Timer | null = null;

  private _token: WsToken | null = null;
  /** Local time the current token arrived (its expiry is server time). */
  private _tokenReceivedAt = 0;
  /** Local time the current token expires, capped at `TOKEN_MAX_LIFETIME_MS`. */
  private _tokenExpiresAt = 0;
  /** Bumped whenever an in-flight token request must be ignored. */
  private _tokenGeneration = 0;
  private _tokenInFlight = false;
  /** A wider token was wanted while one was in flight: ask once it lands. */
  private _tokenWanted = false;
  private _tokenRetryAttempts = 0;
  private _tokenDebounceTimer: Timer | null = null;
  private _tokenRenewalTimer: Timer | null = null;
  private _tokenRetryTimer: Timer | null = null;

  constructor(options: OdinWsOptions = {}) {
    const env = options.env ?? "prod";
    const url = WS_GATEWAY_ENV[env];
    if (!url) {
      throw new OdinWsError(
        "unsupported_env",
        `odin-connect/ws does not support the "${env}" env`
      );
    }
    const WebSocketImpl =
      options.WebSocket ??
      (globalThis as { WebSocket?: OdinWebSocketConstructor }).WebSocket;
    if (!WebSocketImpl) {
      throw new OdinWsError(
        "no_websocket",
        "No WebSocket implementation found: pass one in the WebSocket option"
      );
    }
    this._url = url;
    this._WebSocket = WebSocketImpl;
    if (options.getToken) {
      this._anonymous = options.getToken;
    } else {
      const api = new OdinApi({ env });
      this._anonymous = (channels) => api.getWsToken(channels);
    }
  }

  // ---- public API -----------------------------------------------------------

  get state(): OdinWsState {
    return this._state;
  }

  /** Listen for `state` changes. Returns a function that stops listening. */
  onStateChange(listener: (state: OdinWsState) => void): () => void {
    this._stateListeners.add(listener);
    return () => {
      this._stateListeners.delete(listener);
    };
  }

  /**
   * Use `user`'s tokens (its own channels too), or anonymous ones for
   * `null`. Pass `odinConnect.state.user` on every state change; the same
   * user again is a no-op. Logging in keeps the connection; logging out or
   * switching users reconnects, so nothing of the previous user's keeps
   * arriving.
   */
  setUser(user: OdinWsUser | null): void {
    if (this._state === "closed" || user === this._user) return;
    const previous = this._user;
    this._user = user;
    this._authRejections = 0;
    if (this._state === "degraded") this.setState(this._socket ? "connecting" : "idle");
    this.dropToken();
    // A new identity may be granted what the old one was refused.
    for (const entry of this._entries.values()) {
      if (entry.status === "denied" && entry.denial?.code !== "TOO_MANY_CHANNELS") {
        entry.status = "pending";
        entry.denial = undefined;
      }
    }
    if (previous && this._socket) {
      this.dropSocket();
      this.setState("connecting");
    }
    if (this.requestableChannels().length > 0) void this.fetchToken();
    else this.update();
  }

  /**
   * Receive messages on `channel` (build it with `odinChannels`). Returns a
   * function that unsubscribes. Several handlers may share a channel.
   */
  subscribe<C extends string>(
    channel: C,
    handler: (message: OdinWsMessage<C>) => void,
    options: OdinWsSubscribeOptions = {}
  ): () => void {
    if (this._state === "closed") {
      throw new OdinWsError("closed", "This OdinWs was closed");
    }
    const sub: Subscription = {
      handler: handler as (message: OdinWsMessage) => void,
      onDenied: options.onDenied,
    };
    let entry = this._entries.get(channel);
    if (entry) {
      entry.subs.add(sub);
      if (entry.status === "denied" && entry.denial) {
        const denial = entry.denial;
        const current = entry;
        queueMicrotask(() => {
          if (
            this._state !== "closed" &&
            this._entries.get(channel) === current &&
            current.subs.has(sub)
          ) {
            safeCall(sub.onDenied, denial);
          }
        });
      }
    } else {
      entry = { subs: new Set([sub]), status: "pending", lastSeq: -1 };
      this._entries.set(channel, entry);
      if (this._state === "degraded") {
        this._authRejections = 0;
        this.setState(this._socket ? "connecting" : "idle");
      }
      this.scheduleTokenRequest();
    }

    let done = false;
    return () => {
      if (done) return;
      done = true;
      const current = this._entries.get(channel);
      if (!current?.subs.delete(sub) || current.subs.size > 0) return;
      this._entries.delete(channel);
      if (
        (current.status === "active" || current.status === "subscribing") &&
        this._socket &&
        this._authed
      ) {
        this.send({ type: "unsubscribe", data: { channels: [channel] } });
      }
      this.update();
    };
  }

  /** Close the connection and drop every subscription. Final. */
  close(): void {
    if (this._state === "closed") return;
    this._entries.clear();
    this.dropToken();
    this.dropSocket();
    this.clearTimer("_reconnectTimer");
    this.setState("closed");
    this._stateListeners.clear();
  }

  /** Reconnect now, skipping any backoff, and retry refused tokens. */
  reconnect(): void {
    if (this._state === "closed") {
      throw new OdinWsError("closed", "This OdinWs was closed");
    }
    this._authRejections = 0;
    this._reconnectAttempts = 0;
    this.clearTimer("_reconnectTimer");
    this.dropSocket();
    this.setState("connecting");
    this.update();
  }

  // ---- state ---------------------------------------------------------------

  private setState(state: OdinWsState): void {
    if (this._state === state || this._state === "closed") return;
    this._state = state;
    for (const listener of [...this._stateListeners]) safeCall(listener, state);
  }

  /**
   * Channels that want a token: open and not refused, at most 32. Channels
   * already streaming (or being subscribed) come first, so a channel that
   * becomes pending again, say on login, never pushes out a live one.
   */
  private requestableChannels(): string[] {
    const live: string[] = [];
    const pending: [string, Entry][] = [];
    for (const [channel, entry] of this._entries) {
      if (entry.status === "active" || entry.status === "subscribing") {
        live.push(channel);
      } else if (entry.status === "pending") {
        pending.push([channel, entry]);
      }
    }
    const channels = live.slice(0, MAX_CHANNELS);
    for (const [channel, entry] of pending) {
      if (channels.length === MAX_CHANNELS) {
        this.deny(entry, {
          channel,
          code: "TOO_MANY_CHANNELS",
          message: `At most ${MAX_CHANNELS} channels can be open at once`,
        });
        continue;
      }
      channels.push(channel);
    }
    return channels;
  }

  /**
   * Bring the connection in line with the subscriptions: close it when
   * nothing is open, ask for a token when one is missing or too narrow,
   * connect, and subscribe what the token covers.
   */
  private update(): void {
    if (this._state === "closed") return;
    const channels = this.requestableChannels();
    if (channels.length === 0) {
      this.dropToken();
      this.dropSocket();
      this.clearTimer("_reconnectTimer");
      this._reconnectAttempts = 0;
      if (this._state !== "degraded") this.setState("idle");
      return;
    }
    if (this._state === "degraded") {
      // No new tokens; keep what the connection already has.
      if (this._socket && this._authed) this.subscribePending();
      return;
    }
    const granted = new Set(this._token?.granted ?? []);
    if (!this._token || channels.some((c) => !granted.has(c))) {
      this.scheduleTokenRequest();
    }
    // Use the token there is, even a narrower one: channels it doesn't cover
    // wait for the wider token, which is then presented in place.
    if (!this._token) return;
    if (!this._socket) {
      if (!this._reconnectTimer) this.connect();
      return;
    }
    if (this._authed) this.subscribePending();
  }

  // ---- token ---------------------------------------------------------------

  private scheduleTokenRequest(): void {
    if (this._tokenDebounceTimer || this._state === "degraded") return;
    this._tokenDebounceTimer = setTimeout(() => {
      this._tokenDebounceTimer = null;
      const granted = new Set(this._token?.granted ?? []);
      const channels = this.requestableChannels();
      if (this._token && channels.every((c) => granted.has(c))) {
        this.update();
        return;
      }
      if (this._tokenInFlight) {
        // Cancelling the request in flight for a wider one could starve the
        // client when channels keep arriving: let it land, then ask again.
        this._tokenWanted = true;
        return;
      }
      void this.fetchToken();
    }, TOKEN_DEBOUNCE_MS);
  }

  private async fetchToken(): Promise<void> {
    if (this._state === "closed" || this._state === "degraded") return;
    this.clearTimer("_tokenDebounceTimer");
    this.clearTimer("_tokenRetryTimer");
    this.clearTimer("_tokenRenewalTimer");
    const channels = this.requestableChannels();
    if (channels.length === 0) {
      this.update();
      return;
    }
    if (!this._socket && this._state === "idle") this.setState("connecting");
    const generation = ++this._tokenGeneration;
    const source = this._user
      ? (c: readonly string[]) => this._user!.getWsToken(c)
      : this._anonymous;
    this._tokenInFlight = true;
    this._tokenWanted = false;
    let token: WsToken;
    try {
      token = await source(channels);
    } catch {
      if (generation !== this._tokenGeneration) return;
      this._tokenInFlight = false;
      // The retry asks for every channel open by then.
      this._tokenWanted = false;
      const delay = Math.min(
        TOKEN_RETRY_BASE_MS * 2 ** this._tokenRetryAttempts++,
        TOKEN_RETRY_CAP_MS
      );
      this._tokenRetryTimer = setTimeout(() => {
        this._tokenRetryTimer = null;
        void this.fetchToken();
      }, delay);
      return;
    }
    if (generation !== this._tokenGeneration) return;
    this._tokenInFlight = false;
    this._tokenRetryAttempts = 0;
    this.applyToken(token, channels);
    if (this._tokenWanted) {
      this._tokenWanted = false;
      this.update();
    }
  }

  private applyToken(token: WsToken, requested: string[]): void {
    const granted = new Set(token.granted);
    const denials = new Map(token.denied.map((d) => [d.channel, d]));
    const revoked: string[] = [];
    for (const channel of requested) {
      const entry = this._entries.get(channel);
      if (!entry || granted.has(channel)) continue;
      if (entry.status === "active" || entry.status === "subscribing") {
        revoked.push(channel);
      }
      const denial = denials.get(channel);
      this.deny(entry, {
        channel,
        code: denial?.code ?? "UNAUTHORIZED",
        message: denial?.message ?? "Not granted by the websocket token",
      });
    }
    this._token = token;
    const now = Date.now();
    this._tokenReceivedAt = now;
    this._tokenExpiresAt =
      now + Math.min(token.expiresAt.getTime() - now, TOKEN_MAX_LIFETIME_MS);
    this.scheduleRenewal();

    if (this._socket && this._opened) {
      if (revoked.length > 0 && this._authed) {
        this.send({ type: "unsubscribe", data: { channels: revoked } });
      }
      this.presentToken();
    } else if (!this._socket) {
      this.update();
    }
    // Otherwise the socket is still opening, and onopen presents this token.
  }

  private scheduleRenewal(): void {
    this.clearTimer("_tokenRenewalTimer");
    const lead = TOKEN_RENEWAL_LEAD_MS + Math.random() * TOKEN_RENEWAL_JITTER_MS;
    const delay = Math.max(
      this._tokenExpiresAt - Date.now() - lead,
      TOKEN_MIN_RENEWAL_MS
    );
    this._tokenRenewalTimer = setTimeout(() => {
      this._tokenRenewalTimer = null;
      void this.fetchToken();
    }, delay);
  }

  /** Forget the token and cancel its renewal, retries and any request in flight. */
  private dropToken(): void {
    this._token = null;
    this._tokenGeneration++;
    this._tokenInFlight = false;
    this._tokenWanted = false;
    this._tokenRetryAttempts = 0;
    this.clearTimer("_tokenDebounceTimer");
    this.clearTimer("_tokenRenewalTimer");
    this.clearTimer("_tokenRetryTimer");
  }

  private tokenUsable(): boolean {
    if (this._token === null) return false;
    const now = Date.now();
    // A token that just arrived is good even when the device clock runs ahead
    // of the server's and its expiry already looks past: re-checking it
    // against the local clock would fetch tokens in a loop.
    return (
      now - this._tokenReceivedAt < TOKEN_RENEWAL_LEAD_MS / 2 ||
      this._tokenExpiresAt - now > TOKEN_RENEWAL_LEAD_MS / 2
    );
  }

  // ---- connection ----------------------------------------------------------

  private connect(): void {
    if (this._socket || this._state === "closed") return;
    if (!this.tokenUsable()) {
      if (!this._tokenInFlight) void this.fetchToken();
      return;
    }
    if (this._state === "idle") this.setState("connecting");
    let socket: OdinWebSocketLike;
    try {
      socket = new this._WebSocket(this._url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this._socket = socket;
    this._opened = false;
    this._authed = false;
    this._pendingAuths = 0;

    socket.onopen = () => {
      if (this._socket !== socket) return;
      this._opened = true;
      // Heartbeats start with the first auth frame (presentToken): the
      // gateway expects auth first, and the token may still be on its way.
      this.presentToken();
    };
    socket.onmessage = (event) => {
      if (this._socket !== socket) return;
      const frame = parseFrame(event.data);
      if (frame) this.handleFrame(frame);
    };
    socket.onerror = () => {
      // onclose follows and drives the retry.
    };
    socket.onclose = () => {
      if (this._socket !== socket) return;
      this.detachSocket();
      this.onConnectionLost();
    };
  }

  /**
   * Send the token as an `auth` frame. Channels it adds are subscribed only
   * once every `auth` frame sent so far is answered, so an ack for an older,
   * narrower token can't let them through early.
   */
  private presentToken(): void {
    if (!this._socket || !this._opened || !this._token) return;
    this.clearTimer("_authRetryTimer");
    this._pendingAuths++;
    this.send({ type: "auth", data: { token: this._token.token } });
    if (!this._heartbeatTimer) this.startHeartbeat();
    this.clearTimer("_authAckTimer");
    this._authAckTimer = setTimeout(() => {
      this._authAckTimer = null;
      this._pendingAuths = 0;
      this.onAuthAccepted();
    }, AUTH_ACK_TIMEOUT_MS);
  }

  private onAuthAccepted(): void {
    if (this._pendingAuths > 0) return;
    this.clearTimer("_authAckTimer");
    this._authRetryMs = AUTH_RETRY_BASE_MS;
    this._authed = true;
    if (this._state !== "degraded") this.setState("open");
    this.subscribePending();
  }

  private subscribePending(): void {
    if (!this._socket || !this._token || this._pendingAuths > 0) return;
    const granted = new Set(this._token.granted);
    const channels: string[] = [];
    for (const [channel, entry] of this._entries) {
      if (entry.status === "pending" && granted.has(channel)) {
        entry.status = "subscribing";
        channels.push(channel);
      }
    }
    if (channels.length === 0) return;
    this._subscribeBatches.push({
      channels,
      deadline: Date.now() + SUBSCRIBE_ACK_TIMEOUT_MS,
    });
    this.send({ type: "subscribe", data: { channels } });
    if (!this._subscribeAckTimer) this.armSubscribeAckTimer();
  }

  /** Time out the oldest batch still waiting for its ack, each on its own deadline. */
  private armSubscribeAckTimer(): void {
    this.clearTimer("_subscribeAckTimer");
    const oldest = this._subscribeBatches[0];
    if (!oldest) return;
    this._subscribeAckTimer = setTimeout(() => {
      this._subscribeAckTimer = null;
      const now = Date.now();
      // The ack never came: the subscription most likely registered anyway.
      while (this._subscribeBatches[0] && this._subscribeBatches[0].deadline <= now) {
        const batch = this._subscribeBatches.shift()!;
        for (const channel of batch.channels) {
          const entry = this._entries.get(channel);
          if (entry?.status === "subscribing") entry.status = "active";
        }
      }
      this.armSubscribeAckTimer();
    }, Math.max(oldest.deadline - Date.now(), 0));
  }

  private scheduleReconnect(): void {
    if (this._state === "closed" || this._reconnectTimer) return;
    if (this.requestableChannels().length === 0) {
      this.update();
      return;
    }
    if (this._state !== "degraded") this.setState("reconnecting");
    const delay = Math.min(
      RECONNECT_BASE_MS * 2 ** this._reconnectAttempts++,
      RECONNECT_CAP_MS
    );
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this.connect();
    }, delay);
  }

  /** The connection is gone (closed, or a heartbeat went unanswered). */
  private onConnectionLost(): void {
    if (this._state === "degraded") {
      // Nothing streams any more, so degraded has nothing left to keep:
      // start over, with backoff, instead of sitting there silently.
      this._authRejections = 0;
      this.setState("reconnecting");
    }
    this.scheduleReconnect();
  }

  /** Close the socket without a reconnect. */
  private dropSocket(): void {
    const socket = this._socket;
    if (!socket) return;
    this.detachSocket();
    socket.onopen = socket.onmessage = socket.onclose = socket.onerror = null;
    try {
      socket.close(1000);
    } catch {
      // already closing
    }
  }

  /** Bookkeeping for a connection that is gone: everything re-subscribes on the next one. */
  private detachSocket(): void {
    this._socket = null;
    this._opened = false;
    this._authed = false;
    this._pendingAuths = 0;
    this.stopHeartbeat();
    this.clearTimer("_authAckTimer");
    this.clearTimer("_authRetryTimer");
    this.clearTimer("_subscribeAckTimer");
    this._subscribeBatches = [];
    for (const entry of this._entries.values()) {
      entry.lastSeq = -1;
      if (entry.status === "active" || entry.status === "subscribing") {
        entry.status = "pending";
      }
    }
  }

  private send(frame: ClientFrame): void {
    try {
      this._socket?.send(JSON.stringify(frame));
    } catch {
      // A socket that can't send is about to close; onclose drives the retry.
    }
  }

  // ---- heartbeat -----------------------------------------------------------

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this._heartbeatTimer = setInterval(() => {
      if (this._pongTimer) return;
      this._pongTimer = setTimeout(() => {
        this._pongTimer = null;
        // No pong: the connection is dead even if the socket hasn't noticed.
        this.dropSocket();
        this.onConnectionLost();
      }, PONG_TIMEOUT_MS);
      this.send({ type: "heartbeat" });
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = null;
    this.clearTimer("_pongTimer");
  }

  // ---- frames --------------------------------------------------------------

  private handleFrame(frame: ServerFrame): void {
    switch (frame.type) {
      case "auth_ack":
        this._pendingAuths = Math.max(0, this._pendingAuths - 1);
        this._authRejections = 0;
        this.onAuthAccepted();
        break;
      case "auth_error":
        this.onAuthRefused(frame.code);
        break;
      case "error":
        if (frame.code.includes("auth")) {
          this.onAuthRefused(frame.code);
          // Degraded keeps the channels it already has streaming.
          if (this._state === "degraded") break;
          this.dropSocket();
          this.scheduleReconnect();
        }
        break;
      case "pong":
        this.clearTimer("_pongTimer");
        // The connection round-trips, so the backoff can start over.
        this._reconnectAttempts = 0;
        break;
      case "subscription_ack":
        this.onSubscribeAck(new Set(frame.subscribed));
        break;
      case "message":
        this.deliver(frame);
        break;
      case "unsubscription_ack":
        break;
    }
  }

  private onAuthRefused(code: string): void {
    this._pendingAuths = Math.max(0, this._pendingAuths - 1);
    if (this._pendingAuths === 0) this.clearTimer("_authAckTimer");
    if (code === "rate_limited") {
      // The token is fine; the gateway wants fewer auth frames.
      const delay = this._authRetryMs;
      this._authRetryMs = Math.min(this._authRetryMs * 2, AUTH_RETRY_CAP_MS);
      this.clearTimer("_authRetryTimer");
      this._authRetryTimer = setTimeout(() => {
        this._authRetryTimer = null;
        this.presentToken();
      }, delay);
      return;
    }
    this._authRejections++;
    this.dropToken();
    if (this._authRejections >= MAX_AUTH_REJECTIONS) {
      this.setState("degraded");
      return;
    }
    void this.fetchToken();
  }

  private onSubscribeAck(acked: Set<string>): void {
    for (const channel of acked) {
      const entry = this._entries.get(channel);
      if (entry?.status === "subscribing") entry.status = "active";
    }
    // The gateway drops refused channels silently: whatever this ack's
    // request asked for and the ack leaves out was refused. Acks are matched
    // by content (the oldest batch they overlap). An empty ack (a batch
    // refused whole) can only be matched when one batch is waiting: with
    // more, an earlier batch's ack may have been lost, and denying the wrong
    // batch would stop channels that stream. Those batches time out instead.
    const index =
      acked.size === 0
        ? this._subscribeBatches.length === 1
          ? 0
          : -1
        : this._subscribeBatches.findIndex((batch) =>
            batch.channels.some((channel) => acked.has(channel))
          );
    if (index !== -1) {
      const [batch] = this._subscribeBatches.splice(index, 1);
      for (const channel of batch.channels) {
        const entry = this._entries.get(channel);
        if (acked.has(channel) || entry?.status !== "subscribing") continue;
        this.deny(entry, {
          channel,
          code: "REJECTED",
          message: "The gateway refused the subscription",
        });
      }
    }
    if (index === 0) this.armSubscribeAckTimer();
  }

  private deliver(frame: Extract<ServerFrame, { type: "message" }>): void {
    const entry = this._entries.get(frame.channel);
    if (!entry || entry.status === "denied" || entry.status === "pending") return;
    // seq grows per connection; anything not newer is a repeat.
    if (frame.seq <= entry.lastSeq) return;
    entry.lastSeq = frame.seq;
    // A message means the subscription is live, even if its ack was lost.
    entry.status = "active";
    const message = toMessage(frame);
    if (!message) return;
    for (const sub of [...entry.subs]) safeCall(sub.handler, message);
  }

  private deny(entry: Entry, denial: OdinWsDenial): void {
    entry.status = "denied";
    entry.denial = denial;
    for (const sub of [...entry.subs]) safeCall(sub.onDenied, denial);
  }

  private clearTimer(
    name:
      | "_reconnectTimer"
      | "_pongTimer"
      | "_authAckTimer"
      | "_authRetryTimer"
      | "_subscribeAckTimer"
      | "_tokenDebounceTimer"
      | "_tokenRenewalTimer"
      | "_tokenRetryTimer"
  ): void {
    const timer = this[name];
    if (timer) clearTimeout(timer);
    this[name] = null;
  }
}

/** App callbacks must not break the client or each other. */
function safeCall<T>(fn: ((value: T) => void) | undefined, value: T): void {
  if (!fn) return;
  try {
    fn(value);
  } catch (error) {
    // Reported, not rethrown: an uncaught error would end a Node process.
    console.error("odin-connect/ws: a callback threw", error);
  }
}
