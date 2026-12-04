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
import { createTokenValidators } from "../core/utils";
import { AchievementCategory } from "../core/models/achievement";
import { Transaction } from "../core/models/transactions";
import { BASE_URL_ENV, IMAGE_CDN_ENV } from "../core/constants";
import { Environment } from "../core/models/environment";
import { OdinCommunitiesClient } from "./communities";
import { toApiError } from "./api-error";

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

export class OdinApiClient {
  private _apiKey: string | null = null;
  private _httpClient: HttpClient;
  readonly BASE_URL: string;
  readonly ENV: Environment;
  /** Communities API adapter. Shares this client's HTTP client and API key. */
  readonly communities: OdinCommunitiesClient;

  constructor(env: Environment = "prod") {
    this._httpClient = new HttpClient();
    this.BASE_URL = BASE_URL_ENV[env];
    this.ENV = env;
    this.communities = new OdinCommunitiesClient(
      this._httpClient,
      this.BASE_URL,
      () => this._apiKey
    );
  }

  getUser(id: string) {
    return this._httpClient.get<User>(`${this.BASE_URL}/user/${id}`);
  }

  getUserAvatarUrl(principal: string): string {
    return `${IMAGE_CDN_ENV[this.ENV]}/user/${principal}`;
  }

  async getBalances(principal: string, pagination: Pagination) {
    const response = await this._httpClient.get<{
      data: ReadonlyArray<Balance>;
    }>(`${this.BASE_URL}/user/${principal}/balances`, {
      params: {
        ...pagination,
      },
    });
    return response.data;
  }

  async getBalance(principal: string, tokenId: string) {
    const response = await this._httpClient.get<{
      data: ReadonlyArray<Balance>;
    }>(`${this.BASE_URL}/user/${principal}/balances`, {
      params: {
        token_in: tokenId,
      },
    });
    return response.data.find((b) => b.id === tokenId) ?? null;
  }

  getTokens(
    pagination: Pagination,
    sort: Sort<TokenSortableFields> = { field: "marketcap", direction: "desc" },
    filters: Partial<TokenFilterFields> = {}
  ) {
    return this._httpClient.get<PaginatedResponse<Token>>(
      `${this.BASE_URL}/tokens`,
      {
        params: {
          ...pagination,
          sort: `${sort.field}:${sort.direction}`,
          ...filters,
        },
      }
    );
  }

  getToken(id: string) {
    return this._httpClient.get<Token>(`${this.BASE_URL}/token/${id}`);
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
      >(`${this.BASE_URL}/upload`, formData, {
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
        `${this.BASE_URL}/token/${tokenId}/image`,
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

  getUserActivity(principal: string, pagination: Pagination) {
    return this._httpClient.get<PaginatedResponse<Activity>>(
      `${this.BASE_URL}/user/${principal}/activity`,
      {
        params: {
          ...pagination,
        },
      }
    );
  }

  async getUserTokens(principal: string, pagination: Pagination) {
    const response = await this._httpClient.get<
      PaginatedResponse<{
        balance: bigint;
        token: Token;
        unrealized_pnl?: number;
        unrealized_pnl_percent?: number;
      }>
    >(`${this.BASE_URL}/user/${principal}/tokens`, {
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
  }

  async getUserLiquidity(principal: string, pagination: Pagination) {
    const response = await this._httpClient.get<
      PaginatedResponse<TokenWithBalance>
    >(`${this.BASE_URL}/user/${principal}/liquidity`, {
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
  }

  async getUserAchievements(principal: string, pagination: Pagination) {
    const response = await this._httpClient.get<
      PaginatedResponse<AchievementCategory>
    >(`${this.BASE_URL}/user/${principal}/achievements`, {
      params: {
        ...pagination,
      },
    });
    return response.data;
  }

  getUserTransactions(principal: string, pagination: Pagination) {
    return this._httpClient.get<PaginatedResponse<Transaction>>(
      `${this.BASE_URL}/user/${principal}/transactions`,
      {
        params: {
          ...pagination,
        },
      }
    );
  }

  getUserCreatedTokens(principal: string, pagination: Pagination) {
    return this._httpClient.get<PaginatedResponse<Token>>(
      `${this.BASE_URL}/user/${principal}/created`,
      {
        params: {
          ...pagination,
        },
      }
    );
  }

  getUserStats(principal: string) {
    return this._httpClient.get<{ followers: number; following: number }>(
      `${this.BASE_URL}/user/${principal}/stats`
    );
  }

  /**
   * Verify a connect identity proof with odin-api. Resolves with the verified
   * principal (and a JWT when `issue_jwt`); rejects with the API's message on
   * any non-2xx response.
   */
  async verifyConnect(
    body: VerifyConnectRequest
  ): Promise<VerifyConnectResponse> {
    try {
      return await this._httpClient.post<
        VerifyConnectResponse,
        VerifyConnectRequest
      >(`${this.BASE_URL}/connect/verify`, body);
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
   */
  async checkConnectSession(audience: string): Promise<boolean | null> {
    const key = this._apiKey;
    if (!key) {
      throw new Error("API key is not set");
    }
    try {
      await this._httpClient.get<unknown>(`${this.BASE_URL}/connect/session`, {
        params: { audience },
        headers: { Authorization: `Bearer ${key}` },
      });
      return true;
    } catch (error) {
      const status = httpStatus(error);
      if (status === 401) return false;
      if (status === 404 && this.ENV === "legacy") return null;
      throw toApiError(error, "Session check failed");
    }
  }

  /** Called when a request sent with the API key gets a `401` (see HttpClient). */
  set onUnauthorized(handler: ((token: string) => void) | null) {
    this._httpClient.onUnauthorized = handler;
  }

  set apiKey(key: string | null) {
    this._apiKey = key;
  }

  get apiKey(): string | null {
    return this._apiKey;
  }
}
