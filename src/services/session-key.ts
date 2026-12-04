/**
 * The connect session key: the key Odin delegates to (`requires_delegation`)
 * and that signs `client_signature` for odin-api.
 *
 * Where the browser allows it, it is a non-extractable ECDSA P-256 key
 * (WebCrypto, `extractable: false`). Its `CryptoKeyPair` handle is kept in
 * IndexedDB, never serialized, so a script on the page can use the key while
 * the page is open but cannot copy it. Stored sessions and pending redirects
 * only hold a reference to it (`idb:<id>`).
 *
 * It is opt-in (`sessionKey: "p256"`); by default, and in these cases even
 * with it, new connects use the extractable Ed25519 key of 2.0/2.1, stored as
 * JSON:
 * - `env: "legacy"`: legacy.odin.fun and odin-api `/v1` accept no P-256 key yet;
 * - no WebCrypto or no working IndexedDB (some wallet in-app browsers);
 * - a connect started before the P-256 key was ready (it is generated in the
 *   background when `OdinConnect` is created, so this is only a connect in
 *   the first milliseconds after page load).
 */
import { ECDSAKeyIdentity, Ed25519KeyIdentity } from "@dfinity/identity";

export type SessionKey = Ed25519KeyIdentity | ECDSAKeyIdentity;

/**
 * Which key new connects use (`sessionKey` option). `"ed25519"` (default):
 * the extractable key of 2.0/2.1, so the deprecated `restoreSession()` has the
 * delegation identity synchronously after a reload. `"p256"`: the
 * non-extractable P-256 key; the identity after a reload only arrives with
 * `ready()`. Stored sessions restore with either setting.
 */
export type SessionKeyType = "ed25519" | "p256";

/** A session key and how to find it again (`SessionData.sessionKey`). */
export interface HeldSessionKey {
  identity: SessionKey;
  /** `idb:<id>` for a P-256 key, the key's JSON for Ed25519. */
  ref: string;
}

const IDB_PREFIX = "idb:";
const DB_NAME = "odin_connect";
const DB_VERSION = 1;
const STORE = "session_keys";

/**
 * How old an unreferenced key must be before `sweep()` deletes it. Far longer
 * than any redirect: another tab's pending redirect (its ref is only in that
 * tab's sessionStorage, invisible here) must still find its key when the user
 * comes back from a slow sign-up.
 */
export const SESSION_KEY_SWEEP_AGE_MS = 24 * 60 * 60 * 1000;

interface KeyRecord {
  keyPair: CryptoKeyPair;
  /** `Date.now()` when stored; old unreferenced records are swept. */
  createdAt: number;
}

/** The IndexedDB id of a P-256 key ref, or null for an Ed25519 ref. */
export function idbKeyId(ref: string): string | null {
  return ref.startsWith(IDB_PREFIX) ? ref.slice(IDB_PREFIX.length) : null;
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB aborted"));
  });
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    const opening: Promise<IDBDatabase> = new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE)) {
          request.result.createObjectStore(STORE);
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        // closed by the browser (site data cleared) or asked to close by a
        // newer SDK version in another tab: let it go and reopen next time
        const release = () => {
          db.close();
          if (dbPromise === opening) dbPromise = null;
        };
        db.onclose = release;
        db.onversionchange = release;
        resolve(db);
      };
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error("IndexedDB is blocked"));
    });
    dbPromise = opening;
    // a failed open is retried next time (e.g. a transient error)
    opening.catch(() => {
      if (dbPromise === opening) dbPromise = null;
    });
  }
  return dbPromise;
}

/** Test helper: forget the open database. Not exported publicly. */
export function resetSessionKeyDb(): void {
  dbPromise?.then((db) => db.close(), () => {});
  dbPromise = null;
}

/** Whether WebCrypto and IndexedDB exist at all (not whether they work). */
function hasSecureStorage(): boolean {
  return (
    typeof indexedDB !== "undefined" &&
    typeof crypto !== "undefined" &&
    typeof crypto.subtle !== "undefined"
  );
}

/**
 * P-256 key handles in IndexedDB, for one `slug:env` (several apps on one
 * origin share the database). Every method rejects when IndexedDB fails.
 */
export class SessionKeyStore {
  private _prefix: string;

  constructor(slug: string, env: string) {
    this._prefix = `${slug}:${env}:`;
  }

  async put(id: string, keyPair: CryptoKeyPair): Promise<void> {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const record: KeyRecord = { keyPair, createdAt: Date.now() };
    tx.objectStore(STORE).put(record, this._prefix + id);
    await transactionDone(tx);
  }

  async get(id: string): Promise<CryptoKeyPair | null> {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const record = (await requestResult(
      tx.objectStore(STORE).get(this._prefix + id)
    )) as KeyRecord | undefined;
    return record?.keyPair ?? null;
  }

  async delete(id: string): Promise<void> {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(this._prefix + id);
    await transactionDone(tx);
  }

  /**
   * Delete this app's records older than `maxAgeMs`, except `keep`: keys of
   * abandoned connects and of sessions that ended in another tab. Use
   * `SESSION_KEY_SWEEP_AGE_MS`, so a pending redirect in another tab is left
   * alone. One cursor walk, deleting in its callbacks: the transaction stays
   * active throughout (no awaits between requests, which older WebKit
   * auto-commits across).
   */
  async sweep(keep: ReadonlySet<string>, maxAgeMs: number): Promise<void> {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const done = transactionDone(tx);
    const cutoff = Date.now() - maxAgeMs;
    const cursorRequest = tx.objectStore(STORE).openCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return;
      const key = cursor.key;
      if (
        typeof key === "string" &&
        key.startsWith(this._prefix) &&
        !keep.has(key.slice(this._prefix.length))
      ) {
        const record = cursor.value as KeyRecord | undefined;
        if (!record || typeof record.createdAt !== "number" || record.createdAt < cutoff) {
          cursor.delete();
        }
      }
      cursor.continue();
    };
    await done;
  }
}

function randomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new extractable Ed25519 key (the fallback), ref = its JSON. */
export function ed25519SessionKey(): HeldSessionKey {
  const identity = Ed25519KeyIdentity.generate();
  return { identity, ref: JSON.stringify(identity.toJSON()) };
}

/**
 * A P-256 key, generated now and not stored yet (`store.put` with its id when
 * a session or redirect needs it), or null when this browser can't keep one:
 * no WebCrypto, or IndexedDB that can't be opened.
 */
export async function generateP256SessionKey(): Promise<
  (HeldSessionKey & { id: string; keyPair: CryptoKeyPair }) | null
> {
  if (!hasSecureStorage()) return null;
  try {
    await openDb();
    const identity = await ECDSAKeyIdentity.generate({ extractable: false });
    const id = randomId();
    return { identity, ref: IDB_PREFIX + id, id, keyPair: identity.getKeyPair() };
  } catch {
    return null;
  }
}

/**
 * The key a ref points to: Ed25519 from its JSON (synchronous), P-256 from
 * IndexedDB. Null when a P-256 key is gone (site data cleared, or the
 * session ended in another tab) or the ref is unreadable.
 */
export async function loadSessionKey(
  ref: string,
  store: SessionKeyStore
): Promise<SessionKey | null> {
  const id = idbKeyId(ref);
  if (id === null) {
    try {
      return Ed25519KeyIdentity.fromJSON(ref);
    } catch {
      return null;
    }
  }
  if (!hasSecureStorage()) return null;
  try {
    const keyPair = await store.get(id);
    return keyPair ? await ECDSAKeyIdentity.fromKeyPair(keyPair) : null;
  } catch {
    return null;
  }
}
