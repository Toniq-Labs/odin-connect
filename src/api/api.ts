import { Activity } from "../core/models/activity";
import { Balance } from "../core/models/balance";
import {
  Token,
  TokenFilterFields,
  TokenSortableFields,
  TokenWithBalance,
} from "../core/models/token";
import { User } from "../core/models/user";
import { HttpClient, httpStatus } from "../core/http";
import { createTokenValidators } from "../core/utils/token-validators";
import { AchievementCategory } from "../core/models/achievement";
import { Transaction } from "../core/models/transactions";
import { BASE_URL_ENV, IMAGE_CDN_ENV } from "../core/constants";
import { Environment } from "../core/models/environment";
import { WsToken, WsTokenDenial } from "../core/models/ws";
import { OdinCommunitiesClient, OdinCommunitiesReader } from "./communities";
import { OdinApiError, toApiError, toStrictApiError } from "./api-error";

export type Pagination = {
  page: number;
  limit: number;
};

export type Sort<T = string> = {
  field: T;
  direction: "asc" | "desc";
};

export type PaginatedResponse<T> = {
  data: ReadonlyArray<T>;
  count: number;
  page: number;
  limit: number;
};

/** Identity proof signed by the Odin authorize page (see `/connect/verify`). */
export type ConnectProof = {
  payload: string;
  signature: string;
  delegation: string | null;
  publicKey: string | null;
};

export type VerifyConnectRequest = ConnectProof & {
  audience: string;
  nonce: string;
  issue_jwt: boolean;
  /**
   * base64 of the session key's signature over
   * UTF-8("odin-connect-verify:v1\n" + payload): proves the caller holds the
   * key the proof is bound to (`sk`).
   */
  client_signature: string;
};

export type VerifyConnectResponse = {
  principal: string;
  username: string | null;
  jwt: string | null;
};

export type OdinApiOptions = {
  /** Which odin-api to read from. Defaults to `"prod"`. */
  env?: Environment;
};

/**
 * Read-only client for odin-api's public data (tokens, users, balances,
 * activity, communities). Needs no login and no browser: use it on a server,
 * in SSR, in scripts and bots, or in a page that only shows data.
 *
 * Every failed call throws an `OdinApiError` (`name`, `message`, `status`).
 * Logged-in calls go through `ConnectedUser` instead; this client never holds
 * a user's API key.
 */
export class OdinApi {
  protected readonly _httpClient: HttpClient;
  protected readonly _baseUrl: string;
  protected readonly _env: Environment;
  /**
   * Reads throw `OdinApiError` when true. `OdinApiClient` (behind
   * `odinConnect.api`) turns it off so 2.x apps keep getting the raw axios
   * error from reads; removed in 3.0.
   */
  protected readonly _normalizeReadErrors: boolean = true;

  /** Communities reads. Joining, leaving and member management need a logged-in user. */
  readonly communities: OdinCommunitiesReader;

  constructor(options: OdinApiOptions = {}) {
    this._env = options.env ?? "prod";
    this._httpClient = new HttpClient();
    this._baseUrl = BASE_URL_ENV[this._env];
    this.communities = new OdinCommunitiesClient(
      this._httpClient,
      this._baseUrl,
      () => this.currentApiKey()
    );
  }

  /** The odin-api environment this client reads from. */
  get env(): Environment {
    return this._env;
  }

  /** The key sent with requests that may use one. Never set on `OdinApi`. */
  protected currentApiKey(): string | null {
    return null;
  }

  /** Run a read, normalising its failure to `OdinApiError` unless turned off. */
  protected async read<T>(fn: () => Promise<T>, fallback: string): Promise<T> {
    if (!this._normalizeReadErrors) return fn();
    try {
      return await fn();
    } catch (error) {
      throw toStrictApiError(error, fallback);
    }
  }

  getUser(id: string) {
    return this.read(
      () => this._httpClient.get<User>(`${this._baseUrl}/user/${id}`),
      "Failed to load user"
    );
  }

  getUserAvatarUrl(principal: string): string {
    return `${IMAGE_CDN_ENV[this._env]}/user/${principal}`;
  }

  getBalances(principal: string, pagination: Pagination) {
    return this.read(async () => {
      const response = await this._httpClient.get<{
        data: ReadonlyArray<Balance>;
      }>(`${this._baseUrl}/user/${principal}/balances`, {
        params: {
          ...pagination,
        },
      });
      return response.data;
    }, "Failed to load balances");
  }

  getBalance(principal: string, tokenId: string) {
    return this.read(async () => {
      const response = await this._httpClient.get<{
        data: ReadonlyArray<Balance>;
      }>(`${this._baseUrl}/user/${principal}/balances`, {
        params: {
          token_in: tokenId,
        },
      });
      return response.data.find((b) => b.id === tokenId) ?? null;
    }, "Failed to load balance");
  }

  getTokens(
    pagination: Pagination,
    sort: Sort<TokenSortableFields> = { field: "marketcap", direction: "desc" },
    filters: Partial<TokenFilterFields> = {}
  ) {
    return this.read(
      () =>
        this._httpClient.get<PaginatedResponse<Token>>(
          `${this._baseUrl}/tokens`,
          {
            params: {
              ...pagination,
              sort: `${sort.field}:${sort.direction}`,
              ...filters,
            },
          }
        ),
      "Failed to load tokens"
    );
  }

  getToken(id: string) {
    return this.read(
      () => this._httpClient.get<Token>(`${this._baseUrl}/token/${id}`),
      "Failed to load token"
    );
  }

  getUserActivity(principal: string, pagination: Pagination) {
    return this.read(
      () =>
        this._httpClient.get<PaginatedResponse<Activity>>(
          `${this._baseUrl}/user/${principal}/activity`,
          {
            params: {
              ...pagination,
            },
          }
        ),
      "Failed to load activity"
    );
  }

  getUserTokens(principal: string, pagination: Pagination) {
    return this.read(async () => {
      const response = await this._httpClient.get<
        PaginatedResponse<{
          balance: bigint;
          token: Token;
          unrealized_pnl?: number;
          unrealized_pnl_percent?: number;
        }>
      >(`${this._baseUrl}/user/${principal}/tokens`, {
        params: {
          ...pagination,
        },
      });

      return {
        ...response,
        data: response.data.map((item) => ({
          ...item,
          balance: BigInt(item.balance), // Cast balance to BigInt always
        })),
      };
    }, "Failed to load user tokens");
  }

  getUserLiquidity(principal: string, pagination: Pagination) {
    return this.read(async () => {
      const response = await this._httpClient.get<
        PaginatedResponse<TokenWithBalance>
      >(`${this._baseUrl}/user/${principal}/liquidity`, {
        params: {
          ...pagination,
        },
      });

      return {
        ...response,
        data: response.data.map((item) => ({
          ...item,
          balance: BigInt(item.balance), // Cast balance to BigInt always
        })),
      };
    }, "Failed to load user liquidity");
  }

  getUserAchievements(principal: string, pagination: Pagination) {
    return this.read(async () => {
      const response = await this._httpClient.get<
        PaginatedResponse<AchievementCategory>
      >(`${this._baseUrl}/user/${principal}/achievements`, {
        params: {
          ...pagination,
        },
      });
      return response.data;
    }, "Failed to load achievements");
  }

  getUserTransactions(principal: string, pagination: Pagination) {
    return this.read(
      () =>
        this._httpClient.get<PaginatedResponse<Transaction>>(
          `${this._baseUrl}/user/${principal}/transactions`,
          {
            params: {
              ...pagination,
            },
          }
        ),
      "Failed to load transactions"
    );
  }

  getUserCreatedTokens(principal: string, pagination: Pagination) {
    return this.read(
      () =>
        this._httpClient.get<PaginatedResponse<Token>>(
          `${this._baseUrl}/user/${principal}/created`,
          {
            params: {
              ...pagination,
            },
          }
        ),
      "Failed to load created tokens"
    );
  }

  getUserStats(principal: string) {
    return this.read(
      () =>
        this._httpClient.get<{ followers: number; following: number }>(
          `${this._baseUrl}/user/${principal}/stats`
        ),
      "Failed to load user stats"
    );
  }

  /**
   * A websocket token for `channels` (1 to 32 odin-ws channel names), from
   * `POST /ws/token`. Anonymous here, so only public channels are granted;
   * `ConnectedUser.getWsToken` also grants the user's own channels. Channels
   * the API refuses come back in `denied`, not as an error. `odin-connect/ws`
   * calls this for you.
   *
   * Throws `OdinApiError` on failure (a `429` when asked more than 30 times a
   * minute, a `503` when the env has no websocket signing key).
   */
  async getWsToken(channels: readonly string[]): Promise<WsToken> {
    const key = this.currentApiKey();
    try {
      const response = await this._httpClient.post<
        WsTokenResponse,
        { channels: string[] }
      >(
        `${this._baseUrl}/ws/token`,
        { channels: [...channels] },
        key ? { headers: { Authorization: `Bearer ${key}` } } : undefined
      );
      return toWsToken(response);
    } catch (error) {
      throw toStrictApiError(error, "Failed to get a websocket token");
    }
  }
}

type WsTokenResponse = {
  token: string;
  expires_at: string;
  granted?: string[];
  denied?: WsTokenDenial[];
};

function toWsToken(response: WsTokenResponse): WsToken {
  const expiresAt = new Date(response.expires_at);
  if (typeof response.token !== "string" || Number.isNaN(expiresAt.getTime())) {
    throw new OdinApiError("Malformed websocket token response");
  }
  return {
    token: response.token,
    expiresAt,
    granted: response.granted ?? [],
    denied: response.denied ?? [],
  };
}

/**
 * The full client behind `odinConnect.api`: `OdinApi`'s reads plus the
 * logged-in user's API key, image uploads, community mutations and the
 * connect/session calls `OdinConnect` makes.
 *
 * Reads keep throwing the raw axios error in 2.x (apps may check
 * `err.response.status`); everything else throws `OdinApiError`. From 3.0
 * reads throw `OdinApiError` too, and the members marked `@deprecated` leave
 * the public type.
 */
export class OdinApiClient extends OdinApi {
  protected override readonly _normalizeReadErrors: boolean = false;
  private _apiKey: string | null = null;

  /** Communities, including joining, leaving and member management (needs a logged-in user). */
  declare readonly communities: OdinCommunitiesClient;

  constructor(env: Environment = "prod") {
    super({ env });
  }

  protected override currentApiKey(): string | null {
    return this._apiKey;
  }

  /**
   * @deprecated Internal to `OdinConnect`; use `env` (the option you passed)
   * instead. Removed from the public type in 3.0.
   */
  get BASE_URL(): string {
    return this._baseUrl;
  }

  /**
   * @deprecated Use `env`. Removed from the public type in 3.0.
   */
  get ENV(): Environment {
    return this._env;
  }

  async uploadImage(image: File) {
    if (!this._apiKey) {
      throw new Error("API key is not set");
    }
    try {
      const errors = createTokenValidators.image?.(image);
      if (errors) {
        throw new Error(errors);
      }
      const formData = new FormData();
      formData.append("file", image);
      const result = await this._httpClient.post<
        { data: { upload: string } },
        FormData
      >(`${this._baseUrl}/upload`, formData, {
        headers: {
          "Content-Type": "multipart/form-data",
          Authorization: `Bearer ${this._apiKey}`,
        },
      });
      return result.data.upload;
    } catch (error) {
      throw toApiError(error, "Image upload failed");
    }
  }

  async updateTokenImage(tokenId: string, image: File) {
    if (!this._apiKey) {
      throw new Error("API key is not set");
    }
    try {
      return await this._httpClient.post<{ data: Token }, { image: File }>(
        `${this._baseUrl}/token/${tokenId}/image`,
        { image },
        {
          headers: {
            "Content-Type": "multipart/form-data",
            Authorization: `Bearer ${this._apiKey}`,
          },
        }
      );
    } catch (error) {
      throw toApiError(error, "Image update failed");
    }
  }

  /**
   * Verify a connect identity proof with odin-api. Resolves with the verified
   * principal (and a JWT when `issue_jwt`); rejects with the API's message on
   * any non-2xx response.
   *
   * @deprecated Internal to `OdinConnect`'s connect flow; call `connect()`.
   * Removed from the public type in 3.0.
   */
  async verifyConnect(
    body: VerifyConnectRequest
  ): Promise<VerifyConnectResponse> {
    try {
      return await this._httpClient.post<
        VerifyConnectResponse,
        VerifyConnectRequest
      >(`${this._baseUrl}/connect/verify`, body);
    } catch (error) {
      throw toApiError(error, "Connect verification failed");
    }
  }

  /**
   * Ask odin-api whether the API key is still a live session for `audience`
   * (`GET /connect/session`). Resolves `true` when it is and `false` on a
   * `401` (expired, wrong audience, or its odin.fun session logged out).
   * Resolves `null` on a `404` from the `legacy` env: odin-api `/v1` has no
   * session check yet. Rejects on anything else (offline, `5xx`, a `404`
   * from any other env): that is not a logout.
   *
   * @deprecated Internal to `OdinConnect`, which checks the session on its
   * own. Removed from the public type in 3.0.
   */
  async checkConnectSession(audience: string): Promise<boolean | null> {
    const key = this._apiKey;
    if (!key) {
      throw new Error("API key is not set");
    }
    try {
      await this._httpClient.get<unknown>(`${this._baseUrl}/connect/session`, {
        params: { audience },
        headers: { Authorization: `Bearer ${key}` },
      });
      return true;
    } catch (error) {
      const status = httpStatus(error);
      if (status === 401) return false;
      if (status === 404 && this._env === "legacy") return null;
      throw toApiError(error, "Session check failed");
    }
  }

  /**
   * Called when a request sent with the API key gets a `401` (see HttpClient).
   *
   * @deprecated Internal to `OdinConnect`'s logout handling; read
   * `state.logoutReason` instead. Removed from the public type in 3.0.
   */
  set onUnauthorized(handler: ((token: string) => void) | null) {
    this._httpClient.onUnauthorized = handler;
  }

  /**
   * The logged-in user's API key (a JWT).
   *
   * @deprecated Internal to `OdinConnect`. Don't read, copy or set it: render
   * from `state.user` and make user-scoped calls through `ConnectedUser`.
   * Removed from the public type in 3.0.
   */
  set apiKey(key: string | null) {
    this._apiKey = key;
  }

  /**
   * @deprecated See the setter. Removed from the public type in 3.0.
   */
  get apiKey(): string | null {
    return this._apiKey;
  }
}
