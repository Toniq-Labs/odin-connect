/** Stable reasons an `OdinWsError` is thrown. */
export type OdinWsErrorCode =
  /** The env has no gateway the SDK supports (`legacy`). */
  | "unsupported_env"
  /** No `WebSocket` implementation: pass one in the `WebSocket` option. */
  | "no_websocket"
  /** A channel id was empty or contained a `.`. */
  | "invalid_channel"
  /** The client was closed with `close()`. */
  | "closed";

/** Thrown by `odin-connect/ws` for misuse; connection problems never throw. */
export class OdinWsError extends Error {
  override readonly name = "OdinWsError";
  readonly code: OdinWsErrorCode;

  constructor(code: OdinWsErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}
