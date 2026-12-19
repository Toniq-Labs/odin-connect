# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

`odin-connect` — TypeScript SDK for the [Odin](https://odin.fun) token platform on the Internet Computer (ICP). Published to npm; consumers import the `OdinConnect` class. Handles user auth, token trading, liquidity, and REST API calls. Browser-only (depends on `window`, `localStorage`, `postMessage`).

## Commands

```bash
npm run build          # bundle src/index.ts, src/api/index.ts and src/ws/index.ts -> dist/ via tsup (ESM, minified, .d.ts, shared chunk)
npm test               # vitest (watch mode by default)
npx vitest run         # single non-watch run (what CI effectively needs)
npx vitest run src/api/api.test.ts   # one test file
npm run demo           # build SDK, install it into demo/, run demo Vite dev server
npm run audit          # npm audit, production deps only, fails on moderate+ (also in demo/: fails on high+)
npm run release        # release-it: bump version, tag v${version}, npm publish
```

CI runs `npm test` (`.github/workflows/pr.yml`) and `npm run audit` in root and `demo/` (`.github/workflows/audit.yml`) on every PR. Node 20.18.

Tests use `environment: "jsdom"` with `globals: true` — no per-file vitest imports needed. Tests live next to source as `*.test.ts` and are excluded from the build (`tsconfig.json`).

## Architecture

Layered. Public surface is small; everything else is internal services composed in `Connect`'s constructor.

Source folders are layers, checked by [src/boundaries.test.ts](src/boundaries.test.ts):

- `src/core/` — internal shared code (env tables, `HttpClient`, models, utils). Imports only `core/`.
- `src/api/` — the REST client. Imports only `core/` and `api/`.
- `src/ws/` — the websocket client (`odin-connect/ws`). Imports only `core/`, `api/` and `ws/`.
- `src/services/` — auth, state, redirect, actions (browser-only). May import anything.

`core/`, `api/` and `ws/` must not use browser globals (`window`, `localStorage`, …) or keep module-level mutable state (top-level `let`, `new Map()` …), so they run in Node and can later move into their own packages. Module-level caches belong in `services/`.

- [src/index.ts](src/index.ts) — the main entry (`odin-connect`). Only `OdinConnect` (the `Connect` class), `OdinApiError`, a few helpers and types are exported, all prefixed `Odin*`. Adding a public export means editing this file.
- [src/api/index.ts](src/api/index.ts) — the `odin-connect/api` entry: `OdinApi`, `OdinApiError` and the model types, for reads without `OdinConnect`. Each entry is a tsup `entry` and an `exports` key in `package.json`; with `splitting: true` shared code goes into a chunk, so keep what `api/` imports free of `services/` and `@dfinity/*` (check `dist/chunk-*.js` imports after a build).
- [src/ws/index.ts](src/ws/index.ts) — the `odin-connect/ws` entry (experimental): `OdinWs`, `OdinWsError`, `odinChannels`, message types. [src/ws/client.ts](src/ws/client.ts) `OdinWs`: one connection to the odin-ws gateway (`WS_GATEWAY_ENV`; `legacy` unsupported), first-frame `auth` with a channel-scoped token from `POST /ws/token` (`OdinApi.getWsToken`, anonymous; `ConnectedUser.getWsToken` for `setUser(user)`), renewed 30–35 s before expiry and presented in place; subscribe after `auth_ack`, refusals by token `denied`/missing `granted` or by the `subscription_ack` diff go to `onDenied`; heartbeat/pong, reconnect backoff, `degraded` after 3 auth refusals. Login swaps the token in place, logout/user switch reconnects. Timings copied from odin.fun's `odin-socket.ts`. [src/ws/channels.ts](src/ws/channels.ts) is the only place channel names are built; [src/ws/messages.ts](src/ws/messages.ts) maps a channel to its payload type (`OdinWsMessage<C>`) and re-casts amounts to `bigint`; [src/ws/frames.ts](src/ws/frames.ts) parses gateway frames with `@apimatic/json-bigint`. New typed channel = a builder, a branch in `OdinWsMessage` and `channelFamily`, a `liftPayload` case.
- [src/services/connect.ts](src/services/connect.ts) — `Connect`, the entry point. Owns the API/canister/window/storage instances and the state store. `connect()` records a pending request, then opens a popup and settles it from a `postMessage` (or, in redirect mode — the default `"auto"` inside wallet in-app browsers — navigates the tab). `ready()` (auto-started by the constructor, idempotent, shared per `slug:env` via the module-level `redirectOutcomes` cache with instances whose `ready()` starts before the outcome settled; later instances get `request: null` and the stored session) restores the stored session and consumes/verifies a redirect result into the state. A popup connect only sets `state.user` / persists / sets the API key when it is still `state.request` (`disconnect()` clears it); a redirect result is dropped when `disconnect()` ran while it was read (module-level `disconnects` counter per `slug:env`, since the outcome is shared); popup connect listeners only accept messages whose `event.source` is their own popup. Apps read `state`/`getState()`, `getServerState()` (constant `INITIAL_ODIN_STATE`, the SSR snapshot), `subscribe()`, `user`; `restoreSession()` is deprecated and synchronous as in 1.6.0 (stored session's user, or `state.user` once ready; never applies redirect results). The returned promises (connect → `ConnectedUser`, actions → `true`) exist only for 1.6.0 popup code; redirect-mode promises never settle.
- [src/services/state.ts](src/services/state.ts) — `StateStore` + pure `reduce()`: the one path every result takes (popup messages, redirect results applied by `ready()`, the stored session). Each change is a new frozen `OdinState` snapshot (`getState()` is stable between changes, for `useSyncExternalStore`). Also the public `OdinState` / `OdinRequestState` / `OdinRequestInput` / `OdinAction` types. A new request replaces `state.request`; a settle for an older request id is ignored entirely (neither `request` nor `user` changes). A listener unsubscribed during a dispatch is not called.
- [src/services/connected-user.ts](src/services/connected-user.ts) — `ConnectedUser`, returned after auth. Thin facade: binds `principal` then delegates every method to `OdinApiClient` (reads) or `OdinCanisterClient` (actions). New user-scoped action ⇒ add here AND on the underlying client.
- [src/api/api.ts](src/api/api.ts) — `OdinApi` (public, read-only, no key; every failure throws `OdinApiError`; `communities` typed as the read-only `OdinCommunitiesReader`) and `OdinApiClient extends OdinApi` (behind `odinConnect.api`: adds the user's `apiKey`, uploads, community mutations, `verifyConnect`, `checkConnectSession`, `onUnauthorized`). In 2.x `OdinApiClient` reads still throw the raw axios error (`_normalizeReadErrors = false`); `apiKey`, `onUnauthorized`, `verifyConnect`, `checkConnectSession`, `BASE_URL`, `ENV` are `@deprecated` for apps (internal use is fine) and leave the public type in 3.0. `toApiError` ([src/api/api-error.ts](src/api/api-error.ts)) turns axios failures into `OdinApiError` (`name`, API `message`, `status`, `cause`) and passes other `Error`s through.
- [src/api/communities.ts](src/api/communities.ts) — `OdinCommunitiesClient`, adapter for odin-api's Communities module, mounted at `api.communities`. Reads (`getCommunities`/`getCommunity`/`getMembers`/`getRecommendedTokens`) send the API key as a Bearer header only when set (caller-relative fields like `membership`/`chat_access` appear then); mutations (`join`/`leave`/`addMember`/`updateMemberRole`/`kickMember`/`addRecommendedToken`/`removeRecommendedToken`) require it. Re-casts `stats.volume_*`/`fees_*`, chat thresholds and `comment_ban.id` to `bigint`. Only sends defined query/body keys (the API rejects unknown ones with 400). Not covered: enable/update community (multipart), banner delete, community chat (`/comments`). Types in [src/core/models/community.ts](src/core/models/community.ts).
- [src/services/canister.ts](src/services/canister.ts) — `OdinCanisterClient`, all blockchain mutations (buy/sell/transfer/swap/liquidity/icrcApprove/createToken). Every action funnels through private `baseAction()`: records the request (with its user-facing `input`) in the store, opens a popup to an `authorize/*` path (or redirects) and settles on a matching `postMessage` from its own popup (`event.source`): the action's success message → `success`, `"rejected"` → `rejected` (Odin's `detail.reason` code, if any, becomes `error`; see `readRejectReason`), else `failed`; a popup closed without an answer → `rejected` / `popup_closed` (`watchPopupClosed` polls `closed`, then waits `POPUP_CLOSED_GRACE_MS` (1.5 s) so an answer posted just before the close still wins; stops on answer, settle, supersede or disconnect, also during the grace period; `connect()` uses it too). Paths, success messages and failure texts live in the `ACTIONS` table. New trading action = an `ACTIONS` entry, an `OdinRequestInput` entry, a `baseAction` wrapper.
- [src/services/redirect.ts](src/services/redirect.ts) — `RedirectClient`, redirect-mode plumbing shared by `connect()` and every action. Sends `return_url` as `origin + pathname` only (the Odin page rejects any query, fragment or other origin; there is no app registry), keeps the full page URL (`returnHref`), the request `input`/`returnState` and the one-time nonce in `sessionStorage` (bigint-safe), and on consume strips `#odin_connect` and restores the original query via `history.replaceState`.
- [src/services/window.ts](src/services/window.ts) — `WindowClient`, wraps `window.open` for popups.
- [src/services/in-app-browser.ts](src/services/in-app-browser.ts) — `isInAppBrowser()`, wallet in-app browser detection that picks redirect mode under `"auto"`.
- [src/services/sdk-version.ts](src/services/sdk-version.ts) — `SDK_VERSION` (package.json version, injected by tsup/vitest `define` as `__ODIN_CONNECT_VERSION__`), sent as `sdk_v` on every authorize URL. Odin may answer with `sdk_outdated: { latest, min_supported? }` on a popup message or redirect result; `warnIfSdkOutdated` validates it and `console.warn`s once per page (once more if a later notice adds `min_supported`). A hint only: it never changes how a result is handled. Below Odin's minimum, Odin itself refuses with the reject reason `sdk_unsupported` (an `OdinRejectReason`). End-to-end coverage in `sdk-version-flow.test.ts`.
- [src/core/http.ts](src/core/http.ts) — `HttpClient`, axios wrapper.
- [src/services/storage.ts](src/services/storage.ts) — `SessionStorage`, localStorage-backed session under key `odin_connect:${slug}:${env}:session`. All accesses try/catch (SSR / privacy mode safe).
- [src/services/session-key.ts](src/services/session-key.ts) — the connect session key. Opt-in (`sessionKey: "p256"`; default `"ed25519"` so 1.6.0 `restoreSession()` keeps a synchronous identity): a non-extractable ECDSA P-256 key generated ahead by `Connect` (so `connect()` stays synchronous for the popup), its `CryptoKeyPair` in IndexedDB (`odin_connect` / `session_keys`, keyed `slug:env:id`); stored sessions and pending redirects hold only `idb:<id>`. Falls back to extractable Ed25519 (JSON ref) without the opt-in, on `legacy`, without WebCrypto/IndexedDB, or before the key is ready. Restoring a P-256 session is async (`ready()`); `restoreSession()` before that has no identity. Keys are deleted with their session (`SessionStorage.onSessionKeyRemoved`) and swept when unreferenced and older than `SESSION_KEY_SWEEP_AGE_MS` (24 h, so another tab's slow redirect keeps its key). A popup connect writes its key before saving the session (a failed write keeps the session in memory only); a redirect connect writes it before navigating and only navigates if the request is still current. Tests use `fake-indexeddb` (jsdom has no IndexedDB, so other tests run the Ed25519 path).
- [src/core/models/](src/core/models/) — pure type definitions. [src/core/utils/](src/core/utils/) — `convertToOdinAmount`, token-field validators (`token-validators.ts`), delegation validity check (`session.ts`, the only `core/` file that imports `@dfinity`).

### Cross-cutting conventions

- **BigInt everywhere for token amounts.** API responses parsed with `@apimatic/json-bigint` (`bigIntTransformer` in http.ts) so large numbers survive. `getUserTokens`/`getUserLiquidity` re-cast `balance` to `BigInt`. Canister action params take `bigint` and `.toString()` them into URL params. Keep amounts `bigint` through the whole path.
- **Results go through the store, not return values.** Anything new that produces a result must dispatch to `StateStore` (both popup and redirect paths) and keep secrets (session key, JWT) out of `state.request` and the pending `input`. Returned promises are marked handled (`quiet()`) so apps that only subscribe never get unhandled rejections.
- **Popup + postMessage is the auth/action mechanism.** No direct canister calls — the Odin frontend (origin from `ORIGINS`) handles signing in a popup; the SDK only opens the URL and listens for the reply. Always verify `event.origin === this.origin` before trusting a message.
- **Environments** ([src/core/models/environment.ts](src/core/models/environment.ts)): `prod`/`staging`/`dev`/`local`/`legacy`. `Environment` (keyof `ORIGINS`) is the single env type; `BASE_URL_ENV` / `IMAGE_CDN_ENV` / `WS_GATEWAY_ENV` in [src/core/constants.ts](src/core/constants.ts) are `Record<Environment, …>`, so adding an env means one row in each of the four tables (a missing row is a type error). `OdinApiClient` takes the full `Environment` and indexes the tables directly (`staging` → prod API/CDN, `local` → dev API/CDN).
- **Token-creation validators** ([src/core/utils/token-validators.ts](src/core/utils/token-validators.ts), re-exported from `utils/index.ts`): `createTokenValidators` map runs in `createToken`/`uploadImage`; each returns an error string or `undefined`. Add field rules there, not inline. `api/` imports this file directly, not `utils/index.ts`, so `odin-connect/api` doesn't pull in `@dfinity/identity`.

## Conventions for changes

- Branch names and commit messages include the ClickUp task ID (e.g. `docs/86aj57792-...`).
- Release commit format is `chore: release v${version}` (release-it config in package.json).
- `dist/` is gitignored but published to npm (via the `files` field) — rebuild (`npm run build`) when changing the public bundle.

## Migration guide for agents

`MIGRATION-2.0.md` (repo root, shipped in the npm package via `files`) tells
coding agents how to upgrade an app from 1.6.x/1.7.x to 2.0. Keep it in sync
with the readme's "Migrating to 2.0.0" section and the public API whenever
either changes.
