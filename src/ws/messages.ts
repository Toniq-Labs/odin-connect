import type { RawMessageData, ServerFrame } from "./frames";

/**
 * Message payloads, as odin-api publishes them (read from odin-api `dev`,
 * 2026-12-03). Amounts are re-cast to `bigint`, as in the REST types; note
 * odin-api serialises most of them as JSON numbers, so a value past 2^53 is
 * already rounded when it arrives. Dates are ISO strings.
 */

/** A confirmed trade: the same item as `GET /token/:id/trades`. */
export interface OdinWsTrade {
  id: string;
  user: string;
  token: string;
  /** ISO date-time. */
  time: string;
  buy: boolean;
  amount_btc: bigint;
  amount_token: bigint;
  price: bigint;
  bonded: boolean;
  /** `""` when the user is unknown. */
  user_username: string;
  user_image: string | null;
  decimals: number;
  divisibility: number;
}

/** The traded token, sent beside each trade. */
export interface OdinWsTradeToken {
  id: string;
  name: string;
  ticker: string;
  vanity_ticker: string;
  image: string | null;
}

export interface OdinWsTradeData {
  trade: OdinWsTrade;
  /** `null` when the token is hidden or unknown. */
  token: OdinWsTradeToken | null;
}

/** A token row: the same body as `GET /token/:id`. */
export interface OdinWsTokenRow {
  id: string;
  name: string;
  ticker: string;
  vanity_ticker: string;
  description: string | null;
  image: string | null;
  creator: string | null;
  /** ISO date-time. */
  created_time: string;
  bonded: boolean;
  bonded_time: string | null;
  icrc_ledger: string | null;
  price: bigint;
  marketcap: bigint;
  volume: bigint;
  volume_24: number;
  sold: bigint;
  total_supply: bigint;
  threshold: bigint;
  liquidity_threshold: bigint;
  btc_liquidity: bigint | null;
  token_liquidity: bigint | null;
  user_btc_liquidity: bigint | null;
  user_token_liquidity: bigint | null;
  user_lp_tokens: bigint | null;
  swap_fees: number;
  swap_fees_24: number;
  swap_volume: number;
  swap_volume_24: number;
  holder_count: number;
  /** Sum of all holders' balances, in token units (despite the name). */
  holder_top: bigint;
  /** The creator's balance, in token units. */
  holder_dev: bigint;
  power_holder_count: number;
  comment_count: number;
  last_comment_time: string | null;
  last_action_time: string | null;
  sell_count: number;
  buy_count: number;
  txn_count: number;
  divisibility: number;
  decimals: number;
  withdrawals: boolean;
  deposits: boolean;
  trading: boolean;
  external: boolean;
  featured: boolean;
  verified: boolean;
  twitter: string;
  twitter_verified: boolean;
  website: string;
  telegram: string;
  rune: string;
  rune_id: string;
  price_5m: number;
  price_1h: number;
  price_6h: number;
  price_1d: number;
  /** Bonding progress, 0 to 1. */
  progress: number;
}

/** A comment: the same item as `GET /comments`, without the viewer's own vote. */
export interface OdinWsComment {
  id: number;
  user: string;
  context_type: "token" | "community";
  context_id: string;
  /** ISO date-time. */
  time: string;
  message: string;
  image: string | null;
  reported: boolean;
  pinned: boolean;
  pinned_time: string | null;
  /** 1 for a holder-only / members-only comment. */
  community: number;
  reply_to: number | null;
  reposts: number;
  is_deleted: boolean;
  user_username: string;
  user_image: string | null;
  vote: { upvotes: number; downvotes: number; total: number };
  /** Set when the comment is a token post. */
  post: OdinWsCommentPost | null;
}

export interface OdinWsCommentPost {
  comment_id: string;
  posted_at: string;
  balance: bigint;
  lp_balance: bigint;
  /** Decimal strings, as the API sends them. */
  avg_buy_price: string;
  price_at_post: string;
  mcap_at_post: string;
}

/** What a `deleted` comment message carries (no message or image). */
export interface OdinWsDeletedComment {
  id: number;
  context_type: "token" | "community";
  context_id: string;
  community: number;
  is_deleted: true;
}

export interface OdinWsCommentBan {
  id: bigint;
  context_type: "token" | "community";
  context_id: string;
  /** Principal of the banned user. */
  user: string;
  /** ISO date-time; `null` for a permanent ban. A ban that expires sends no message. */
  expires_at: string | null;
  /** Trust this over `kind`: an `unbanned` right before a `banned` is a re-ban. */
  is_banned: boolean;
}

/** One balance row of the user changed. Not a snapshot; never the BTC balance. */
export interface OdinWsBalance {
  /** The ledger token: `"X"`, or `"lp_X"` for a liquidity position. */
  token: string;
  /** The base token id, `"X"` in both cases. */
  tokenid: string;
  /** The new balance; `0n` after a full sell. */
  balance: bigint;
}

export interface OdinWsBtcPrice {
  symbol: string;
  /** USD. */
  amount: number;
  /** ISO date-time of the quote. */
  datetime: string;
}

type Base<C extends string> = {
  channel: C;
  /** Per connection; restarts after a reconnect. */
  seq: number;
  /** When the gateway sent it, epoch milliseconds. */
  ts: number | null;
};

export type OdinWsTradeMessage<C extends string = string> = Base<C> & {
  kind: "created" | "updated" | "deleted";
  data: OdinWsTradeData;
};

export type OdinWsTokenMessage<C extends string = string> = Base<C> &
  (
    | { kind: "created" | "updated"; data: OdinWsTokenRow }
    /** A token hidden on the backend; `{ id }` alone when the row couldn't be read. */
    | { kind: "deleted"; data: OdinWsTokenRow | { id: string } }
  );

export type OdinWsCommentMessage<C extends string = string> = Base<C> &
  (
    | { kind: "created" | "updated"; data: OdinWsComment }
    | { kind: "deleted"; data: OdinWsDeletedComment }
    | { kind: "banned" | "unbanned"; data: OdinWsCommentBan }
  );

export type OdinWsBalanceMessage<C extends string = string> = Base<C> & {
  kind: "balance";
  data: OdinWsBalance;
};

export type OdinWsBtcPriceMessage<C extends string = string> = Base<C> & {
  kind: "updated";
  data: OdinWsBtcPrice;
};

/** Channels without payload types yet: `data` is the frame's payload as sent. */
export type OdinWsUntypedMessage<C extends string = string> = Base<C> & {
  kind: string;
  data: Record<string, unknown>;
};

/** The message type `subscribe(channel, …)` delivers for a channel name. */
export type OdinWsMessage<C extends string = string> = string extends C
  ? AnyMessage
  : C extends `odin.${string}.token-trades` | `odin.${string}.user-trades` | "odin.all.trade"
    ? OdinWsTradeMessage<C>
    : C extends `odin.${string}.token-updates` | "odin.all.token"
      ? OdinWsTokenMessage<C>
      : C extends `odin.${string}.token-comments`
        ? OdinWsCommentMessage<C>
        : C extends `odin.${string}.user-balances`
          ? OdinWsBalanceMessage<C>
          : C extends "odin.btc.price"
            ? OdinWsBtcPriceMessage<C>
            : OdinWsUntypedMessage<C>;

type AnyMessage =
  | OdinWsTradeMessage
  | OdinWsTokenMessage
  | OdinWsCommentMessage
  | OdinWsBalanceMessage
  | OdinWsBtcPriceMessage
  | OdinWsUntypedMessage;

type Family = "trade" | "token" | "comment" | "balance" | "btc-price" | "other";

/** Which payload family a channel carries. Mirrors the `OdinWsMessage` type. */
export function channelFamily(channel: string): Family {
  if (channel === "odin.all.trade") return "trade";
  if (channel === "odin.all.token") return "token";
  if (channel === "odin.btc.price") return "btc-price";
  const category = channel.split(".")[2];
  switch (category) {
    case "token-trades":
    case "user-trades":
      return "trade";
    case "token-updates":
      return "token";
    case "token-comments":
      return "comment";
    case "user-balances":
      return "balance";
    default:
      return "other";
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A number, numeric string or bigint as a `bigint`; `null` for anything else. */
function toBigInt(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(Math.trunc(value));
  }
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) {
    return BigInt(value.trim());
  }
  return null;
}

/** Re-cast `keys` of `record` to bigint (null when absent or unreadable). */
function castBigInts(
  record: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const out = { ...record };
  for (const key of keys) {
    if (key in out) out[key] = toBigInt(out[key]);
  }
  return out;
}

/** bigint from the lossless parser back to number, for fields typed `number`. */
function castNumbers(
  record: Record<string, unknown>,
  keys: readonly string[]
): Record<string, unknown> {
  const out = { ...record };
  for (const key of keys) {
    if (typeof out[key] === "bigint") out[key] = Number(out[key]);
  }
  return out;
}

const TRADE_BIGINTS = ["amount_btc", "amount_token", "price"] as const;
const TOKEN_BIGINTS = [
  "price",
  "marketcap",
  "volume",
  "sold",
  "total_supply",
  "threshold",
  "liquidity_threshold",
  "btc_liquidity",
  "token_liquidity",
  "user_btc_liquidity",
  "user_token_liquidity",
  "user_lp_tokens",
  "holder_top",
  "holder_dev",
] as const;
const COMMENT_NUMBERS = ["id", "reply_to", "reposts", "community"] as const;

function liftPayload(family: Family, data: RawMessageData): unknown {
  switch (family) {
    case "trade": {
      if (!isObject(data.trade)) return null;
      return {
        trade: castBigInts(data.trade, TRADE_BIGINTS),
        token: isObject(data.token) ? data.token : null,
      };
    }
    case "token":
      return isObject(data.token) ? castBigInts(data.token, TOKEN_BIGINTS) : null;
    case "comment": {
      if (data.kind === "banned" || data.kind === "unbanned") {
        return isObject(data.ban) ? castBigInts(data.ban, ["id"]) : null;
      }
      if (!isObject(data.comment)) return null;
      const comment = castNumbers(data.comment, COMMENT_NUMBERS);
      if (isObject(comment.post)) {
        comment.post = castBigInts(comment.post, ["balance", "lp_balance"]);
      }
      return comment;
    }
    case "balance": {
      if (typeof data.token !== "string" || typeof data.tokenid !== "string") return null;
      const lifted = castBigInts(
        { token: data.token, tokenid: data.tokenid, balance: data.balance },
        ["balance"]
      );
      return typeof lifted.balance === "bigint" ? lifted : null;
    }
    case "btc-price":
      return isObject(data.price) ? castNumbers(data.price, ["amount"]) : null;
    case "other": {
      const { kind: _kind, ...rest } = data;
      return rest;
    }
  }
}

/** The message handed to subscribers, or `null` when the payload is unusable. */
export function toMessage(
  frame: Extract<ServerFrame, { type: "message" }>
): OdinWsMessage | null {
  const data = liftPayload(channelFamily(frame.channel), frame.data);
  if (data === null) return null;
  return {
    channel: frame.channel,
    seq: frame.seq,
    ts: frame.ts,
    kind: frame.data.kind,
    data,
  } as OdinWsMessage;
}
