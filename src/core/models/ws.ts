/** Why `POST /ws/token` left a requested channel out of a websocket token. */
export type WsTokenDenialCode = "INVALID_CHANNEL" | "UNAUTHORIZED" | "FORBIDDEN";

export interface WsTokenDenial {
  /** The channel exactly as requested. */
  channel: string;
  code: WsTokenDenialCode;
  /** The API's explanation, the same text the matching REST read would give. */
  message: string;
}

/**
 * A short-lived (about 5 minutes) token for the odin-ws gateway, signed by
 * odin-api for specific channels. It grants nothing else: it is not the
 * user's API key and cannot call odin-api.
 */
export interface WsToken {
  /** The signed token. Never put it in a URL or a log. */
  token: string;
  /** When the gateway stops accepting it. */
  expiresAt: Date;
  /** Channels the token covers. */
  granted: string[];
  /** Channels that were refused, with the reason. */
  denied: WsTokenDenial[];
}
