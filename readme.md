# OdinConnect

A TypeScript SDK for integrating with the [Odin](https://odin.fun) decentralized token platform on the Internet Computer (ICP). OdinConnect handles user authentication, token trading, liquidity management, and API interactions. Connect and action results land in one small state store you subscribe to (the same code for popups and wallet in-app browser redirects); data calls are plain promises.

## Table of Contents

- [Installation](#installation)
- [Architecture](#architecture)
- [How It Works](#how-it-works)
  - [Authentication Flow](#authentication-flow)
  - [Trading Action Flow](#trading-action-flow)
  - [API Request Flow](#api-request-flow)
- [Getting Started](#getting-started)
  - [React](#react)
- [Authentication](#authentication)
  - [Verified connect](#verified-connect)
  - [Wallet in-app browsers (redirect mode)](#wallet-in-app-browsers-redirect-mode)
- [State and sessions](#state-and-sessions)
- [Migrating to 2.0.0](#migrating-to-200)
  - [Upgrading from 2.0 to 2.1](#upgrading-from-20-to-21)
  - [Upgrading from 2.1 to 2.2](#upgrading-from-21-to-22)
  - [`odinConnect.api` deprecations](#odinconnectapi-deprecations)
  - [Changes after 2.4.0](#changes-after-240)
- [Connected User Operations](#connected-user-operations)
  - [Fetching User Data](#fetching-user-data)
  - [Trading](#trading)
  - [Liquidity](#liquidity)
  - [Token Creation](#token-creation)
- [Public API](#public-api)
  - [Reading data without login (`odin-connect/api`)](#reading-data-without-login-odin-connectapi)
  - [Errors](#errors)
  - [Tokens](#tokens)
  - [Users](#users)
  - [Communities](#communities)
- [Utilities](#utilities)
- [Configuration](#configuration)
- [Types](#types)
- [Demo](#demo)
- [Starter Template](#starter-template)
- [General Notes](#general-notes)

## Installation

```bash
npm i odin-connect
```

## Architecture

OdinConnect is built with a layered architecture. Your application interacts with the `OdinConnect` class, which delegates to specialized internal services:

```mermaid
graph TB
    App["Your Application"]

    subgraph OdinConnect SDK
        OC["OdinConnect<br/>(Entry Point)"]
        CU["ConnectedUser<br/>(Authenticated Session)"]
        API["OdinApiClient<br/>(REST API)"]
        CAN["OdinCanisterClient<br/>(Blockchain Actions)"]
        WIN["WindowClient<br/>(Popup Management)"]
        HTTP["HttpClient<br/>(Axios + BigInt)"]
    end

    OdinAPI["Odin API Server"]
    OdinFE["Odin Frontend<br/>(Popup Window)"]

    App --> OC
    OC --> CU
    OC --> API
    CU --> API
    CU --> CAN
    CAN --> WIN
    WIN --> OdinFE
    API --> HTTP
    HTTP --> OdinAPI
```

| Component | Role |
|-----------|------|
| **OdinConnect** | Main entry point. Initializes the SDK with your app info and environment. |
| **ConnectedUser** | Returned after authentication. Provides user-scoped data fetching and trading actions. |
| **OdinApiClient** | Handles all REST API calls to `api.odin.fun`. Available both on the instance (`odinConnect.api`) and on the connected user. |
| **OdinCanisterClient** | Manages popup-based authorization for blockchain actions (buy, sell, transfer, etc.). |
| **WindowClient** | Wraps `window.open()` for cross-origin popup communication via `postMessage`. |
| **HttpClient** | Axios wrapper with automatic BigInt deserialization for large number fields. |

## How It Works

### Authentication Flow

When your app calls `connect()`, a popup opens to the Odin frontend where the user signs in (inside wallet in-app browsers the tab navigates there and back instead, see [redirect mode](#wallet-in-app-browsers-redirect-mode)). On success, Odin posts back the principal, a delegation chain (if requested) and a signed identity proof; the SDK verifies the proof with odin-api before it sets `state.user` (see [Verified connect](#verified-connect)).

```mermaid
sequenceDiagram
    participant App as Your App
    participant SDK as OdinConnect SDK
    participant Popup as Odin Frontend (Popup)
    participant User as User

    participant API as odin-api

    App->>SDK: odinConnect.connect(options)
    SDK->>Popup: window.open(odin.fun/authorize/connect?v=2&request_id&session_pubkey...)
    Popup->>User: Show sign-in UI
    User->>Popup: Authenticates
    Popup->>SDK: postMessage({ principal, delegationChain?, proof })
    SDK->>SDK: Check proof nonce/origin/principal and the delegation chain
    SDK->>API: POST /connect/verify (proof, audience, nonce, issue_jwt, client_signature)
    API->>SDK: { principal, username, jwt? }
    SDK->>SDK: Create ConnectedUser instance
    SDK->>SDK: Persist session to localStorage
    SDK->>App: state.user + request "success" (subscribe), promise resolves
```

**What gets returned depends on your options:**

| Option | What You Get |
|--------|-------------|
| `requires_api: true` | A JWT for authenticated API calls (image uploads, etc.), issued by odin-api after verification |
| `requires_delegation: true` | A `DelegationIdentity` for direct canister calls |
| Neither | Basic connection with user's principal |

### Trading Action Flow

Trading operations (buy, sell, transfer, swap, liquidity) each open a popup for the user to authorize the transaction:

```mermaid
sequenceDiagram
    participant App as Your App
    participant SDK as ConnectedUser
    participant Popup as Odin Frontend (Popup)
    participant User as User
    participant Chain as ICP Blockchain

    App->>SDK: user.buy({ token, btcAmount })
    SDK->>Popup: window.open(odin.fun/authorize/buy?...)
    Popup->>User: Show transaction details
    User->>Popup: Approves transaction
    Popup->>Chain: Execute on-chain transaction
    Chain->>Popup: Transaction result
    Popup->>SDK: postMessage({ message: "purchased" })
    SDK->>App: request "success" (subscribe), promise resolves true
```

If the user rejects the transaction, the popup sends `"rejected"`:
`state.request.status` becomes `"rejected"` and the promise rejects (as in
1.6.0). If the action may already have been sent, the request ends as
`"failed"` with `error: "outcome_unknown"` instead: see
[Outcome unknown](#outcome-unknown-check-before-retrying).

Every authorize URL carries `v=2` and a fresh, random `request_id`. For
`icrcApprove()`, the result exposes the ledger block index of the approval as
`state.request.detail.block_index` (decimal string). Odin sends no ICRC-2
memo: the Odin canister rejects approvals that carry one, so an approval is
not bound to its `request_id` on chain. The `icrcApprove()` promise still
resolves `true`.

### API Request Flow

API calls go through the HttpClient, which parses large numbers without losing digits. Fields typed `bigint`, like `marketcap`, `volume` and `balance`, are then always returned as `bigint`:

```mermaid
flowchart LR
    A["Your App"] --> B["OdinApiClient"]
    B --> C["HttpClient<br/>(Axios + BigInt parser)"]
    C --> D["api.odin.fun/v2"]
    D --> C
    C --> B
    B --> A
```

## Getting Started

One pattern for every browser. Results (a connect, a buy, an approval) land
in the SDK's state, whether they came back through a popup or, in wallet
in-app browsers, through a full-page redirect and reload. Render from that
state:

```typescript
import { OdinConnect } from "odin-connect";

// 1. Initialize. The constructor starts restoring the session (and, after a
//    redirect, verifying its result) right away.
const odin = new OdinConnect({ name: "My App", env: "prod" });

// 2. Render from state, now and on every change.
odin.subscribe(({ user, request }) => render(user, request));
await odin.ready();
render(odin.state.user, odin.state.request);

// 3. Start things from buttons; the outcome arrives through subscribe().
connectButton.onclick = () => odin.connect({ requires_api: true });
buyButton.onclick = () =>
  odin.user?.buy({ token: "2jjj", btcAmount: 10_000_000n });

function render(user, request) {
  // user: OdinConnectedUser | null
  // request: the latest connect() or action, e.g.
  //   { action: "buy", status: "success", input: { token, btcAmount } }
}
```

Data calls are plain promises:

```typescript
const balances = await odin.user?.getBalances({ page: 1, limit: 10 });
```

### React

```tsx
import { useSyncExternalStore } from "react";
import { OdinConnect } from "odin-connect";

const odin = new OdinConnect({ name: "My App", env: "prod" });

function App() {
  const { status, user, request } = useSyncExternalStore(
    odin.subscribe,
    odin.getState,
    odin.getServerState // SSR / hydration: always the "initializing" snapshot
  );
  if (status === "initializing") return <Spinner />;
  return (
    <>
      {request && <p>{request.action}: {request.status}</p>}
      {user ? (
        <button onClick={() => user.buy({ token: "2jjj", btcAmount: 1_000n })}>
          Buy
        </button>
      ) : (
        <button onClick={() => odin.connect()}>Connect</button>
      )}
    </>
  );
}
```

`subscribe`, `getState` and `getServerState` are bound, so they can be passed
as is. `getServerState()` always returns the same frozen
`{ status: "initializing", user: null, request: null }` (also exported as
`INITIAL_ODIN_STATE` and `OdinConnect.serverState`): that is what a server
renders, so passing it as the third argument keeps hydration from
mismatching; React switches to `getState` right after. Do not pass
`getState` there: in the browser it can already be `"ready"`. Creating
the instance twice (React StrictMode) is fine: both share one redirect read
and odin-api is asked once.

## Authentication

### Initializing a new instance

```typescript
const odinConnect = new OdinConnect({
  name: "Demo App",   // Your app name (shown in auth popup)
  env: "prod",        // "prod" | "staging" | "dev" | "local" | "legacy"
  lang: "en",         // Popup UI language: "en" | "zh" (default "en")
  mode: "auto",       // "auto" (default) | "popup" | "redirect", see below
  sessionCheckIntervalMs: 300_000, // session check interval (default 5 min), see below
  sessionKey: "ed25519", // default; "p256" (non-extractable) only once Odin accepts it, see "The session key"
});
```

### Popup language

All auth and action popups render in the language set via `lang`. It can be
changed at runtime; the new value applies to the next popup opened:

```typescript
const odinConnect = new OdinConnect({ name: "Demo App", lang: "zh" });

odinConnect.lang = "en"; // next popup renders in English
```

Unsupported values fall back to `"en"`. The SDK does not persist `lang` —
pass it on each construction from your app's own i18n state.

### Connecting a user

```typescript
odinConnect.connect({
  // window.open() settings for the auth popup
  open: {
    target: "_blank",
    settings: "height=800,width=400",
  },
  // Request a JWT for authenticated API calls
  requires_api: true,
  // Request a DelegationChain for direct canister interaction
  requires_delegation: false,
});
```

`state.request` becomes `{ action: "connect", status: "pending", input:
{ requires_api, requires_delegation, targets } }` at once and then settles:

| `status` | Meaning |
|----------|---------|
| `"success"` | Verified; `state.user` is the connected user. |
| `"rejected"` | The user declined in Odin. |
| `"failed"` | The popup could not open (blocked), or the redirect could not start; `error` says why. |
| `"unverified"` | Odin's answer failed verification (`error` says why). Not connected, nothing stored. |

`connect()` still returns a promise, as in 1.6.0: in popup mode it resolves
with the user or rejects. In redirect mode the tab navigates away and it
never settles. Build on `subscribe()` / `state`; the `await` is there so
existing popup code keeps working. Ignoring the promise never causes an
unhandled rejection.

### Getting a Delegation Identity

If you need to make direct calls to ICP canisters, request a delegation:

```typescript
odinConnect.connect({
  requires_delegation: true,
  targets: ["aaaa-aa"], // Canister IDs the delegation is scoped to
});

// once state.user is set:
const identity = odinConnect.user?.getIdentity();
// Use identity with @dfinity/agent
```

The identity signs with the connect's session key. With `sessionKey: "p256"`
(2.2.0+, opt-in) that is a non-extractable ECDSA P-256 key where the browser
allows it (see [The session key](#the-session-key)). After a reload that key
comes from IndexedDB, so the identity is there once `ready()` has finished;
the deprecated `restoreSession()` returns the user without it before that.

> [!IMPORTANT]
> **Every target canister must trust your app's origin.** Each canister listed in `targets` must return your app's origin from its [`icrc28_trusted_origins()`](https://github.com/dfinity/wg-identity-authentication) method. The Odin frontend verifies this against **all** targets before issuing a delegation.
>
> **Failure mode:** if any target does not list your origin (or does not implement ICRC-28), the authorize popup silently hides the action — no delegation is issued and no error is surfaced to your app. Ensure each target canister declares your origin before requesting `requires_delegation: true`.

### Verified connect

Since 2.0.0 a connect result is never taken on trust. A forged "connected as
X" (devtools, a crafted URL fragment) is rejected:

1. Every connect generates a session key in your page (with or without
   `requires_delegation`) and sends **only its public key** to Odin
   (`session_pubkey`). The secret never leaves the SDK.
2. Odin signs an identity proof with the user's Odin identity, bound to your
   origin (`aud`), to this request (`request_id` nonce) and to that session
   key (`sk` = the `session_pubkey` string). The SDK rejects a proof whose
   `sk` is missing or is not its own key. Since 2.1.0 the SDK asks for a v2
   proof (`proof_v=2`), which also carries the user's odin.fun session id
   (`sid`) so odin-api can end the app's session when the user logs out on
   odin.fun. Odin signs v1 (no `sid`) when it has no session id; the SDK
   accepts both and rejects a v2 proof without a `sid`.
3. With `requires_delegation`, the SDK checks the chain locally: not expired,
   issued to its own session key, rooted at the reported principal, and only
   scoped to the `targets` you asked for.
4. The SDK posts the proof to odin-api `POST /connect/verify` (on the same
   base URL as the other API calls) with `audience: window.location.origin`,
   `nonce: request_id`, `issue_jwt: requires_api` and `client_signature`:
   the session key's signature over `"odin-connect-verify:v1\n" + payload`.
   odin-api verifies the proof's signature (including Internet Identity
   canister signatures) and that `client_signature` matches the key in `sk`,
   rejects replays and returns `{ principal, username, jwt }`. The principal
   must match.
5. Only then is `state.user` set and the session persisted. With
   `requires_api`, the JWT comes from that API response; it never travels in
   a URL or `postMessage`.

The `sk` binding is what makes a leaked proof worthless. In redirect mode the
proof travels in the return URL's fragment, where browser history, extensions,
analytics capturing `location.href` or third-party scripts can read it before
the SDK does. Without the binding, whoever read it first could redeem it at
`/connect/verify` for the user's JWT. With it, redeeming the proof needs a
signature from the session secret, which stayed in your page (popup: in
memory; redirect: a P-256 key in IndexedDB, or an Ed25519 key in that tab's
`sessionStorage`, until the result is read).

#### The session key

Since 2.2.0 an app can opt in to a **non-extractable ECDSA P-256 session
key** (WebCrypto, `extractable: false`) with `sessionKey: "p256"`. The
default stays `"ed25519"`, the extractable key of 2.0 and 2.1, because the
deprecated `restoreSession()` can only return the delegation identity
synchronously with it. Opt in once your app reads the identity from
`state.user` or after `await ready()`, and once Odin accepts P-256 keys in
your environment (see [Upgrading from 2.1 to 2.2](#upgrading-from-21-to-22)).

With `"p256"`, where the browser allows it, the key's `CryptoKeyPair` stays
in IndexedDB (database `odin_connect`); the stored session and the pending
redirect only hold a reference to it (`idb:<id>`). A script running on your
page can still use the key while the page is open, but it can no longer copy
it out of `localStorage` or `sessionStorage` and use it elsewhere. The key is
only kept for a session with a delegation, and is deleted when the session
ends. It is written to IndexedDB before the session is saved; if the browser
can't store it, the session stays in memory for this page only and is not
restored on reload.

Even with `"p256"`, the SDK falls back to the Ed25519 key:
- on `env: "legacy"` (legacy.odin.fun and odin-api `/v1` accept no P-256
  key yet);
- in browsers without WebCrypto or a working IndexedDB (some wallet in-app
  browsers);
- for a connect started within the first milliseconds after the page loads,
  before the P-256 key (generated in the background) is ready.

There is no fallback when Odin itself refuses the key: if odin.fun or
odin-api in your environment does not accept P-256 keys yet, a connect with
`"p256"` ends `"unverified"`.

Stored sessions restore with either setting: sessions stored by 2.0 and 2.1
keep their Ed25519 key until they expire, and a P-256 session still restores
if the app later goes back to `"ed25519"`. If
IndexedDB is cleared while `localStorage` is not, a session with a
delegation can't be restored; the next load drops it and the user connects
again.

If any step fails, `state.request` is `{ action: "connect", status:
"unverified", error }` in both modes, and a popup `connect()` promise rejects
with an `OdinConnectVerificationError` ("OdinConnect could not verify the
connection: ..."). Nothing is stored.

### Wallet in-app browsers (redirect mode)

Some wallet in-app browsers (OKX) open `window.open` targets as a detached
page with no `window.opener`, so a popup can never send its result back.
There, the SDK navigates the tab to Odin and back instead ("redirect mode").
The default `mode: "auto"` does this only inside wallet in-app browsers and
app webviews and uses popups everywhere else. `mode` applies to `connect()`
**and every action** (buy, sell, transfer, swap, liquidity, ICRC-2 approve,
create token).

Nothing in your code changes for it: the
[Getting Started](#getting-started) pattern already covers it. Before
navigating, the SDK keeps the pending request (its `input`, `returnState` and
a one-time nonce) in that tab's `sessionStorage`. When Odin sends the tab
back, the new page's `OdinConnect` reads the result, verifies it (connect),
and `ready()` resolves with it as `state.request` (and `state.user` for a
connect). Subscribers are notified as usual.

```typescript
const odin = new OdinConnect({
  name: "My App",
  env: "prod",
  // mode: "auto" (default) | "popup" (never redirect) | "redirect" (always)
});
odin.subscribe(({ user, request }) => render(user, request));
await odin.ready();
// Read URL query state (?step=2) only after ready(): on the return from Odin
// the SDK puts the page's query string back.
render(odin.state.user, odin.state.request);

// A rejected connect comes back as request.status === "rejected". Show that,
// and do NOT call connect() automatically on that load, or a user who taps
// Reject is sent straight back to Odin.
```

- **No setup needed.** Redirect mode works for any app, like popups. For
  delegations, every target canister must still trust your origin
  (ICRC-28, see above). Pass `mode: "popup"` to opt out of redirect mode
  (popups still cannot return a result inside those wallet browsers).
- **Odin returns to the same page path; the SDK restores the query.** The
  SDK sends `return_url` as your page's origin and path only (no query, no
  fragment), because Odin refuses return URLs with a query string or
  fragment, or on another origin. Your page's full URL waits with the
  one-time nonce in `sessionStorage`, and once the result is read the SDK
  replaces the address (`history.replaceState`, `history.state` kept) with
  the original path and query. Read URL query state after `await ready()`,
  not before. A fragment on the original page is not restored.
- **Security: no open redirects on your origin.** Odin only returns to your
  origin and never with a query string, which stops `/go?to=...`-style open
  redirects from forwarding the result. Path-style redirects
  (`/redirect/https://evil.example`) are not blocked, so an app that uses
  redirect mode with delegations or API access must not have open-redirect
  pages on its origin.
- `mode` can be changed at runtime: `odinConnect.mode = "redirect"`.
- The result comes back in the URL fragment of the page that started the
  request. It is checked against the one-time nonce (sent as both `state` and
  `request_id`), removed from the address bar and, for connect, verified like
  a popup connect. A stale or foreign result (another tab, a replay, a
  tampered fragment) is removed from the URL and ignored: `request` stays
  `null`.
- Connect with `requires_api` or `requires_delegation` if users will run
  actions in redirect mode: a connect with neither is not persisted, so
  after the next redirect `state.user` is `null`.
- A rejected or unverified redirect connect keeps a previously stored
  session: `state.user` is that user, `state.request` tells what happened.
- Several `OdinConnect` instances for the same `slug` and `env` on one page
  load (React StrictMode) all get the same outcome, and odin-api is asked
  once, as long as they exist while the result is being read and verified
  (in practice: created in the same render). Once it has been delivered, an
  instance created later on that page load (e.g. one per route) does not
  get it again: its `request` is `null` and its `user` is the stored
  session (`null` after a connect with neither `requires_api` nor
  `requires_delegation`, which is not stored). Keep one instance per app (a
  module-level `const odin = new OdinConnect(...)`) if several parts of the
  page need the result. An app with another `slug` or `env` never sees it.
- `disconnect()` wins over a connect still in flight: a popup or redirect
  connect that finishes verifying after `disconnect()` is neither stored nor
  applied. So does a newer request: when a connect succeeds after another
  `connect()` or action replaced it as `state.request`, its promise still
  resolves with that user (1.6.0), but `state.user`, the stored session and
  the instance's API key are left as they are.
- A pending request that never got its result (the user left Odin) is
  deleted after 10 minutes, the next time the app loads without a result.
- In-memory page state is lost across the round trip (the query string is
  restored). `state.request.input` holds what the request was for; pass
  anything else the page needs to resume as `returnState` (see below).
- `requires_api` works in redirect mode: the JWT comes from odin-api, never
  from the URL.
- `"auto"` redirects when `isInAppBrowser()` is true: a known wallet user
  agent (OKX), an app webview (Android `; wv)`, iOS WebKit without
  `Safari/`), or a mobile browser with an injected wallet (`XverseProviders`,
  `btc_providers`, `unisat`, `okxwallet`, `phantom`, `ethereum`, ...). It errs
  toward redirect, which works everywhere. Call `isInAppBrowser()` yourself
  if you want to choose the mode.

#### Resuming a multi-step flow (`returnState`)

Every call takes an optional `returnState`, handed back as
`state.request.returnState` in both modes (never sent to Odin). In redirect
mode it is kept with the pending request in `sessionStorage`, so it must be
JSON-serializable; bigints are preserved:

```typescript
type Resume = { step: "approve"; token: string; amount: bigint };

// 1. From a button: start the action with what the page needs to resume.
odin.user?.icrcApprove({
  token,
  spender,
  amount,
  returnState: { step: "approve", token, amount } satisfies Resume,
});

// 2. In the subscriber (popup result, or the redirect result after reload).
odin.subscribe(({ request }) => {
  if (request?.action !== "icrc_approve") return;
  const resume = request.returnState as Resume | undefined;
  if (request.status === "success" && resume) {
    // request.detail?.block_index: ledger block of the approval
    goToStep("commit", { token: resume.token, amount: resume.amount });
  } else if (request.error === "outcome_unknown") {
    // it may have gone through: check the allowance before retrying
    checkAllowance(request.input);
  } else if (request.status !== "pending") {
    showError(request.error ?? "Approval was rejected");
  }
});
```

## State and sessions

```typescript
type OdinState = {
  status: "initializing" | "ready";
  user: OdinConnectedUser | null;
  request: OdinRequestState | null; // the latest request; a new one replaces it
  logoutReason?: OdinLogoutReason; // "revoked" | "expired", see Logout on odin.fun
};

type OdinRequestState = {
  id: string; // request_id
  action: "connect" | OdinAction; // "buy" | "sell" | "transfer" | "swap" |
  // "add_liquidity" | "remove_liquidity" | "icrc_approve" | "create_token"
  status: "pending" | "success" | "rejected" | "failed" | "unverified";
  input: /* per action, see below */;
  detail?: OdinActionDetail; // icrc_approve: { block_index }
  returnState?: unknown;
  error?: string; // "failed" / "unverified": why ("outcome_unknown" is an
  // OdinFailureCode); "rejected": OdinRejectReason
};
```

| Member | |
|--------|-|
| `ready(): Promise<OdinState>` | Restores the stored session and applies a redirect result. Started by the constructor; idempotent; never rejects. Without a redirect result the state is `"ready"` right after construction, except when the stored session's key is a P-256 key: it is read from IndexedDB first, so the state stays `"initializing"` for a moment (subscribe, or `await ready()`). |
| `state` / `getState()` | The current snapshot. A new frozen object after every change, the same object in between (what `useSyncExternalStore` needs). |
| `getServerState()` | Always `INITIAL_ODIN_STATE` (`"initializing"`, no user, no request); `useSyncExternalStore`'s `getServerSnapshot`. |
| `restoreSession()` | Deprecated (1.6.0). Synchronous: the stored session's user (`state.user` once `ready()` finished). Does not apply a redirect result. Before `ready()` finished, a user whose session key is a P-256 key (IndexedDB) has no `getIdentity()` yet. |
| `subscribe(listener)` | Calls `listener(state)` after every change, not on subscribe (read `state` after `await ready()`). Returns the unsubscribe function. |
| `user` | `state.user`. |
| `disconnect()` | Clears the stored session and the API key; `user` and `request` become `null`. |
| `isSessionValid()` | A non-expired session exists in storage. |

`input` is what the call was given, without `returnState` and the
principal; amounts stay `bigint`, also across a redirect:

| `action` | `input` |
|----------|---------|
| `connect` | `{ requires_api, requires_delegation, targets }` |
| `buy` | `{ token, btcAmount }` |
| `sell` | `{ token, tokenAmount }` |
| `transfer` | `{ token, amount, destination }` |
| `swap` | `{ fromToken, toToken, fromAmount }` |
| `add_liquidity` | `{ token, btcAmount }` |
| `remove_liquidity` | `{ token, lpAmount }` |
| `icrc_approve` | `{ token, spender, amount }` |
| `create_token` | the token fields, with `image` = the uploaded image URL (never the `File`; set once the upload finished) |

An action is `"success"` when Odin confirms it, `"rejected"` when the user
declines (or closes the popup, see below), and `"failed"` otherwise (popup blocked, Odin reported an error, a
`createToken` validation or upload error, or an
[unknown outcome](#outcome-unknown-check-before-retrying)). The `user.<action>()` promises
work as in 1.6.0: popup mode resolves `true` or rejects; redirect mode never
settles.

#### `success` is not proof of payment

> [!IMPORTANT]
> An action's `"success"` (and a promise that resolves `true`) is only a signal
> for your UI. It is a message received in the user's browser, and users
> control their own browser, so your backend can't rely on it.
>
> Before you give out anything of value (goods, credit, access), your backend
> must check the transaction itself: the token, the amount, the sender and the
> recipient. It must also count each transaction only once. Never accept the
> browser's word that a payment succeeded.

The SDK has no ready-made check for this yet, and a transfer's result carries
no transaction id. If your backend can't confirm a transaction, don't
give out anything for it automatically.

#### Outcome unknown: check before retrying

> [!IMPORTANT]
> When `request.error` is `"outcome_unknown"`, the action may have gone
> through. Check the user's balance or activity (for `icrc_approve`, the
> allowance; for `create_token`, the created tokens) before you offer a retry,
> or the user may pay twice.

In popup mode, a request ends as `"failed"` with `error: "outcome_unknown"`
(type `OdinFailureCode`) when Odin had already sent the action and its result
never came:

- the user closed the popup while the action was running, or
- Odin asked the user to confirm again (for example after a timeout) and the
  user rejected that, which says nothing about the first attempt.

The popup promise rejects with its own text, for example "Transfer outcome
unknown: check the balance or activity before retrying". If Odin reports that
the attempt definitely did not go through, the request ends as `"rejected"`, as
usual. Swap is the exception: it sells first and then buys, so an error does not
prove that nothing happened. A swap that failed after it was sent ends as
`outcome_unknown` when the user then closes the popup or rejects.

The SDK can only tell when Odin reports that it sent the action. Until the Odin
page does so, closing the popup during an action still ends as
`"rejected"` / `popup_closed`.

**Redirect mode** has no such signal, so **any** `"rejected"` action may have
gone through, with or without an `error`. For example, the action times out on
Odin, the user taps Reject, and your app gets a plain `"rejected"`; or the user
presses Back (`navigated_back`). Check the balance or activity before you offer
a retry.

#### Rejection reasons

When Odin cannot offer the request, its error screen has a "Back to app"
button. It returns a `"rejected"` result (popup and redirect mode), and
`request.error` holds a reason code (`OdinRejectReason`). A plain Reject
leaves `error` unset. Popup promises still reject with the 1.6.0 text
("User rejected the connection" / the action's failure text).

| `request.error` | Meaning |
|-----------------|---------|
| `untrusted_origin` | A delegation target canister does not list your origin in its ICRC-28 trusted origins. Add your origin to every target canister's `icrc28_trusted_origins`. |
| `invalid_targets` | A `targets` canister id is invalid or not allowed. |
| `no_targets` | `requires_delegation` without any `targets`. |
| `invalid_session_key` | The session public key is missing or malformed. |
| `missing_request_id` | No request id, or no identity, to bind the identity proof. |
| `unsupported_identity` | The user's wallet cannot sign the identity proof. |
| `no_action` | Odin has no authorize page for this action. |
| `session_revoked` | The user is logged out on odin.fun, so the action cannot run. The SDK logs the user out too (`state.user` becomes `null`, `state.logoutReason` is `"revoked"`); the request stays `"rejected"` (or ends as `"failed"` / `outcome_unknown` if an earlier attempt may have gone through; the user is logged out all the same). Show the logout notice (from `logoutReason`), not an action error, and don't retry the action: it needs a new connect. With `outcome_unknown`, also tell the user to check the balance or activity before repeating the action. A 1.6.0-style popup promise still rejects with the action's failure text, so check `request.error` before showing it. |
| `sdk_unsupported` | This app's odin-connect version is below the minimum Odin supports, so Odin refused the request. Upgrade with `npm install odin-connect@latest`. |
| `popup_closed` | Set by the SDK, popup mode only: the popup was closed without an answer (checked every 500 ms, then a 1.5 s grace period for an answer posted just before the close). If Odin had already sent the action, the request ends as `"failed"` / `outcome_unknown` instead. |
| `navigated_back` | Set by the SDK, redirect mode only: the user pressed Back on Odin and the browser restored the app page from its back-forward cache without a result. An action may still have gone through: check the balance or activity before retrying. |

A closed popup settles the pending `connect()` or action as `"rejected"` /
`popup_closed`, so the app never waits forever; the popup promise rejects
with the same text as a user rejection. (An action that Odin had already sent
ends as [`outcome_unknown`](#outcome-unknown-check-before-retrying).) Odin posts its answer and then closes
the popup, so the SDK waits a 1.5 s grace period after it sees the
popup closed: an answer arriving in that time is handled as usual (a connect
is still fully verified). An answer after the grace period is ignored.

Odin may add codes; treat an unknown one as a plain rejection. In redirect mode,
check before retrying after any rejected action
(see [Outcome unknown](#outcome-unknown-check-before-retrying)).

#### SDK version check

Since 2.4.0, every authorize URL carries the SDK version as `sdk_v` (for
example `sdk_v=2.4.0`), so Odin can tell which odin-connect release opened
it.

- **Behind the recommended version:** the request works as usual. Odin adds
  a hint to its answer and the SDK logs one `console.warn` per page load,
  for you, not your users:
  `[odin-connect] This app uses odin-connect 2.4.0; the latest is 2.5.0. ...`
  If a later answer adds a minimum supported version, the SDK logs once
  more, naming it.
- **Below the minimum supported version:** Odin shows its users a "no longer
  supported" screen instead of the approve screen. If the user taps "Back
  to app" there, the request settles as `"rejected"` with
  `request.error === "sdk_unsupported"`. If they close the popup instead,
  `error` is `"popup_closed"` (popup mode); if they press Back, it is
  `"navigated_back"` (redirect mode). Don't rely on `sdk_unsupported` alone
  to detect an outdated SDK.

Either way, upgrade with `npm install odin-connect@latest`. Nothing in your
code needs to handle the warning.

### Session persistence

A verified `connect()` with `requires_api` or `requires_delegation` is
persisted to `localStorage`, and `ready()` restores it on the next load
(including sessions stored by 1.6.0 and 1.7.0). A connect with neither is
kept in memory only. A new verified connect replaces the stored session.

```typescript
if (odinConnect.isSessionValid()) {
  // A non-expired session exists in storage
}

// Clears persisted session data, the API key, state.user and state.request
odinConnect.disconnect();
```

#### Logout on odin.fun

A stored session with an API key (`requires_api`) ends when odin-api stops
accepting its JWT: it expired, or the user logged out on odin.fun. The SDK
then logs the user out: `state.user` becomes `null` and the stored session and
API key are cleared, so apps that render from `state` need no code for it.
On `env: "legacy"` (legacy.odin.fun and odin-api `/v1`) the session check
runs too, but a logout on legacy.odin.fun ends app sessions only once `/v1`
turns on its session store; until then only an expired or refused key
logs the user out there. Unlike `disconnect()`, `state.request` is kept, so a request in flight still
settles (e.g. a `createToken` whose image upload got the `401` ends as
`"failed"`).

- **Session check:** on page load and when the tab becomes visible or regains
  focus, the SDK asks odin-api `GET /connect/session` whether the session is
  still alive, at most once per `sessionCheckIntervalMs` (default 5 minutes,
  `0` = every time). All tabs of the app share that timer. A logout on
  odin.fun is noticed at the first load or focus after this time; nothing
  checks while a tab just stays focused. Because the timer is shared, a
  check in one tab also delays the next check in the others, even when they
  hold an older session (for example after a re-connect in another tab), by
  up to one interval.
- **Any API call:** a `401` on a request sent with the API key (for example
  an image upload or a communities call) logs the user out at once.
- **Any action:** when Odin rejects an action with `session_revoked` (the
  user is logged out on odin.fun), the SDK logs the user out at once, with or
  without an API key. The request stays `"rejected"` with that `error`.
  Show the logout notice, not an action error, and don't retry the action.
  If the request ended as `"failed"` / `outcome_unknown` instead, also tell the
  user to [check before repeating it](#outcome-unknown-check-before-retrying).
- Being offline, a `5xx` or a `403` is not a logout: the session is kept and
  the next load or focus checks again. On `env: "legacy"`, a `404` (from a
  `/v1` deployment without the session check) is not a logout either; the
  SDK then asks again after `sessionCheckIntervalMs`.

`state.logoutReason` says why, when the SDK logged the user out on its own:
`"revoked"` (the user is logged out on odin.fun: an action came back with
`session_revoked`, or odin-api refused a key that had not expired) or
`"expired"` (the key had reached its expiry time, within
5 minutes to allow for the device's clock). It is absent after your own
`disconnect()` and when a reload finds an expired stored session, cleared once
a user is connected again, and not persisted across reloads.

```typescript
odinConnect.subscribe((state) => {
  if (state.logoutReason === "revoked") {
    showToast("You were signed out on odin.fun");
  }
});
```

### Custom app slug

Storage keys are scoped by a slug derived from your app name: the name in lowercase kebab-case plus a short hash of it, so the key is `odin_connect:<slug>-<hash>:<env>:session` (e.g. `"My App"` becomes `my-app-12b`, key `odin_connect:my-app-12b:prod:session`). Renaming the app therefore starts with no stored session. You can provide a custom slug to control the storage key; it is used as is:

```typescript
const odinConnect = new OdinConnect({
  name: "My App",
  slug: "myapp-v2", // Storage key: odin_connect:myapp-v2:prod:session
  env: "prod",
});
```

> **Notes:**
> - Sessions with a delegation chain are automatically invalidated when the delegation expires.
> - Calling `disconnect()` in one tab clears the session for all tabs on the same origin.
> - In environments where `localStorage` is unavailable (SSR, strict privacy mode), session persistence is silently skipped.
> - A P-256 session key lives in IndexedDB, next to the session in `localStorage`; clearing only one of them ends a session with a delegation.
> - On a server (no `window`) the constructor does not touch the browser and `state` stays `"initializing"`.

## Migrating to 2.0.0

> **Using a coding agent?** Point it at
> [`MIGRATION-2.0.md`](./MIGRATION-2.0.md) (also shipped in the package
> from 2.0.0 on, at `node_modules/odin-connect/MIGRATION-2.0.md`): step-by-step upgrade
> instructions written for agents, with search commands, code changes,
> pitfalls and a verification checklist.

2.0.0 makes connect results verifiable, stops sending secrets through URLs,
supports wallet in-app browsers by default, and delivers every result
through one state store. It needs the Odin frontend and odin-api that
support `v=2` (already deployed before this release).

### From 1.6.0

Popup code keeps working unchanged: `restoreSession()` is still synchronous
and returns the stored session's user, `connect()` still resolves with the
user or rejects, and actions still resolve `true` or reject. No `await` or
other edit is needed.

```typescript
// 1.6.0 code, unchanged in 2.0 (popup mode)
const odin = new OdinConnect({ name: "My App", env: "prod" });
let user = odin.restoreSession(); // deprecated, still synchronous
connectButton.onclick = async () => {
  user = await odin.connect({ requires_api: true });
};
```

Then, in order of importance:

1. **Wallet in-app browsers** (the new default `mode: "auto"` redirects
   there): a redirect reloads the page, so an awaited `connect()` or action
   never returns, and `restoreSession()` does not see the result. Render
   from `state` as in [Getting Started](#getting-started):

   ```typescript
   odin.subscribe(({ user, request }) => render(user, request));
   const { user, request } = await odin.ready(); // applies a redirect result
   render(user, request);
   ```

   To keep popups everywhere instead (they cannot return a result inside
   those wallet browsers), pass `mode: "popup"`.
2. Replace `restoreSession()` with `(await odin.ready()).user` or
   `odin.state.user` when convenient; it is deprecated.
3. If your page reads URL query state on load, read it after
   `await odin.ready()`: Odin returns to the page path without the query,
   and the SDK restores it.
4. Make sure the app can reach `api.odin.fun` (CSP `connect-src`): every
   connect is verified by odin-api.

### From 1.7.0

As above, plus: `handleRedirectResult()` and the `OdinRedirectResult` type
are gone, and `restoreSession()` no longer finishes a redirect-mode connect
(1.7.0 did). Read redirect outcomes from `(await odin.ready()).request` /
`subscribe()` instead (`status: "success"` replaces `"connected"`, and the
user is `state.user`). If you passed `mode: "redirect"` or `"auto"`,
nothing else changes; `"popup"` was the 1.7.0 default.

### Breaking changes in 2.0

Relative to 1.6.0 and 1.7.0:

- **Default `mode` is `"auto"`** (1.7.0 defaulted to `"popup"`; 1.6.0 had
  popups only): redirect mode inside wallet in-app browsers and app
  webviews (`isInAppBrowser()`), popups elsewhere.
- **Connect results are verified.** Every connect sends `v=2`, a
  `request_id` and `session_pubkey`, and is checked locally and by odin-api
  (`POST /connect/verify`). A result that fails is `"unverified"`: popup
  `connect()` rejects with an `OdinConnectVerificationError`, nothing is
  stored. `requires_api` fails when odin-api issues no JWT. The JWT comes
  only from odin-api, never from the Odin page.
- **`session_key` is no longer sent**; Odin only receives the public key.
- **A blocked connect popup rejects** ("Failed to open authorize/connect
  window, please always allow popups and try again") and settles
  `state.request` as `"failed"`. In 1.6.0 / 1.7.0 the promise never settled.
- **A new verified connect replaces the stored session**, even when it asks
  for neither `requires_api` nor `requires_delegation` (the previous user's
  JWT and delegation are cleared).
- **Only the latest request updates the state.** A connect that succeeds
  after a newer `connect()` / action replaced it, or after `disconnect()`,
  still resolves its promise but no longer sets the user or the stored
  session.
- **1.7.0 only:** `handleRedirectResult()` / `OdinRedirectResult` were
  removed (use `ready()` / `state.request`), and `restoreSession()` no
  longer consumes redirect connect results.
- Redirect mode returns to `origin + pathname` (no query, no fragment) and
  restores the query once the result is read.
- **A popup closed without an answer settles the request** as `"rejected"`
  with `error: "popup_closed"` (after a 1.5 s grace period); the promise
  rejects with the usual rejection text. In 1.6.0 / 1.7.0 it never settled.

### New in 2.0

- State API: `ready()`, `state`, `getState()`, `getServerState()`,
  `subscribe()`, `user`, `INITIAL_ODIN_STATE` (see
  [State and sessions](#state-and-sessions)). Popup and redirect results
  both land in `state.request`.
- `requires_api` works in redirect mode (1.7.0 rejected it).
- `returnState` on every call; action results can carry `detail`
  (`icrc_approve`: `block_index`). Popup actions still resolve
  `true`.
- Rejection reasons: a `"rejected"` request carries `state.request.error`
  (`OdinRejectReason`, e.g. `untrusted_origin`, `no_targets`,
  `popup_closed`) when Odin's "Back to app" or a closed popup ended it (see
  [Rejection reasons](#rejection-reasons)).

### Upgrading from 2.0 to 2.1

2.1.0 ends the app's session when the user logs out on odin.fun. There is
no breaking change: `npm install odin-connect@^2.1.0` and nothing else is
required. What to know:

- **Upgrade before the v1 proof deadline.** 2.1 asks Odin for a v2 identity
  proof (with the user's odin.fun session id, see
  [Verified connect](#verified-connect)). odin-api will stop accepting v1
  proofs on a date announced with this release (30 days after it). After
  that date, connect fails with 2.0.x on `env` `"prod"`, `"staging"`, `"dev"`
  and `"local"`. `"legacy"` (odin-api `/v1`) keeps accepting v1 proofs until a
  separate date, announced later.
- **The SDK can log the user out on its own** (see
  [Logout on odin.fun](#logout-on-odinfun)): `state.user` becomes `null`
  without a call to `disconnect()`. Apps that render from `state` already
  handle it. Code that kept its own copy of the user (or of the API key)
  must clear it when `state.user` becomes `null`.
- **`state.logoutReason`** (`"revoked"` | `"expired"`, type
  `OdinLogoutReason`) says why, so the app can show e.g. "You were signed
  out on odin.fun". Do not start `connect()` automatically when it is set:
  let the user sign in again.
- **`session_revoked`**: an action rejected because the user is logged out
  on odin.fun ([Rejection reasons](#rejection-reasons)).
- **`sessionCheckIntervalMs`** (constructor option, default 5 minutes): how
  often the SDK asks odin-api whether the session is still alive. The check
  uses `api.odin.fun`, which the CSP must already allow since 2.0.

### Upgrading from 2.1 to 2.2

2.2.0 adds an opt-in non-extractable session key, `sessionKey: "p256"` (see
[The session key](#the-session-key)). There is no breaking change: without
the option, nothing changes. Before you turn it on:

- **Odin must accept P-256 keys in your environment first.** P-256 support
  in odin.fun's authorize page and in odin-api's `POST /connect/verify`
  ships separately from this SDK, on `dev` first (`prod` and `staging` share
  odin-api `/v2`). Until it is live in your environment, a connect with
  `"p256"` ends `"unverified"`; there is no fallback. Test one connect with
  the option before you ship it. `legacy` always uses Ed25519. If your
  backend verifies logins with `odin-auth-verify`, use 0.0.4 or later.
- **The delegation identity after a reload arrives with `ready()`.** The
  P-256 key is read from IndexedDB, which is asynchronous. `state.user`
  (after `ready()`) has it; the deprecated `restoreSession()` called before
  `ready()` finished returns the user with `getIdentity()` still `null`.
  Build canister actors from `state.user`, or after `await ready()`.
- **`state.status` can stay `"initializing"` briefly after construction.**
  Restoring a session whose key is a P-256 key waits for IndexedDB, so code
  that reads `state` once right after `new OdinConnect()` may see
  `"initializing"` and no user. Subscribe (or `await ready()`) instead.
- **Stored sessions keep working** with either setting: 2.0/2.1 sessions
  keep their Ed25519 key until they expire; new connects use a P-256 key
  where the browser allows it.
- **`SessionData.sessionKey`** (if your code reads the stored session) is now
  `idb:<id>` for a P-256 key, the Ed25519 key's JSON for the fallback, or
  `""` for a session without a delegation (no key is kept for it).
- Clearing only IndexedDB, or only `localStorage`, ends a session with a
  delegation; the user connects again.

### `odinConnect.api` deprecations

The release that adds [`odin-connect/api`](#reading-data-without-login-odin-connectapi)
has no breaking change. It marks `apiKey`, `onUnauthorized`,
`verifyConnect()`, `checkConnectSession()`, `BASE_URL` and `ENV` on
`odinConnect.api` as deprecated (removed from the public type in 3.0), and
failed requests from uploads, community calls and the connect calls now
throw [`OdinApiError`](#errors) (same message, plus `status`). Checks made
before a request is sent (upload validation, "API key is not set") still
throw a plain `Error`. See
`MIGRATION-2.0.md` for the checklist.

### Changes after 2.4.0

- **Amounts are always `bigint`, as the types say.** Up to 2.4.0, reads
  (balances, tokens, liquidity, activity) returned a small amount as a
  `number` and only a very large one as a `bigint`. Code that relied on the
  `number` must change: use `5000n` in comparisons with `===`, convert with
  `Number(amount)` before mixing it with numbers or calling `Math.*` or
  `.toFixed()`, and convert it before `JSON.stringify`, which throws on a
  `bigint`. Divide with `Number(a) / Number(b)`, because `a / b` now drops the
  fraction. Don't subtract amounts in a `sort` comparator, which throws;
  compare them with `<` and `>`. Render `amount?.toString()` with React 18,
  which shows nothing for a `bigint`.
- **Sort tokens with `holder_count`.** `holders_count` is deprecated and will
  be removed in 3.0. Up to 2.4.0 it was sent as is and the API ignored it, so
  the tokens came back in another order; now it is sent as `holder_count`.
- **Handle `outcome_unknown`.** A popup action that Odin had already sent when
  the user closed the popup now ends as `"failed"` with
  `error: "outcome_unknown"`, not as `"rejected"` / `popup_closed`. Check the
  balance or activity before you offer a retry (see
  [Outcome unknown](#outcome-unknown-check-before-retrying)). It only happens
  once the Odin page reports that it sent the action. In redirect mode, do the
  same check after any `"rejected"` action.

## Connected User Operations

Once connected, `odinConnect.user` (`state.user`) is a `ConnectedUser` with the following capabilities:

### Fetching User Data

All data methods accept a `{ page, limit }` pagination object:

```typescript
const profile       = await user.getUser();
const balances      = await user.getBalances({ page: 1, limit: 10 });
const balance       = await user.getBalance("2jjj"); // Single token balance (or null)
const tokens        = await user.getTokens({ page: 1, limit: 10 });
const createdTokens = await user.getCreatedTokens({ page: 1, limit: 10 });
const liquidity     = await user.getLiquidity({ page: 1, limit: 10 });
const activity      = await user.getActivity({ page: 1, limit: 10 });
const achievements  = await user.getAchievements({ page: 1, limit: 10 });
const transactions  = await user.getTransactions({ page: 1, limit: 10 });
const stats         = await user.getStats();
const avatarUrl     = user.buildAvatarImageUrl(); // sync, env-aware CDN URL
```

#### Token image URL

Token images are not user-scoped, so build them with the `OdinUtils.buildTokenImageUrl` utility from a token id. Pass the target env (defaults to `"prod"`):

```typescript
import { OdinUtils } from "odin-connect";

const imageUrl = OdinUtils.buildTokenImageUrl("2jjj"); // env-aware CDN URL (prod)
const devUrl   = OdinUtils.buildTokenImageUrl("2jjj", odinConnect.currentEnv);
```

#### Getting the BTC balance

BTC is a regular token with the id `"btc"`, so fetch it with `getBalance`:

```typescript
// Connected user
const btc = await user.getBalance("btc"); // Balance | null (null = no BTC held)

// Or with the read-only API client (no auth required)
const btc = await odinConnect.api.getBalance(principal, "btc");
```

`balance` is a `bigint` in **millisatoshis** (1 BTC = 100,000,000,000 millisats).
Convert to BTC for display:

```typescript
const asBtc = btc ? Number(btc.balance) / 1e11 : 0;
```

> See [General Notes](#general-notes) — all BTC amounts are in millisatoshis.

### Trading

An action's `"success"` is only a signal for your UI: see [`success` is not proof of payment](#success-is-not-proof-of-payment).

#### Buy tokens

```typescript
await user.buy({
  btcAmount: 10_000_000n, // Amount in millisatoshis
  token: "2jjj",
});
```

#### Sell tokens

```typescript
await user.sell({
  tokenAmount: 20_000_000n,
  token: "2jjj",
});
```

#### Transfer tokens

```typescript
await odinConnect.transfer({
  principal: "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe",
  destination: "vv5jb-7sm7u-vn3nq-6nflf-dghis-fd7ji-cx764-xunni-zosog-eqvpw-oae",
  token: "2jjj",
  amount: 20_000_000n,
});
```

#### Swap tokens

```typescript
await user.swap({
  fromToken: "2jjj",
  toToken: "abc1",
  fromAmount: 10_000_000n,
});
```

#### Approve a spender (ICRC-2)

Authorizes a `spender` to transfer up to `amount` of a token on the user's behalf. The user's `principal` is supplied automatically from the connected session.

```typescript
await user.icrcApprove({
  token: "2jjj",       // Token to approve
  spender: "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe", // Principal allowed to spend
  amount: 20_000_000n, // Allowance in millisatoshis
});
```

### Liquidity

#### Add liquidity

```typescript
await user.addLiquidity({
  btcAmount: 20_000_000n,
  token: "2jj",
});
```

#### Remove liquidity

```typescript
await user.removeLiquidity({
  btcAmount: 20_000_000n,
  token: "2jj",
});
```

### Token Creation

> **Note:** `requires_api` must be set to `true` when connecting.

```typescript
const user = await odinConnect.connect({ requires_api: true });

await user.createToken({
  image: file,        // A File (PNG, JPEG, WebP, GIF, or AVIF; max 200KB)
  principal: "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe",
  name: "Test Token",       // 3-30 characters
  ticker: "TEST",           // 3-10 uppercase alphanumeric, at least 2 letters
  vanity_ticker: "",        // Optional, 1-10 characters (any unicode), no surrounding whitespace
  description: "A test token",  // Optional, max 100 characters
  website: "https://example.com",  // Optional, valid URL
  telegram: "",             // Optional, valid Telegram URL
  twitter: "",              // Optional, valid Twitter/X URL
  buy: 20_000_000n,         // Optional, pre-buy amount in millisats
  discount: "",             // Optional, 10 alphanumeric characters
});
```

## Public API

The API client is available at `odinConnect.api` and does **not** require authentication for read operations.

### Reading data without login (`odin-connect/api`)

To read Odin data without signing anyone in (on a server, in SSR, in a script
or bot, or in a page that only shows data), import `OdinApi` from
`odin-connect/api`. It has the same read methods as `odinConnect.api` (see
[Tokens](#tokens), [Users](#users) and the community reads under
[Communities](#communities)), needs no `window` or storage, and doesn't load
the auth and trading code or `@dfinity/*`.

```typescript
import { OdinApi } from "odin-connect/api";

const api = new OdinApi({ env: "prod" }); // env defaults to "prod"

const token = await api.getToken("2jjj");
const top = await api.getTokens({ page: 1, limit: 10 });
const community = await api.communities.getCommunity(principal);
```

- `OdinApi` never holds a user's API key, so there is no `apiKey` option.
  Calls that need a logged-in user (uploads, joining or leaving a
  community, member management) are only on `odinConnect.api` and
  `ConnectedUser`.
- Every failed call throws an [`OdinApiError`](#errors).
- TypeScript resolves the `odin-connect/api` types with
  `"moduleResolution": "bundler"`, `"node16"` or `"nodenext"`; the older
  `"node"` setting ignores the package's `exports` map.

### Errors

A failed odin-api call throws an `OdinApiError`:

| Field | Value |
| --- | --- |
| `name` | `"OdinApiError"` |
| `message` | The API's own message when it sent one (validation messages joined with `"; "`) |
| `status` | The HTTP status, when a response came back (absent for network errors) |
| `cause` | The original error |

```typescript
try {
  await api.getToken("nope");
} catch (error) {
  if (error instanceof Error && error.name === "OdinApiError") {
    console.log(error.status, error.message);
  }
}
```

Check `name` rather than `instanceof OdinApiError`: `instanceof` fails when an
app ends up with two copies of the SDK.

`OdinApi` throws `OdinApiError` from every method, including when a
response cannot be processed (`cause` holds the original error). On
`odinConnect.api`, failed requests from uploads, community calls and the
connect calls throw it too; checks made before a request is sent (upload
validation, "API key is not set" on uploads and mutations) still throw a
plain `Error`. The plain
reads (`getToken`, `getTokens`, `getUser`, …) still throw the axios error in
2.x so existing `err.response.status` checks keep working. From 3.0 they
throw `OdinApiError` as well.

**Deprecated on `odinConnect.api`** (still working in 2.x, removed from the
public type in 3.0): `apiKey` (getter and setter), `onUnauthorized`,
`verifyConnect()`, `checkConnectSession()`, `BASE_URL` and `ENV`. They are
internal to `OdinConnect`. In particular, don't read, copy or set `apiKey`:
render from `state.user` and make user-scoped calls through
`ConnectedUser`. Use `env` instead of `ENV`.

### Tokens

```typescript
// List tokens with sorting and filtering
const tokens = await odinConnect.api.getTokens(
  { page: 1, limit: 10 },         // Pagination
  { field: "marketcap", direction: "desc" },  // Sort (optional)
  { marketcap_min: 100_000_000n }  // Filters (optional)
);

// Get a single token by ID
const token = await odinConnect.api.getToken("2jjj");
```

**Available sort fields:** `marketcap`, `volume`, `volume_24`, `price`, `price_delta_5m`, `price_delta_1h`, `price_delta_6h`, `price_delta_1d`, `holder_count`, `power_holder_count`, `txn_count`, `ascension`, `created_time`, `last_action_time`

`holders_count` is a deprecated name for `holder_count`. It sorts the same way
and will be removed in 3.0.

**Available filters:**

| Filter | Type | Description |
|--------|------|-------------|
| `ascended` | `boolean` | Token has ascended |
| `etched` | `boolean` | Token has been etched |
| `external` | `boolean` | External (Bitcoin) token |
| `verified` | `boolean` | Verified token |
| `has_website` | `boolean` | Has a website |
| `has_twitter` | `boolean` | Has a Twitter account |
| `has_telegram` | `boolean` | Has a Telegram group |
| `marketcap_min` / `marketcap_max` | `bigint` | Market cap range (millisats) |
| `volume_min` / `volume_max` | `bigint` | Volume range (millisats) |
| `holders_min` / `holders_max` | `number` | Holder count range |
| `price_min` / `price_max` | `number` | Price range |
| `search` | `string` | Search by name or ticker |

### Users

```typescript
// Get activities (no principal required)
const activity = await odinConnect.api.getUserActivity({
  pagination: { page: 1, limit: 10 },
});

// Get token by id
const token = await odinConnect.api.getToken("2jjj");

// Get user profile by id
const user = await odinConnect.api.getUser(
  "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe"
);

// Get user balances by user id
const balances = await odinConnect.api.getBalances(
  "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe",
  { page: 1, limit: 20 }
);

// Get balance for a specific token (returns Balance or null)
const balance = await odinConnect.api.getBalance(
  "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe",
  "2jjj"
);

// Get activities by user id
const activity = await odinConnect.api.getUserActivity(
  "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe",
  { page: 1, limit: 10 }
);

// Get transactions by user id
const transactions = await odinConnect.api.getUserTransactions(
  "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe",
  { page: 1, limit: 10 }
);

// Get user stats
const stats = await odinConnect.api.getUserStats(
  "veyov-kjgrf-hke6v-6d63i-sdwae-oldgg-huau6-ke5g3-rllp2-5jhca-uqe"
);
```

### Communities

Communities are user accounts that opened a community page. Reads are public; when a user is connected with `requires_api: true` the SDK also sends their API key, so responses include the caller's `membership`, `chat_access` and (for owners/admins) `stats.fees_*`. Every method rejects with an `Error` carrying the API's message (for example the 403 on a private community you are not a member of), never a raw axios error.

```typescript
// List public communities
const communities = await odinConnect.api.communities.getCommunities(
  { page: 1, limit: 10 },                      // Pagination
  { field: "member_count", direction: "desc" }, // Sort (optional)
  { search: "odin" }                            // Filters (optional)
);

// Communities the connected user belongs to (requires an API key)
const mine = await odinConnect.api.communities.getCommunities(
  { page: 1, limit: 10 },
  undefined,
  { role_in: ["owner", "admin", "moderator", "member"] }
);

// One community, with the caller's membership and chat access
const community = await odinConnect.api.communities.getCommunity(principal);
community.membership;                       // "owner" | "admin" | "moderator" | "member" | null
community.chat_access.private.can_post;     // boolean
community.public_chat_threshold;            // bigint (msats) or null

// Members (newest first), optionally filtered by role
const members = await odinConnect.api.communities.getMembers(
  principal,
  { page: 1, limit: 20 },
  "moderator"
);

// Tokens the community recommends
const picks = await odinConnect.api.communities.getRecommendedTokens(
  principal,
  { page: 1, limit: 20 }
);

// Banner image URL
const banner = odinConnect.api.communities.getBannerImageUrl(principal);
```

**Available sort fields:** `member_count`, `volume_7d`, `volume_30d`, `volume_6m`, `volume_total`, `power_users_7d`, `power_users_30d`, `power_users_6m`, `power_users_total`, `users_7d`, `users_30d`, `users_6m`, `users_total` (`fees_*` sorts are only honoured for platform admins)

**Available filters:**

| Filter | Type | Description |
|--------|------|-------------|
| `search` | `string` | Match username, bio or principal (max 128 chars) |
| `role_in` | `OdinCommunityRole[]` | Only communities where the connected user holds one of these roles. Requires an API key (rejects with an `OdinApiError` `"API key is not set"` otherwise; not available on `OdinApi`); an empty array means no role filter. |

#### Member actions

These require the user to be connected with `requires_api: true` (the SDK sends the API key as a Bearer token) and reject with the API's error message otherwise (`"API key is not set"`, `"Already a member"`, ...). Role changes follow the hierarchy `owner > admin > moderator > member`: you can only act on roles below your own, and `owner` is never assignable.

```typescript
const c = odinConnect.api.communities;

await c.join(principal);                                  // public communities only
await c.leave(principal);                                 // the owner cannot leave
await c.addMember(principal, userPrincipal, "moderator"); // owner/admin
await c.updateMemberRole(principal, userPrincipal, "admin");
await c.kickMember(principal, userPrincipal, "spam");     // admin+, reason optional
await c.addRecommendedToken(principal, "2jjj", "Our token"); // owner/moderator
await c.removeRecommendedToken(principal, "2jjj");
```

Not covered yet: enabling/editing a community profile (multipart banner upload) and community chat (`/comments` with `context_type=community`).

## Utilities

OdinConnect exports utility functions under `OdinUtils`:

```typescript
import { OdinUtils } from "odin-connect";

// Convert a decimal amount to the on-chain bigint representation
const amount = OdinUtils.convertToOdinAmount("1.5", token);
// For a token with decimals=3, divisibility=8 → 150_000_000_000n
```

### Token Field Validators

Validators are available for token creation fields:

```typescript
import { OdinUtils } from "odin-connect";

OdinUtils.createTokenValidators.name("My Token");        // 3-30 chars
OdinUtils.createTokenValidators.ticker("TEST");           // 3-10 uppercase alphanumeric
OdinUtils.createTokenValidators.vanity_ticker("Tëst🚀");   // Optional, max 10 unicode code points, no surrounding whitespace
OdinUtils.createTokenValidators.image(file);              // PNG/JPEG/WebP/GIF/AVIF, max 200KB
OdinUtils.createTokenValidators.description("A token");   // Max 100 chars
OdinUtils.createTokenValidators.website("https://...");   // Valid URL
OdinUtils.createTokenValidators.twitter("https://x.com/...");
OdinUtils.createTokenValidators.telegram("https://t.me/...");
```

## Configuration

### Environments

| Environment | Frontend URL | API Base URL |
|-------------|-------------|-------------|
| `prod` (default) | `https://odin.fun` | `https://api.odin.fun/v2` |
| `staging` | `https://staging.odin.fun` | `https://api.odin.fun/v2` |
| `dev` | `https://dev.odin.fun` | `https://api.odin.fun/dev` |
| `local` | `http://localhost:5173` | `https://api.odin.fun/dev` |
| `legacy` | `https://legacy.odin.fun` | `https://api.odin.fun/v1` |

```typescript
const odinConnect = new OdinConnect({
  name: "My App",
  env: "dev", // Use development environment
});
```

## Types

All types are exported with the `Odin` prefix:

```typescript
import type {
  OdinUser,
  OdinBalance,
  OdinBaseToken,
  OdinToken,
  OdinTokenWithBalance,
  OdinActivity,
  OdinTransaction,
  OdinAchievement,
  OdinAchievementCategory,
  OdinCommunity,
  OdinCommunityListItem,
  OdinCommunityDetail,
  OdinCommunityProfile,
  OdinCommunityStats,
  OdinCommunityRole,
  OdinCommunityMember,
  OdinCommunityMemberBan,
  OdinCommunityRecommendedToken,
  OdinChatAccess,
  OdinChatAccessDenialReason,
  OdinCommunitySortableFields,
  OdinCommunityFilterFields,
  OdinConnectedUser,
  OdinState,
  OdinRequestState,
  OdinRequestStatus,
  OdinRequestInput,
  OdinAction,
  OdinActionDetail,
  OdinFailureCode,
  OdinRejectReason,
  OdinLogoutReason,
  OdinApi,
  OdinApiClient,
  OdinApiOptions,
  OdinCommunitiesReader,
  SessionData,
} from "odin-connect";
```

`OdinApiError` is a class (a value export) from both `odin-connect` and
`odin-connect/api`. `odin-connect/api` also exports the model types (`OdinToken`, `OdinUser`,
`OdinCommunity`, …) and `OdinPagination`, `OdinSort`,
`OdinPaginatedResponse`, so a read-only app needs only that entry.

## Demo

This repository includes a working demo application in the `/demo` folder.

```bash
# Build the library and start the demo dev server
npm run demo

# Or run just the demo (if already built)
npm run demo:start
```

## Starter Template

Bootstrap a new app with [odin-app-template](https://github.com/Toniq-Labs/odin-app-template/) — a ready-to-clone scaffold wiring up OdinConnect. Live example: [odin-app-template.netlify.app](https://odin-app-template.netlify.app).

## General Notes

- All BTC amounts are in **millisatoshis** (1 BTC = 100,000,000,000 millisats)
- All trading actions (buy, sell, transfer, swap, liquidity) open a popup (or redirect) for user authorization; the outcome lands in `state.request`, and the popup-mode promise resolves `true` or rejects
- API data methods return paginated results; pass `{ page, limit }` to control pagination
- The SDK uses `postMessage` for secure cross-origin communication between your app and the Odin frontend popup
- Fields typed `bigint` (balances, amounts, market caps) are always `bigint`, whatever the size of the value; `null` stays `null`
