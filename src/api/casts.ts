import { Activity } from "../core/models/activity";
import { Balance } from "../core/models/balance";
import { Token, TokenWithBalance } from "../core/models/token";
import { Transaction } from "../core/models/transactions";
import { bigIntCaster, BigIntFields } from "../core/utils/bigint";

/**
 * Make API rows match their types: every field typed `bigint` is one. A new
 * `bigint` field in a model is a type error here until it is listed.
 */
const TOKEN_FIELDS: BigIntFields<Token> = {
  marketcap: true,
  volume: true,
  sold: true,
  total_supply: true,
  threshold: true,
  swap_volume: true,
  swap_volume_24: true,
  btc_liquidity: true,
  token_liquidity: true,
  liquidity_threshold: true,
  user_lp_tokens: true,
  user_btc_liquidity: true,
  user_token_liquidity: true,
};

export const castToken = bigIntCaster<Token>(TOKEN_FIELDS);

export const castBalance = bigIntCaster<Balance>({
  ...TOKEN_FIELDS,
  balance: true,
});

export const castActivity = bigIntCaster<Activity>({
  amount_token: true,
  amount_btc: true,
});

export const castTransaction = bigIntCaster<Transaction>({ amount: true });

const castOwnBalance = bigIntCaster<TokenWithBalance>({ balance: true });

/** Casts the row's `balance` and its nested `token`. */
export function castTokenWithBalance<T extends TokenWithBalance>(row: T): T {
  const result = castOwnBalance(row);
  return result.token
    ? { ...result, token: castToken(result.token) }
    : result;
}
