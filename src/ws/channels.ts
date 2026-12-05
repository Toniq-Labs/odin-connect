import { OdinWsError } from "./errors";

/**
 * odin-ws channel names, `odin.<id>.<category>` or a fixed `odin.all.*`
 * name. They are agreed between odin-api, odin-ws and odin.fun, so build them
 * here and nowhere else: a rename then changes only this file.
 */

const TENANT = "odin";

type PerId<C extends string> = `${typeof TENANT}.${string}.${C}`;

export type OdinTokenTradesChannel = PerId<"token-trades">;
export type OdinTokenUpdatesChannel = PerId<"token-updates">;
export type OdinTokenCommentsChannel = PerId<"token-comments">;
export type OdinUserTradesChannel = PerId<"user-trades">;
export type OdinUserBalancesChannel = PerId<"user-balances">;
export type OdinAllTokensChannel = "odin.all.token";
export type OdinAllTradesChannel = "odin.all.trade";
export type OdinBtcPriceChannel = "odin.btc.price";

/** Any odin-ws channel name. */
export type OdinChannel = string;

function perId<C extends string>(id: string, category: C): PerId<C> {
  if (typeof id !== "string" || id === "" || id.includes(".")) {
    throw new OdinWsError(
      "invalid_channel",
      `Invalid id for a ${category} channel: ${JSON.stringify(id)}`
    );
  }
  return `${TENANT}.${id}.${category}`;
}

/**
 * Builders for every channel family `POST /ws/token` grants. Public channels
 * work without login; the `user*` owner channels (`userBalances`,
 * `userNotifications`) and private chats need `OdinWs.setUser`.
 */
export const odinChannels = Object.freeze({
  /** Confirmed trades of one token. Public. */
  tokenTrades: (tokenId: string) => perId(tokenId, "token-trades"),
  /** Row changes of one token (price, market cap, holders…). Public. */
  tokenUpdates: (tokenId: string) => perId(tokenId, "token-updates"),
  /** A token's public comments, and comment bans. Public. */
  tokenComments: (tokenId: string) => perId(tokenId, "token-comments"),
  /** A token's holder-only community thread. Needs a holder. */
  tokenCommentsPrivate: (tokenId: string) =>
    perId(tokenId, "token-comments-private"),
  /** Confirmed trades of one user. Public. */
  userTrades: (principal: string) => perId(principal, "user-trades"),
  /** One user's token posts. Public. */
  userTokenPosts: (principal: string) => perId(principal, "user-token-posts"),
  /** The logged-in user's inbox. Owner only. */
  userNotifications: (principal: string) =>
    perId(principal, "user-notifications"),
  /** The logged-in user's balance changes. Owner only. */
  userBalances: (principal: string) => perId(principal, "user-balances"),
  /** A community's public chat. Public for public communities. */
  communityComments: (communityPrincipal: string) =>
    perId(communityPrincipal, "community-comments"),
  /** A community's members-only chat. */
  communityCommentsPrivate: (communityPrincipal: string) =>
    perId(communityPrincipal, "community-comments-private"),
  /** A community's announcements. Members only for a private community. */
  communityAnnouncements: (communityPrincipal: string) =>
    perId(communityPrincipal, "community-announcements"),
  /** Row changes of every listed token. Public. */
  allTokens: (): OdinAllTokensChannel => "odin.all.token",
  /** Every confirmed trade, with a summary of the traded token. Public. */
  allTrades: (): OdinAllTradesChannel => "odin.all.trade",
  /** Every user's token posts. Public. */
  allTokenPosts: () => "odin.all.token-post" as const,
  /** Community changes. Public. */
  allCommunities: () => "odin.all.community" as const,
  /** Odin-wide announcements. Public. */
  allAnnouncements: () => "odin.all.announcement" as const,
  /** Token milestones (created, bonded). Public. */
  allTokenEvents: () => "odin.all.token-event" as const,
  /** The BTC/USD price. Public. */
  btcPrice: (): OdinBtcPriceChannel => "odin.btc.price",
});
