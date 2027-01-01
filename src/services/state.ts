/**
 * The one place results land. Popup messages, redirect results (read by
 * `ready()` on the next page load) and the stored session all go through
 * `reduce()`; the app reads `OdinConnect.state` and `subscribe()`s to it.
 * Every change produces a new frozen snapshot, so `getState()` returns the
 * same object until something changes (what `useSyncExternalStore` needs).
 */
import type { ConnectedUser } from "./connected-user";

/** Authorize actions started from `ConnectedUser` (or `OdinConnect.odin`). */
export type OdinAction =
  | "buy"
  | "sell"
  | "transfer"
  | "swap"
  | "add_liquidity"
  | "remove_liquidity"
  | "icrc_approve"
  | "create_token";

/**
 * Extra data Odin returns with an action result. `icrc_approve` carries
 * `block_index`, the ledger block of the approval as a decimal string. Odin
 * sends no ICRC-2 memo (the Odin canister rejects approvals that carry one).
 * Other actions carry nothing today.
 */
export type OdinActionDetail = {
  /** `icrc_approve`: ledger block index of the approval (decimal string). */
  block_index?: string;
  [key: string]: unknown;
};

/**
 * - `"pending"`: started; the popup is open or the tab is on its way to Odin.
 * - `"success"`: Odin confirmed it (a connect also passed every verification).
 *   For an action this is only a signal for the UI, not proof of payment: it
 *   is a message received in the user's browser. Before giving out anything
 *   of value, your backend must check the transaction itself (token, amount,
 *   sender, recipient) and count each one only once.
 * - `"rejected"`: the user declined in the Odin page, went back to the app
 *   from an Odin error screen, or closed the popup without answering (then
 *   `error` holds an `OdinRejectReason`). In redirect mode a rejected action
 *   may still have gone through: check the balance or activity first.
 * - `"failed"`: anything else (popup blocked, Odin reported an error, ...).
 *   With `error` `"outcome_unknown"` (`OdinFailureCode`) the action may have
 *   gone through: check the balance or activity before retrying.
 * - `"unverified"`: connect only; Odin's answer could not be verified, the
 *   user is not connected and nothing was stored.
 */
export type OdinRequestStatus =
  "pending" | "success" | "rejected" | "failed" | "unverified";

/**
 * What the app asked for, per action (the arguments of `connect()` /
 * `user.<action>()` without `returnState`). Amounts stay `bigint`, also
 * across a redirect. `create_token` holds the uploaded image URL (set once
 * the upload finished), never the `File`.
 */
export type OdinRequestInput = {
  connect: {
    requires_api: boolean;
    requires_delegation: boolean;
    targets: string[];
  };
  buy: { token: string; btcAmount: bigint };
  sell: { token: string; tokenAmount: bigint };
  transfer: { token: string; amount: bigint; destination: string };
  swap: { fromToken: string; toToken: string; fromAmount: bigint };
  add_liquidity: { token: string; btcAmount: bigint };
  remove_liquidity: { token: string; lpAmount: bigint };
  icrc_approve: { token: string; spender: string; amount: bigint };
  create_token: {
    name: string;
    ticker: string;
    image?: string;
    vanity_ticker?: string;
    description?: string;
    website?: string;
    twitter?: string;
    telegram?: string;
    buy?: bigint;
    discount?: string;
  };
};

/** The latest request, discriminated by `action` (narrows `input`). */
export type OdinRequestState = {
  [A in keyof OdinRequestInput]: {
    /** The request's `request_id`. */
    id: string;
    action: A;
    status: OdinRequestStatus;
    input: OdinRequestInput[A];
    /** Set on a successful action that returned data (e.g. icrc_approve). */
    detail?: OdinActionDetail;
    /** Whatever was passed as `returnState` to the call, in both modes. */
    returnState?: unknown;
    /**
     * Why it is `"failed"` or `"unverified"`: a message, or on `"failed"`
     * the code `"outcome_unknown"` (`OdinFailureCode`). On `"rejected"`: the reason
     * code (`OdinRejectReason`) when the user went back to the app from an
     * Odin error screen or closed the popup; absent when the user simply
     * declined. Typed so editors suggest the known codes; any other string (a
     * failure message) still fits.
     */
    error?: OdinRejectReason | OdinFailureCode | (string & {});
  };
}[keyof OdinRequestInput];

/**
 * Codes Odin sends (v=2) when the user goes back to the app from an
 * authorize error screen. They land in `state.request.error` with status
 * `"rejected"`. Odin may add codes; treat unknown ones as a plain rejection.
 * - `untrusted_origin`: a delegation target canister does not list the app's
 *   origin in its ICRC-28 trusted origins.
 * - `invalid_targets`: a `targets` canister id is invalid or not allowed.
 * - `no_targets`: a delegation was requested without target canisters.
 * - `invalid_session_key`: the session public key is missing or malformed.
 * - `missing_request_id`: no request id, or no identity, to bind the proof.
 * - `unsupported_identity`: the user's wallet cannot sign the identity proof.
 * - `no_action`: Odin has no authorize page for this action.
 * - `session_revoked`: the user is logged out on odin.fun, so the action
 *   cannot run. The SDK then logs the user out too (`state.user` becomes
 *   null, `state.logoutReason` `"revoked"`); the request stays rejected,
 *   or settles as `outcome_unknown` if an earlier attempt may have gone
 *   through (the user is logged out all the same; then also tell the user
 *   to check before repeating the action).
 * - `sdk_unsupported`: this odin-connect version (`sdk_v`) is below the
 *   minimum Odin supports, so Odin refused the request. Upgrade the SDK.
 *
 * Set by the SDK itself:
 * - `popup_closed` (popup mode): the popup was closed without an answer. If
 *   Odin had already sent the action, the request settles as `"failed"` /
 *   `outcome_unknown` instead (see `OdinFailureCode`).
 * - `navigated_back` (redirect mode): the user pressed Back on Odin and the
 *   browser restored this page from its back-forward cache, with no result.
 *
 * In redirect mode Odin cannot report that an action was sent, so any
 * rejected action, with or without a code, may still have gone through (for
 * example a Reject after a timeout): check the balance or activity before
 * retrying.
 */
export type OdinRejectReason =
  | "untrusted_origin"
  | "invalid_targets"
  | "no_targets"
  | "invalid_session_key"
  | "missing_request_id"
  | "unsupported_identity"
  | "no_action"
  | "session_revoked"
  | "sdk_unsupported"
  | "popup_closed"
  | "navigated_back";

/**
 * Codes the SDK sets in `state.request.error` with status `"failed"` (any
 * other failure has a message there).
 * - `outcome_unknown` (actions in popup mode): Odin had already sent the
 *   action when the popup was closed, or when the user rejected a repeated
 *   confirm screen, so it may have gone through. Check the balance or
 *   activity before retrying, or the user may pay twice. A swap that Odin
 *   answered with an error also ends this way.
 */
export type OdinFailureCode = "outcome_unknown";

/**
 * Why the SDK logged the user out (`state.logoutReason`): odin-api refused the
 * API key with a `401`, or Odin rejected an action with `session_revoked`.
 * - `"revoked"`: the user is logged out on odin.fun (an action rejected with
 *   `session_revoked`, or a key refused before its expiry). Show e.g. "You
 *   were signed out on odin.fun".
 * - `"expired"`: the key had reached its expiry time (or was within 5
 *   minutes of it, allowing for the device's clock).
 */
export type OdinLogoutReason = "revoked" | "expired";

export type OdinState = {
  /** `"initializing"` until `ready()` has restored the session. */
  status: "initializing" | "ready";
  user: ConnectedUser | null;
  /** The latest request; a new request replaces it. */
  request: OdinRequestState | null;
  /**
   * Set when the SDK logged the user out because odin-api refused the API
   * key or Odin rejected an action with `session_revoked` (see
   * `OdinLogoutReason`). Absent otherwise: after the app's own
   * `disconnect()`, and when a reload finds an expired stored session.
   * Cleared when a user is connected again. Not persisted: gone after a
   * reload.
   */
  logoutReason?: OdinLogoutReason;
};

export type OdinStateListener = (state: OdinState) => void;

type StateEvent =
  /** `ready()` finished: the restored user and a redirect outcome, if any. */
  | {
      type: "ready";
      user: ConnectedUser | null;
      request: OdinRequestState | null;
    }
  /** A request started (or was updated before settling, same id). */
  | { type: "request"; request: OdinRequestState }
  /**
   * A request settled; ignored when a newer request replaced it (or
   * `disconnect()` cleared it): neither `request` nor `user` changes then.
   */
  | {
      type: "settle";
      id: string;
      status: Exclude<OdinRequestStatus, "pending">;
      detail?: OdinActionDetail;
      error?: string;
      /** connect success: the verified user. */
      user?: ConnectedUser;
    }
  | { type: "disconnect" }
  /** The SDK logged the user out (odin-api refused the API key). */
  | { type: "logout"; reason: OdinLogoutReason };

function freezeRequest(request: OdinRequestState): OdinRequestState {
  if (Object.isFrozen(request)) return request;
  Object.freeze(request.input);
  if (request.detail) Object.freeze(request.detail);
  return Object.freeze(request);
}

function snapshot(state: OdinState): OdinState {
  const { logoutReason, ...rest } = state;
  return Object.freeze({
    ...rest,
    request: state.request ? freezeRequest(state.request) : null,
    // only while nobody is connected, and never as an `undefined` key
    ...(logoutReason && !state.user ? { logoutReason } : {}),
  });
}

/** Pure: the next state, or the same object when nothing changes. */
function reduce(state: OdinState, event: StateEvent): OdinState {
  switch (event.type) {
    case "ready":
      return snapshot({
        status: "ready",
        // a popup connect that finished while restoring is newer
        user: state.user ?? event.user,
        // so is a request started while restoring
        request: state.request ?? event.request,
        // and an SDK logout of that connect (dropped if a user is restored)
        logoutReason: state.logoutReason,
      });
    case "request":
      return snapshot({ ...state, request: { ...event.request } });
    case "settle": {
      const current = state.request;
      if (!current || current.id !== event.id) return state;
      const request = {
        ...current,
        status: event.status,
        ...(event.detail ? { detail: event.detail } : {}),
        ...(event.error !== undefined ? { error: event.error } : {}),
      } as OdinRequestState;
      return snapshot({ ...state, user: event.user ?? state.user, request });
    }
    case "logout":
      // the request in flight is kept: it still settles
      if (state.user === null && state.logoutReason === event.reason) {
        return state;
      }
      return snapshot({ ...state, user: null, logoutReason: event.reason });
    case "disconnect":
      if (
        state.user === null &&
        state.request === null &&
        state.logoutReason === undefined
      ) {
        return state;
      }
      return snapshot({
        ...state,
        user: null,
        request: null,
        logoutReason: undefined,
      });
  }
}

/**
 * The state before `ready()` restored anything, and always on a server. A
 * frozen constant: pass it as `useSyncExternalStore`'s `getServerSnapshot`
 * (`() => INITIAL_ODIN_STATE`, or `odin.getServerState`) so hydration
 * renders the same "initializing" state the server did.
 */
export const INITIAL_ODIN_STATE: OdinState = Object.freeze({
  status: "initializing",
  user: null,
  request: null,
});

/** Holds one `OdinConnect`'s state and its listeners. */
export class StateStore {
  private _state: OdinState = INITIAL_ODIN_STATE;
  private _listeners = new Set<OdinStateListener>();

  get state(): OdinState {
    return this._state;
  }

  dispatch(event: StateEvent): void {
    const next = reduce(this._state, event);
    if (next === this._state) return;
    this._state = next;
    for (const listener of [...this._listeners]) {
      // unsubscribed by an earlier listener during this dispatch
      if (!this._listeners.has(listener)) continue;
      try {
        listener(next);
      } catch (error) {
        // one broken listener must not stop the others or the SDK flow
        queueMicrotask(() => {
          throw error;
        });
      }
    }
  }

  subscribe(listener: OdinStateListener): () => void {
    // a wrapper, so subscribing the same function twice needs two unsubscribes
    const entry: OdinStateListener = (state) => listener(state);
    this._listeners.add(entry);
    return () => {
      this._listeners.delete(entry);
    };
  }
}
