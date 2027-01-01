import { OdinApiClient, Pagination, Sort } from "../api/api";
import {
  DelegationChain,
  DelegationIdentity,
  Ed25519KeyIdentity,
} from "@dfinity/identity";
import { ConnectedUser } from "./connected-user";
import { Environment, ORIGINS } from "../core/models/environment";
import { WindowClient, WindowClientSettings } from "./window";
import {
  ACTIONS,
  actionOutcome,
  OdinCanisterClient,
  NAVIGATED_BACK,
  POPUP_CLOSED,
  quiet,
  SESSION_REVOKED,
  readRejectReason,
  watchPopupClosed,
} from "./canister";
import { SessionStorage } from "./storage";
import { SDK_VERSION, warnIfSdkOutdated } from "./sdk-version";
import {
  ed25519SessionKey,
  generateP256SessionKey,
  HeldSessionKey,
  idbKeyId,
  loadSessionKey,
  SessionKey,
  SessionKeyStore,
  SESSION_KEY_SWEEP_AGE_MS,
  SessionKeyType,
} from "./session-key";
import { isDelegationValid } from "../core/utils/session";
import { OdinLang } from "../core/models/lang";
import { DEFAULT_LANG, normalizeOdinLang } from "../core/utils/lang";
import {
  ConnectMode,
  createRequestId,
  PendingRedirectStorage,
  readFragmentValue,
  RedirectCallOptions,
  RedirectClient,
  toBase64Url,
} from "./redirect";
import {
  CONNECT_PROOF_VERSION,
  PROTOCOL_VERSION,
  SESSION_CHECK_INTERVAL_MS,
} from "../core/constants";
import {
  checkDelegationChain,
  checkProof,
  ConnectResult,
  ConnectVerificationError,
  signClientBinding,
} from "./verify-connect";
import {
  INITIAL_ODIN_STATE,
  OdinAction,
  OdinRequestInput,
  OdinRequestState,
  OdinState,
  OdinStateListener,
  StateStore,
} from "./state";

export interface AppInitOptions {
  name: string;
  icon?: string;
  env?: Environment;
  slug?: string;
  lang?: OdinLang;
  /**
   * How `connect()` and every action reach Odin: `"auto"` (default:
   * redirect in wallet in-app browsers, popup elsewhere), `"popup"` or
   * `"redirect"`. See `ConnectMode`.
   */
  mode?: ConnectMode;
  /**
   * How often, at most, to ask odin-api whether the stored session is still
   * alive, in ms (default `SESSION_CHECK_INTERVAL_MS`, 5 minutes). Checked on
   * page load and when the tab becomes visible or regains focus; all tabs of
   * the app share the timer. `0` checks every time. A logout on odin.fun is
   * noticed at the first load or focus after this time (a tab that just stays
   * focused is not checked again), or at once by any API call that gets a
   * `401`. Only sessions with an API key (`requires_api`) are checked.
   */
  sessionCheckIntervalMs?: number;
  /**
   * The session key of new connects: `"ed25519"` (default, extractable, as in
   * 2.0/2.1) or `"p256"` (non-extractable, kept in IndexedDB). Opt in once the
   * app reads the delegation identity from `state.user` or after `ready()`:
   * with `"p256"` the deprecated `restoreSession()` has no identity after a
   * reload. Stored sessions restore with either setting. See `SessionKeyType`.
   */
  sessionKey?: SessionKeyType;
}

/** A connect result that passed every check, before it is bound to an instance. */
interface VerifiedConnection {
  principal: string;
  chain: DelegationChain | null;
  identity: DelegationIdentity | null;
  /** Only set when `requires_api` was requested; always from odin-api. */
  jwt: string | null;
}

/**
 * What one read of a redirect result produced, shared by every instance:
 * the settled request, plus the verified connection for a connect success.
 */
type RedirectOutcome = {
  request: OdinRequestState;
  connected?: VerifiedConnection;
};

/**
 * Redirect results read on this page load, per `slug:env`. Reading one
 * consumes the URL fragment and the pending request, so a second
 * `OdinConnect` (React StrictMode creates instances twice) would otherwise
 * find nothing. Every instance whose `ready()` starts while the result is
 * still being read (and verified) shares the same outcome, and odin-api is
 * asked once. Once it has settled, it was delivered: an instance created
 * later (e.g. one per route) gets `request: null` and the stored session.
 * The entry is kept for `REDIRECT_RESULT_REUSE_MS` after settling (or until
 * `disconnect()`) so the same fragment is never read twice; only the outcome
 * is kept, never the pending request.
 */
const redirectOutcomes = new Map<
  string,
  { fragment: string; promise: Promise<RedirectOutcome>; settled: boolean }
>();

const REDIRECT_RESULT_REUSE_MS = 10_000;

/**
 * `disconnect()` calls per `slug:env` on this page load. A redirect result
 * that was being read (verified) when `disconnect()` ran is neither stored
 * nor applied: `ready()` captures the count when it starts and checks it
 * before persisting or applying anything. Module-level because instances
 * share the session storage and the redirect outcome. (A popup connect is
 * dropped the same way because `disconnect()` clears `state.request`.)
 */
const disconnects = new Map<string, number>();

/**
 * Session checks in flight, per `slug:env`, so instances sharing a session
 * (e.g. React StrictMode) ask odin-api once. Resolves `true` (alive), `false`
 * (`401`: logged out) or `null` (offline, `5xx`: unknown, not a logout).
 */
const sessionChecks = new Map<
  string,
  { token: string; promise: Promise<boolean | null> }
>();

/**
 * Instances to tell about tab focus / visibility, so they check the session.
 * One `focus` and one `visibilitychange` listener for the page, added with
 * the first instance, instead of one pair per instance that nothing removes.
 * Each instance's handler is held weakly (it lives as long as its instance):
 * an instance the app dropped (HMR, StrictMode's discarded instance, one
 * created per render) can be garbage collected, and is pruned here at the
 * next event.
 */
const activityInstances = new Set<WeakRef<() => void>>();
let activityListening = false;

function notifyActivity(): void {
  if (document.visibilityState === "hidden") return;
  for (const ref of activityInstances) {
    const handler = ref.deref();
    if (handler) {
      handler();
    } else {
      activityInstances.delete(ref);
    }
  }
}

function watchActivity(handler: () => void): void {
  activityInstances.add(new WeakRef(handler));
  if (activityListening) return;
  activityListening = true;
  window.addEventListener("focus", notifyActivity);
  document.addEventListener("visibilitychange", notifyActivity);
}

/** Test helper: how many instances the focus listener still holds. */
export function activityInstanceCount(): number {
  return activityInstances.size;
}

/** Test helper: forget redirect results read so far. Not exported publicly. */
export function resetRedirectOutcomes(): void {
  redirectOutcomes.clear();
}

function hashCode(str: string): string {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = (hash * 31 + str.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36).slice(0, 3).padStart(3, "0");
}

/** `session_pubkey` param: base64url (no padding) of the public key DER. */
function sessionPubkeyParam(sessionKey: SessionKey): string {
  return toBase64Url(new Uint8Array(sessionKey.getPublicKey().toDer()));
}

/**
 * Client clock allowance when telling an expired key from a revoked one: a
 * key within this time of its `exp` counts as expired.
 */
const EXPIRY_SKEW_MS = 5 * 60 * 1000;

/**
 * Whether a JWT's `exp` claim has passed, allowing `EXPIRY_SKEW_MS` for the
 * client's clock. Unreadable or no `exp`: false. Only used to word a logout;
 * odin-api's answer decides whether there is one.
 */
function isTokenExpired(token: string): boolean {
  try {
    const part = token.split(".")[1];
    const json = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    const exp = (JSON.parse(json) as { exp?: unknown }).exp;
    return typeof exp === "number" && exp * 1000 <= Date.now() + EXPIRY_SKEW_MS;
  } catch {
    return false;
  }
}

function slugify(text: string): string {
  const base = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${base}-${hashCode(text)}`;
}

interface BaseConnectOptions extends RedirectCallOptions {
  // options for window.open
  open?: WindowClientSettings;
  // whether to request an auth keys upon connection
  requires_api?: boolean;
}

interface ConnectOptionsWithDelegation extends BaseConnectOptions {
  // whether to request an auth keys upon connection
  requires_delegation: true;
  targets: string[];
}

interface ConnectOptionsWithoutDelegation extends BaseConnectOptions {
  requires_delegation?: false;
  targets?: never;
}

type ConnectOptions =
  ConnectOptionsWithDelegation | ConnectOptionsWithoutDelegation;

interface ConnectionOptions {
  requestId: string;
  requires_api?: boolean;
  requires_delegation?: boolean;
  targets?: readonly string[];
}

interface GetResourcesOptions {
  pagination: Pagination;
  sort?: Sort;
}

interface GetUserActivityOptions extends GetResourcesOptions {
  principal: string;
}

export class Connect {
  /**
   * The state on a server and before `ready()` restored anything; the same
   * frozen object every time (`INITIAL_ODIN_STATE`).
   */
  static readonly serverState: OdinState = INITIAL_ODIN_STATE;

  private _appInfo: AppInitOptions | null = null;
  private _api: OdinApiClient;
  private _window: WindowClient;
  private _odin: OdinCanisterClient;
  private _storage: SessionStorage;
  private _redirect: RedirectClient;
  private _store = new StateStore();
  private _ready: Promise<void> | null = null;
  private _keys: SessionKeyStore;
  /** The next connect's P-256 key, generated ahead (see session-key.ts). */
  private _nextKey: (HeldSessionKey & {
    id: string;
    keyPair: CryptoKeyPair;
  }) | null = null;

  constructor(appInfo?: Partial<AppInitOptions>) {
    this._appInfo = {
      env: "prod",
      name: "app_name",
      ...appInfo,
    };
    this._appInfo.slug = this._appInfo.slug || slugify(this._appInfo.name);
    this._appInfo.lang = normalizeOdinLang(this._appInfo.lang);
    this._api = new OdinApiClient(this.currentEnv);
    this._window = new WindowClient();
    this._redirect = new RedirectClient(
      this._window,
      new PendingRedirectStorage(
        this._appInfo.slug!,
        this._appInfo.env || "prod"
      )
    );
    this._redirect.mode = this._appInfo.mode || "auto";
    this._odin = new OdinCanisterClient(
      this._window,
      this._api,
      this._appInfo,
      ORIGINS[this._appInfo.env || "prod"],
      this._redirect,
      this._store
    );
    this._storage = new SessionStorage(
      this._appInfo.slug!,
      this._appInfo.env || "prod"
    );
    this._keys = new SessionKeyStore(
      this._appInfo.slug!,
      this._appInfo.env || "prod"
    );
    // a session that ends takes its P-256 key with it
    this._storage.onSessionKeyRemoved = (ref) => {
      const id = idbKeyId(ref);
      if (id) void this._keys.delete(id).catch(() => {});
    };
    // A 401 on any request sent with the API key ends the session.
    this._api.onUnauthorized = (token) => this.endSession(token);
    // An action rejected with `session_revoked` (popup or redirect) ends it too.
    this._store.subscribe(this.handleSessionRevoked);
    // Also when that request settles as `outcome_unknown` instead.
    this._odin.onSessionRevoked = () => this.scheduleRevoke();
    // Restore the session and apply a redirect result now (non-blocking),
    // so `state` fills in without the app calling anything. Not on a server.
    if (typeof window !== "undefined") {
      this.prepareSessionKey();
      void this.ready();
      watchActivity(this.handleActivity);
    }
  }

  private createUrl(path: string, requestId: string = createRequestId()) {
    const url = new URL(`${this.origin}/${path}`);
    url.searchParams.append("v", PROTOCOL_VERSION);
    url.searchParams.append("sdk_v", SDK_VERSION);
    url.searchParams.append("request_id", requestId);
    if (this._appInfo?.name) {
      url.searchParams.append("app_name", this._appInfo.name);
    }
    url.searchParams.append("referrer", window.location.origin);
    url.searchParams.append("lang", this.lang);
    return url;
  }

  get origin() {
    return ORIGINS[this._appInfo?.env || "prod"];
  }

  get lang(): OdinLang {
    return this._appInfo?.lang || DEFAULT_LANG;
  }

  set lang(value: OdinLang) {
    if (this._appInfo) {
      this._appInfo.lang = normalizeOdinLang(value);
    }
  }

  /** Current mode for `connect()` and actions; can be changed at runtime. */
  get mode(): ConnectMode {
    return this._redirect.mode;
  }

  set mode(value: ConnectMode) {
    this._redirect.mode = value;
    if (this._appInfo) {
      this._appInfo.mode = value;
    }
  }

  get appInfo() {
    return this._appInfo;
  }

  get slug() {
    return this._appInfo?.slug || "";
  }

  // ---- state ------------------------------------------------------------

  /**
   * Restore the stored session and, when this page load returned from a
   * redirect-mode `connect()` or action, consume and verify that result and
   * apply it as `state.request`. Resolves with the current state once that
   * is done. Idempotent: started by the constructor, every call shares the
   * same work (also across `OdinConnect` instances with the same slug and
   * env, e.g. React StrictMode), and it never rejects. A stale or foreign
   * result in the URL is dropped (`request: null`, fragment removed).
   *
   * Odin returns to the page path without its query string; the original
   * query is put back here, so read URL query state after `ready()`.
   *
   * On a server (no `window`) nothing is restored and the state stays
   * `"initializing"`.
   */
  ready(): Promise<OdinState> {
    if (typeof window === "undefined") {
      return Promise.resolve(this.state);
    }
    if (!this._ready) {
      this._ready = this.initialize();
    }
    return this._ready.then(() => this.state);
  }

  /** Current state snapshot; a new object after every change. */
  get state(): OdinState {
    return this._store.state;
  }

  /**
   * Same as `state`, as a bound function for
   * `useSyncExternalStore(odin.subscribe, odin.getState)`.
   */
  getState = (): OdinState => this._store.state;

  /**
   * `Connect.serverState`, as a bound function: the third argument of
   * `useSyncExternalStore(odin.subscribe, odin.getState, odin.getServerState)`
   * so hydration matches the server render ("initializing").
   */
  getServerState = (): OdinState => INITIAL_ODIN_STATE;

  /**
   * Call `listener` with the new state after every change (not on
   * subscribe: read `state` after `await ready()`). Returns the unsubscribe
   * function. Bound, so it can be passed around as is.
   */
  subscribe = (listener: OdinStateListener): (() => void) =>
    this._store.subscribe(listener);

  /** The connected user, or null (`state.user`). */
  get user(): ConnectedUser | null {
    return this._store.state.user;
  }

  /** Synchronous up to the redirect read, so the URL is read right away. */
  private initialize(): Promise<void> {
    const generation = this.disconnectGeneration;
    let outcome: Promise<RedirectOutcome> | null = null;
    try {
      outcome = this.redirectOutcome();
      if (!outcome) {
        // no result in the URL: this only drops an abandoned pending request
        this._redirect.consume();
      }
    } catch {
      // sessionStorage or history unavailable: nothing to apply
    }
    return this.finishReady(outcome, generation);
  }

  private async finishReady(
    outcome: Promise<RedirectOutcome> | null,
    generation: number
  ): Promise<void> {
    let request: OdinRequestState | null = null;
    let user: ConnectedUser | null = null;
    if (outcome) {
      try {
        const read = await outcome;
        // disconnect() while it was being read: drop it (nothing was stored)
        if (generation === this.disconnectGeneration) {
          request = read.request;
          if (read.connected) {
            user = this.bindConnection(read.connected);
          }
        }
      } catch {
        // stale or foreign result (fragment already removed): ignored
      }
    }
    if (!user) {
      // a rejected or unverified re-connect keeps the stored session
      const stored = this.loadStoredSession(true);
      user = stored instanceof Promise ? await stored : stored;
      if (generation !== this.disconnectGeneration) user = null;
    }
    this._store.dispatch({ type: "ready", user, request });
    void this.checkSession();
    void this.sweepSessionKeys();
  }

  // ---- session key ------------------------------------------------------

  /** Generate the next connect's P-256 key in the background. */
  private prepareSessionKey(): void {
    // opt-in: restoreSession() can't have a P-256 identity synchronously
    if (this._appInfo?.sessionKey !== "p256") return;
    // legacy.odin.fun and odin-api /v1 accept no P-256 key yet
    if (this.currentEnv === "legacy") return;
    void generateP256SessionKey().then((key) => {
      this._nextKey = key;
    });
  }

  /**
   * The key for a connect, synchronously (a popup must open within the
   * click): the P-256 key generated ahead, else a new Ed25519 key.
   */
  private takeSessionKey(): HeldSessionKey & {
    id?: string;
    keyPair?: CryptoKeyPair;
  } {
    const key = this._nextKey;
    if (!key) return ed25519SessionKey();
    this._nextKey = null;
    this.prepareSessionKey();
    return key;
  }

  /**
   * Delete P-256 keys no session or recent redirect uses (abandoned
   * redirects, sessions ended in another tab). Best effort.
   */
  private async sweepSessionKeys(): Promise<void> {
    if (typeof indexedDB === "undefined") return;
    const ref = this._storage.load()?.sessionKey;
    const id = ref ? idbKeyId(ref) : null;
    try {
      await this._keys.sweep(new Set(id ? [id] : []), SESSION_KEY_SWEEP_AGE_MS);
    } catch {
      // IndexedDB unavailable: nothing to sweep
    }
  }

  // ---- session check ----------------------------------------------------

  private get sessionCheckIntervalMs(): number {
    const value = this._appInfo?.sessionCheckIntervalMs;
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : SESSION_CHECK_INTERVAL_MS;
  }

  /**
   * Tab focus or visibility (via the page's one listener, `watchActivity`):
   * check the session if it's due. A field, so `watchActivity` can hold it
   * weakly: it lives exactly as long as this instance.
   */
  private handleActivity = (): void => {
    void this.checkSession();
  };

  /**
   * Ask odin-api whether the stored session is still alive, at most once per
   * `sessionCheckIntervalMs` across all tabs (the time of the last answered
   * check is in localStorage). A `401` logs the user out; being offline or a
   * `5xx` keeps the session and leaves the timer alone, so the next load or
   * focus tries again. On `legacy` a `404` (odin-api `/v1` has no session
   * check yet) keeps the session but sets the time, so it is asked again
   * only after the interval; it confirms nothing. Never rejects.
   */
  private async checkSession(): Promise<void> {
    if (this.state.status !== "ready" || !this.state.user) return;
    const token = this._api.apiKey;
    if (!token) return;
    const interval = this.sessionCheckIntervalMs;
    const elapsed = Date.now() - this._storage.lastCheckedAt();
    // a check time in the future (the clock moved back) counts as due
    if (interval > 0 && elapsed >= 0 && elapsed < interval) {
      return;
    }
    const key = this.redirectCacheKey;
    let check = sessionChecks.get(key);
    if (!check || check.token !== token) {
      const promise: Promise<boolean | null> = this._api
        .checkConnectSession(window.location.origin)
        .then(
          (alive) => {
            // only for the session it checked (not after a disconnect). A
            // `null` (no session check on this odin-api, e.g. `/v1`) also
            // waits the interval, so it is not asked again on every focus
            if (alive !== false && this._storage.load()?.jwt === token) {
              this._storage.markChecked();
            }
            return alive;
          },
          () => null
        )
        .finally(() => {
          if (sessionChecks.get(key)?.promise === promise) {
            sessionChecks.delete(key);
          }
        });
      check = { token, promise };
      sessionChecks.set(key, check);
    }
    if ((await check.promise) === false) {
      this.endSession(token);
    }
  }

  /**
   * odin-api no longer accepts `token`: log the user out, with
   * `state.logoutReason` `"expired"` when the token's `exp` has passed (or is
   * within `EXPIRY_SKEW_MS`, for a client clock that runs slow) and
   * `"revoked"` otherwise. Ignored when
   * `token` is not this instance's API key any more (a request from before a
   * re-connect or disconnect).
   *
   * Unlike `disconnect()`, `state.request` is kept, so a request in flight
   * (e.g. a `createToken` whose upload got the `401`) still settles and the
   * app sees how it ended. The stored session is cleared only when it still
   * holds `token`: another tab may have stored a newer session since.
   */
  private endSession(token: string): void {
    if (this._api.apiKey !== token) return;
    if (this._storage.load()?.jwt === token) {
      this._storage.clear();
    }
    this._api.apiKey = null;
    this._store.dispatch({
      type: "logout",
      reason: isTokenExpired(token) ? "expired" : "revoked",
    });
  }

  /**
   * Odin answered an action with `session_revoked`: the user is logged out
   * on odin.fun. Log out here too (`"revoked"`), whatever the check timer
   * says. Same path for popup results and redirect results applied by
   * `ready()`, since both land in the store. (A popup action that settles as
   * `outcome_unknown` hides the reason: the canister client then calls
   * `scheduleRevoke()` itself.)
   */
  private handleSessionRevoked = (state: OdinState): void => {
    const { request } = state;
    if (
      !request ||
      request.action === "connect" ||
      request.status !== "rejected" ||
      request.error !== SESSION_REVOKED
    ) {
      return;
    }
    this.scheduleRevoke();
  };

  /**
   * Log the current user out with `"revoked"`, right after the running
   * dispatch, so every listener first sees the settled request. A listener
   * that starts a new request meanwhile (a retry, `connect()`) does not
   * cancel it; only a change of session (disconnect, re-connect, a `401`)
   * does.
   */
  private scheduleRevoke(): void {
    const user = this.state.user;
    if (!user) return;
    const apiKey = this._api.apiKey;
    queueMicrotask(() => {
      // still the session the action was rejected for
      if (this.state.user !== user || this._api.apiKey !== apiKey) return;
      this.revokeSession();
    });
  }

  /**
   * Log out with `"revoked"` without a refused API key: odin.fun told us.
   * The stored session is cleared only when it is still this instance's
   * (same principal and API key); another tab may have stored a newer one.
   */
  private revokeSession(): void {
    const stored = this._storage.load();
    if (
      stored &&
      stored.principal === this.state.user?.principal &&
      stored.jwt === this._api.apiKey
    ) {
      this._storage.clear();
    }
    this._api.apiKey = null;
    this._store.dispatch({ type: "logout", reason: "revoked" });
  }

  // ---- connect ----------------------------------------------------------

  /**
   * Start a connect. `state.request` becomes a pending `"connect"` request
   * right away and settles as `"success"` (and `state.user` is set),
   * `"rejected"`, `"failed"` (popup blocked) or `"unverified"`.
   *
   * Only this request's popup is listened to (`event.source`). If a newer
   * `connect()` / action replaced it as `state.request`, or `disconnect()`
   * ran, its success leaves `state.user` and the stored session alone.
   *
   * The returned promise is kept for 1.6.0 code in popup mode: it resolves
   * with the user or rejects. In redirect mode the tab navigates away and it
   * never settles; render from `subscribe()` / `state` to support both.
   * Ignoring it never causes an unhandled rejection.
   */
  connect(
    {
      open,
      requires_api,
      requires_delegation,
      targets,
      returnState,
    }: ConnectOptions | undefined = {
      requires_delegation: false,
      requires_api: false,
    }
  ): Promise<ConnectedUser> {
    const sessionKey = this.takeSessionKey();
    const requestId = createRequestId();
    const options = { requires_api, requires_delegation, targets };
    const input: OdinRequestInput["connect"] = {
      requires_api: Boolean(requires_api),
      requires_delegation: Boolean(requires_delegation),
      targets: targets ? [...targets] : [],
    };
    this._store.dispatch({
      type: "request",
      request: {
        id: requestId,
        action: "connect",
        status: "pending",
        input,
        ...(returnState !== undefined ? { returnState } : {}),
      },
    });
    if (this._redirect.useRedirect) {
      const start = (key: HeldSessionKey) =>
        this._redirect.start<ConnectedUser>(
          this.createConnectUrl(key.identity, requestId, options),
          {
            path: "/authorize/connect",
            // Every connect (with or without delegation): the key waits for
            // the result (a P-256 key in IndexedDB, only its ref in this
            // tab's sessionStorage); Odin only sees session_pubkey.
            sessionKey: key.ref,
            requires_delegation: input.requires_delegation,
            requires_api: input.requires_api,
            targets,
            returnState,
          },
          requestId,
          () =>
            this._store.dispatch({
              type: "settle",
              id: requestId,
              status: "rejected",
              error: NAVIGATED_BACK,
            })
        );
      const { id, keyPair } = sessionKey;
      const generation = this.disconnectGeneration;
      // still this request after the asynchronous key write: a disconnect()
      // or a newer request meanwhile must not navigate away or overwrite the
      // pending slot
      const current = () =>
        this._store.state.request?.id === requestId &&
        generation === this.disconnectGeneration;
      const started =
        id && keyPair
          ? // the key must be in IndexedDB before the tab leaves; if it
            // can't be stored, fall back to an Ed25519 key
            this._keys.put(id, keyPair).then(
              () => {
                if (current()) return start(sessionKey);
                void this._keys.delete(id).catch(() => {});
                return new Promise<ConnectedUser>(() => {});
              },
              () =>
                current()
                  ? start(ed25519SessionKey())
                  : new Promise<ConnectedUser>(() => {})
            )
          : start(sessionKey);
      return quiet(
        started.catch((error) => {
          throw this.settleError(requestId, "failed", error);
        })
      );
    }
    const url = this.createConnectUrl(
      sessionKey.identity,
      requestId,
      options
    );
    if (open) {
      this._window.settings = open;
    }
    // A P-256 key a stored session will reference goes to IndexedDB now,
    // while the user is in the popup, so it is there before the session is
    // saved (a reload right after connect() resolves finds it). Without it
    // the session is not saved (only kept in memory).
    const { id: keyId, keyPair } = sessionKey;
    const keyWrite =
      requires_delegation && keyId && keyPair
        ? this._keys.put(keyId, keyPair).then(
            () => true,
            () => false
          )
        : null;
    const keyStored: Promise<boolean> = keyWrite ?? Promise.resolve(true);
    // the key was written but no session will use it
    const dropKey = () => {
      if (keyWrite && keyId) {
        void keyWrite.then((written) => {
          if (written) void this._keys.delete(keyId).catch(() => {});
        });
      }
    };
    return quiet(
      new Promise<ConnectedUser>((resolve, reject) => {
        let opened: Window | null = null;
        let stopWatching = () => {};
        const handleMessage = async (event: MessageEvent) => {
          if (
            event.origin === this.origin &&
            // only this request's popup: another connect's popup (or any
            // other Odin window) is not this request's answer
            event.source === opened &&
            event.data?.path === "/authorize/connect"
          ) {
            window.removeEventListener("message", handleMessage);
            // answered: the popup closing now (it does) is not a rejection,
            // also while the answer is being verified
            stopWatching();
            warnIfSdkOutdated(event.data.sdk_outdated);
            if (event.data.message === "rejected") {
              dropKey();
              const reason = readRejectReason(event.data.detail);
              this._store.dispatch({
                type: "settle",
                id: requestId,
                status: "rejected",
                ...(reason ? { error: reason } : {}),
              });
              reject(new Error("User rejected the connection"));
              return;
            }
            // the user accepted the connection: verify before trusting it
            const connectionOptions = { requestId, ...options };
            let connected: VerifiedConnection;
            try {
              connected = await this.verifyConnection(
                event.data.message as ConnectResult,
                sessionKey.identity,
                connectionOptions
              );
            } catch (error) {
              dropKey();
              reject(this.settleError(requestId, "unverified", error));
              return;
            }
            const stored = await keyStored;
            if (this._store.state.request?.id !== requestId) {
              // superseded by a newer request, or disconnect() cleared it:
              // the promise still resolves (1.6.0), but state, storage and
              // this instance's API key stay as they are
              dropKey();
              resolve(this.detachedUser(connected));
              return;
            }
            this.persistConnection(
              connected,
              sessionKey,
              connectionOptions,
              stored
            );
            const user = this.bindConnection(connected);
            this._store.dispatch({
              type: "settle",
              id: requestId,
              status: "success",
              user,
            });
            resolve(user);
          }
        };
        opened = this._window.open(url);
        if (!opened || opened.closed || typeof opened.closed === "undefined") {
          dropKey();
          reject(
            this.settleError(
              requestId,
              "failed",
              new Error(
                "Failed to open authorize/connect window, please always allow popups and try again"
              )
            )
          );
          return;
        }
        window.addEventListener("message", handleMessage);
        // closed without an answer (the page's own "rejected" on unload is
        // not reliable): settle it as rejected after the grace period; an
        // answer within it is handled as usual, a later one is ignored
        stopWatching = watchPopupClosed(opened, requestId, this._store, () => {
          window.removeEventListener("message", handleMessage);
          dropKey();
          this._store.dispatch({
            type: "settle",
            id: requestId,
            status: "rejected",
            error: POPUP_CLOSED,
          });
          reject(new Error("User rejected the connection"));
        });
      })
    );
  }

  /** Settle a request as failed/unverified; returns the error to reject with. */
  private settleError(
    id: string,
    status: "failed" | "unverified",
    error: unknown
  ): Error {
    const err =
      error instanceof Error
        ? error
        : status === "unverified"
          ? new ConnectVerificationError(String(error))
          : new Error(String(error));
    this._store.dispatch({ type: "settle", id, status, error: err.message });
    return err;
  }

  private createConnectUrl(
    sessionKey: SessionKey,
    requestId: string,
    {
      requires_api,
      requires_delegation,
      targets,
    }: Pick<ConnectOptions, "requires_api" | "requires_delegation" | "targets">
  ) {
    const url = this.createUrl("authorize/connect", requestId);
    url.searchParams.append("requires_api", requires_api ? "1" : "0");
    // Sent for every connect: Odin binds the identity proof to this key (`sk`)
    // and odin-api only redeems it with a signature from it. Only the public
    // key: the secret never leaves this SDK.
    url.searchParams.append("session_pubkey", sessionPubkeyParam(sessionKey));
    // Ask for a proof carrying the odin.fun session id (`sid`). Odin signs
    // v1 instead when the user's session has none; checkProof takes both.
    url.searchParams.append("proof_v", CONNECT_PROOF_VERSION);
    if (requires_delegation) {
      url.searchParams.append("requires_delegation", "1");
      url.searchParams.append("targets", targets?.join(",") || "");
    }
    return url;
  }

  /**
   * This page load's redirect outcome, shared per `slug:env`: reads the URL
   * the first time a fragment is seen, else reuses the cached read. Null when
   * there is no result in the URL and none was read recently. Synchronous up
   * to the returned promise, so concurrent callers share one read.
   */
  private redirectOutcome(): Promise<RedirectOutcome> | null {
    const cacheKey = this.redirectCacheKey;
    const fragment = readFragmentValue();
    const entry = redirectOutcomes.get(cacheKey);
    if (fragment !== null && entry?.fragment !== fragment) {
      const created = {
        fragment,
        promise: this.readRedirectResult(),
        settled: false,
      };
      redirectOutcomes.set(cacheKey, created);
      const evict = () => {
        // delivered to every instance that was waiting for it
        created.settled = true;
        setTimeout(() => {
          if (redirectOutcomes.get(cacheKey) === created) {
            redirectOutcomes.delete(cacheKey);
          }
        }, REDIRECT_RESULT_REUSE_MS);
      };
      created.promise.then(evict, (error) => {
        // once per read, however many instances share it
        console.warn(
          "OdinConnect: ignored a stale or foreign redirect result",
          error
        );
        evict();
      });
      return created.promise;
    }
    // still being read: share it; already delivered: not a fresh result
    return entry && !entry.settled ? entry.promise : null;
  }

  /** Bind a shared verified connection to this instance (its API key). */
  private bindConnection({
    principal,
    identity,
    jwt,
  }: VerifiedConnection): ConnectedUser {
    this._api.apiKey = jwt;
    return new ConnectedUser(principal, identity, this._api, this._odin);
  }

  private get redirectCacheKey(): string {
    return `${this.slug}:${this.currentEnv}`;
  }

  /**
   * Consume the URL's result once and turn it into the settled request; a
   * connect result is verified and persisted first. Throws for a stale or
   * foreign result.
   */
  private async readRedirectResult(): Promise<RedirectOutcome> {
    const generation = this.disconnectGeneration;
    const consumed = this._redirect.consume();
    if (!consumed) {
      throw new Error("Unexpected OdinConnect redirect result");
    }
    const { result, pending } = consumed;
    warnIfSdkOutdated(result.sdk_outdated);
    const extra =
      pending.returnState !== undefined
        ? { returnState: pending.returnState }
        : {};
    const action = pending.path.replace(/^\/authorize\//, "");
    if (action === "connect") {
      const request = {
        id: pending.state,
        action: "connect" as const,
        input: {
          requires_api: Boolean(pending.requires_api),
          requires_delegation: Boolean(pending.requires_delegation),
          targets: pending.targets ?? [],
        },
        ...extra,
      };
      if (result.message === "rejected") {
        // the key waited for a result that never comes
        const rejectedKey = pending.sessionKey && idbKeyId(pending.sessionKey);
        if (rejectedKey) void this._keys.delete(rejectedKey).catch(() => {});
        const reason = readRejectReason(result.detail);
        return {
          request: {
            ...request,
            status: "rejected",
            ...(reason ? { error: reason } : {}),
          },
        };
      }
      if (!pending.sessionKey) {
        // every connect saves its key; without it the proof can't be redeemed
        return {
          request: {
            ...request,
            status: "unverified",
            error: new ConnectVerificationError(
              "the pending request has no session key"
            ).message,
          },
        };
      }
      const ref = pending.sessionKey;
      const identity = await loadSessionKey(ref, this._keys);
      // kept only by a stored session with a delegation (persistConnection)
      let keepKey = false;
      const keyId = idbKeyId(ref);
      const dropKey = () => {
        if (keyId && !keepKey) void this._keys.delete(keyId).catch(() => {});
      };
      if (!identity) {
        return {
          request: {
            ...request,
            status: "unverified",
            error: new ConnectVerificationError(
              "the session key is gone (browser storage was cleared)"
            ).message,
          },
        };
      }
      const sessionKey: HeldSessionKey = { identity, ref };
      const options = {
        requestId: pending.state,
        requires_api: pending.requires_api,
        requires_delegation: pending.requires_delegation,
        targets: pending.targets,
      };
      try {
        const connected = await this.verifyConnection(
          result.message as ConnectResult,
          identity,
          options
        );
        if (generation !== this.disconnectGeneration) {
          // disconnect() while verifying: not stored; ready() drops it too
          return { request: { ...request, status: "success" } };
        }
        this.persistConnection(connected, sessionKey, options);
        keepKey = this._storage.load()?.sessionKey === ref;
        return { request: { ...request, status: "success" }, connected };
      } catch (error) {
        return {
          request: {
            ...request,
            status: "unverified",
            error: error instanceof Error ? error.message : String(error),
          },
        };
      } finally {
        dropKey();
      }
    }
    if (!(action in ACTIONS)) {
      throw new Error("Unexpected OdinConnect redirect result");
    }
    return {
      request: {
        id: pending.state,
        action: action as OdinAction,
        input: pending.input ?? {},
        ...extra,
        ...actionOutcome(action as OdinAction, result.message, result.detail),
      } as OdinRequestState,
    };
  }

  /**
   * A superseded verified connection, for the 1.6.0 promise only: its own API
   * client, so its JWT never becomes this instance's API key.
   */
  private detachedUser({
    principal,
    identity,
    jwt,
  }: VerifiedConnection): ConnectedUser {
    const api = new OdinApiClient(this.currentEnv);
    api.apiKey = jwt;
    return new ConnectedUser(principal, identity, api, this._odin);
  }

  private get disconnectGeneration(): number {
    return disconnects.get(this.redirectCacheKey) ?? 0;
  }

  /** Every local and odin-api check; no side effects. */
  private async verifyConnection(
    message: ConnectResult,
    sessionKey: SessionKey,
    { requestId, requires_api, requires_delegation, targets }: ConnectionOptions
  ): Promise<VerifiedConnection> {
    if (!message || typeof message.principal !== "string") {
      throw new ConnectVerificationError("the result has no principal");
    }
    const { principal, proof } = message;
    const audience = window.location.origin;
    checkProof(proof, {
      principal,
      nonce: requestId,
      audience,
      requires_api: Boolean(requires_api),
      sessionPubkey: sessionPubkeyParam(sessionKey),
    });

    let chain: DelegationChain | null = null;
    if (requires_delegation) {
      chain = checkDelegationChain(message.delegationChain, {
        principal,
        sessionPublicKey: new Uint8Array(sessionKey.getPublicKey().toDer()),
        targets: targets ?? [],
      });
    }

    // Proves to odin-api that we hold the key the proof names (`sk`), over
    // the exact payload string received (never re-stringified).
    const client_signature = await signClientBinding(
      sessionKey,
      proof!.payload
    );

    let verified;
    try {
      verified = await this._api.verifyConnect({
        payload: proof!.payload,
        signature: proof!.signature,
        delegation: proof!.delegation ?? null,
        publicKey: proof!.publicKey ?? null,
        audience,
        nonce: requestId,
        issue_jwt: Boolean(requires_api),
        client_signature,
      });
    } catch (error) {
      throw new ConnectVerificationError(
        `odin-api refused the proof (${
          error instanceof Error ? error.message : String(error)
        })`
      );
    }
    if (verified?.principal !== principal) {
      throw new ConnectVerificationError(
        "odin-api verified a different principal"
      );
    }
    // The JWT only ever comes from odin-api, never from the Odin page.
    let jwt: string | null = null;
    if (requires_api) {
      if (typeof verified.jwt !== "string" || !verified.jwt) {
        throw new ConnectVerificationError("odin-api issued no API key");
      }
      jwt = verified.jwt;
    }

    return {
      principal,
      chain,
      identity: chain
        ? DelegationIdentity.fromDelegation(sessionKey, chain)
        : null,
      jwt,
    };
  }

  /**
   * Replace whatever session was stored before (another user's JWT or
   * delegation must not survive a re-connect), then store this one.
   * `keyStored`: a P-256 key is already in IndexedDB (written before the
   * popup answered, or before the redirect left). When it is not, the session
   * is not stored: a ref without its key would be dropped on the next load.
   */
  private persistConnection(
    { principal, chain, jwt }: VerifiedConnection,
    { ref }: HeldSessionKey,
    { requires_api, requires_delegation }: ConnectionOptions,
    keyStored = true
  ): void {
    this._storage.clear();
    this._api.apiKey = null;
    if (requires_api || requires_delegation) {
      if (chain && idbKeyId(ref) && !keyStored) return;
      this._storage.save({
        principal,
        sessionKey: chain ? ref : "",
        delegationChain: chain ? JSON.stringify(chain.toJSON()) : null,
        jwt,
      });
      // odin-api just issued it: no session check is due yet
      this._storage.markChecked();
    }
  }

  get api() {
    return this._api;
  }

  get odin() {
    return this._odin;
  }

  get currentEnv() {
    return this._appInfo?.env || "prod";
  }

  /**
   * @deprecated Since 2.0.0: use `(await odin.ready()).user`, or `state` /
   * `subscribe()`. Kept with its 1.6.0 behavior: synchronous, returns the
   * stored session's user (`state.user` once `ready()` finished). It does not
   * wait for or apply a redirect result; `ready()` does.
   */
  restoreSession(): ConnectedUser | null {
    if (this.state.status === "ready") {
      return this.state.user;
    }
    return this.loadStoredSession();
  }

  /**
   * The stored session's user. A P-256 session key is in IndexedDB (async):
   * with `withKey`, a promise of the user with its delegation identity (null
   * when the key is gone); without, the user at once without the identity
   * (the deprecated synchronous `restoreSession()` before `ready()`).
   */
  private loadStoredSession(
    withKey: true
  ): ConnectedUser | null | Promise<ConnectedUser | null>;
  private loadStoredSession(withKey?: false): ConnectedUser | null;
  private loadStoredSession(
    withKey = false
  ): ConnectedUser | null | Promise<ConnectedUser | null> {
    try {
      const data = this._storage.load();
      if (!data) return null;

      if (data.delegationChain) {
        if (!isDelegationValid(data.delegationChain)) {
          this._storage.clear();
          return null;
        }
      }

      if (data.jwt) {
        this._api.apiKey = data.jwt;
      }

      if (!data.delegationChain || !data.sessionKey) {
        return new ConnectedUser(data.principal, null, this._api, this._odin);
      }
      const chain = DelegationChain.fromJSON(JSON.parse(data.delegationChain));
      const user = (key: SessionKey | null) =>
        new ConnectedUser(
          data.principal,
          key ? DelegationIdentity.fromDelegation(key, chain) : null,
          this._api,
          this._odin
        );
      if (idbKeyId(data.sessionKey) === null) {
        // Ed25519: the JSON is the key
        return user(Ed25519KeyIdentity.fromJSON(data.sessionKey));
      }
      if (!withKey) return user(null);
      const ref = data.sessionKey;
      return loadSessionKey(ref, this._keys).then((key) => {
        if (key) return user(key);
        // the key is gone: the delegation can't be used, drop the session
        if (this._storage.load()?.sessionKey === ref) {
          this._storage.clear();
          this._api.apiKey = null;
        }
        return null;
      });
    } catch {
      this._storage.clear();
      return null;
    }
  }

  /** Forget the stored session; `state.user` and `state.request` become null. */
  disconnect(): void {
    const key = this.redirectCacheKey;
    disconnects.set(key, (disconnects.get(key) ?? 0) + 1);
    this._storage.clear();
    this._api.apiKey = null;
    redirectOutcomes.delete(key);
    this._store.dispatch({ type: "disconnect" });
  }

  isSessionValid(): boolean {
    const data = this._storage.load();
    if (!data) return false;
    if (data.delegationChain) {
      return isDelegationValid(data.delegationChain);
    }
    return true;
  }

  hello() {
    console.log("Hello from Odin Connect!");
  }
}
