import { DelegationIdentity } from "@dfinity/identity";
import { OdinApiClient } from "../api/api";
import type { WsToken } from "../core/models/ws";
import {
  AddLiquidityOptions,
  BuyOptions,
  CreateTokenParams,
  IcrcApproveOptions,
  OdinCanisterClient,
  RemoveLiquidityOptions,
  SellOptions,
  SwapOptions,
  TransferOptions,
} from "./canister";

const NO_API_KEY_MESSAGE =
  "The user is connected without an API key: connect with requires_api: true to read their own channels";

export class ConnectedUser {
  private _identity: DelegationIdentity | null;
  private _api: OdinApiClient;
  private _principal: string;
  private _odin: OdinCanisterClient;

  constructor(
    principal: string,
    identity: DelegationIdentity | null,
    api: OdinApiClient,
    odin: OdinCanisterClient
  ) {
    this._principal = principal;
    this._identity = identity;
    this._api = api;
    this._odin = odin;
  }

  get principal(): string {
    return this._principal;
  }

  set principal(principal: string) {
    this._principal = principal;
  }

  getIdentity(): DelegationIdentity | null {
    return this._identity;
  }

  getUser() {
    return this._api.getUser(this.principal);
  }

  /**
   * A websocket token for `channels` that also covers this user's own
   * channels (`user-balances`, `user-notifications`, private community and
   * token chats they can read). Pass the user to `OdinWs.setUser` instead of
   * calling this yourself. A `401` logs the user out like any other call.
   *
   * Needs a connect with `requires_api: true`: without the API key the
   * request goes out anonymously, and the user's own channels come back
   * `UNAUTHORIZED` with a message saying so.
   */
  async getWsToken(channels: readonly string[]): Promise<WsToken> {
    const token = await this._api.getWsToken(channels);
    if (this._api.apiKey) return token;
    return {
      ...token,
      denied: token.denied.map((denial) =>
        denial.code === "UNAUTHORIZED"
          ? { ...denial, message: NO_API_KEY_MESSAGE }
          : denial
      ),
    };
  }

  buildAvatarImageUrl(): string {
    return this._api.getUserAvatarUrl(this.principal);
  }

  getBalances(pagination: { page: number; limit: number }) {
    return this._api.getBalances(this.principal, pagination);
  }

  getBalance(tokenId: string) {
    return this._api.getBalance(this.principal, tokenId);
  }

  getTokens(pagination: { page: number; limit: number }) {
    return this._api.getUserTokens(this.principal, pagination);
  }

  getCreatedTokens(pagination: { page: number; limit: number }) {
    return this._api.getUserCreatedTokens(this.principal, pagination);
  }

  getActivity(pagination: { page: number; limit: number }) {
    return this._api.getUserActivity(this.principal, pagination);
  }

  getLiquidity(pagination: { page: number; limit: number }) {
    return this._api.getUserLiquidity(this.principal, pagination);
  }

  getAchievements(pagination: { page: number; limit: number }) {
    return this._api.getUserAchievements(this.principal, pagination);
  }

  getTransactions(pagination: { page: number; limit: number }) {
    return this._api.getUserTransactions(this.principal, pagination);
  }

  getStats() {
    return this._api.getUserStats(this.principal);
  }

  /// others

  sell(params: Omit<SellOptions, "principal">) {
    return this._odin.sell({
      ...params,
      principal: this.principal,
    });
  }

  buy(params: Omit<BuyOptions, "principal">) {
    return this._odin.buy({
      ...params,
      principal: this.principal,
    });
  }

  addLiquidity(params: Omit<AddLiquidityOptions, "principal">) {
    return this._odin.addLiquidity({
      ...params,
      principal: this.principal,
    });
  }

  removeLiquidity(params: Omit<RemoveLiquidityOptions, "principal">) {
    return this._odin.removeLiquidity({
      ...params,
      principal: this.principal,
    });
  }

  transfer(params: Omit<TransferOptions, "principal">) {
    return this._odin.transfer({
      ...params,
      principal: this.principal,
    });
  }

  createToken(params: Omit<CreateTokenParams, "principal">) {
    return this._odin.createToken({
      ...params,
      principal: this.principal,
    });
  }

  icrcApprove(params: Omit<IcrcApproveOptions, "principal">) {
    return this._odin.icrcApprove({
      ...params,
      principal: this.principal,
    });
  }

  swap(params: Omit<SwapOptions, "principal">) {
    return this._odin.swap({
      ...params,
      principal: this.principal,
    });
  }
}
