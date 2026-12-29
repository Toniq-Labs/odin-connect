import JSONBigInt from "@apimatic/json-bigint";

/** Frames the client sends to odin-ws. */
export type ClientFrame =
  | { type: "auth"; data: { token: string } }
  | { type: "subscribe"; data: { channels: string[] } }
  | { type: "unsubscribe"; data: { channels: string[] } }
  | { type: "heartbeat" };

/** The `data` of a `message` frame: a `kind` plus the family's payload key. */
export type RawMessageData = { kind: string } & Record<string, unknown>;

/** Frames odin-ws sends, after `parseFrame` checked their shape. */
export type ServerFrame =
  | { type: "subscription_ack"; subscribed: string[] }
  | { type: "unsubscription_ack" }
  | {
      type: "message";
      channel: string;
      seq: number;
      ts: number | null;
      data: RawMessageData;
    }
  | { type: "pong" }
  | { type: "auth_ack" }
  | { type: "auth_error"; code: string; message?: string }
  | { type: "error"; code: string; message?: string };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

/** `seq`/`ts` may arrive as a bigint from the lossless parser. */
function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return null;
}

/** `code`/`message` sit at the top level or under `data`, depending on the frame. */
function codeAndMessage(frame: Record<string, unknown>) {
  const data = isObject(frame.data) ? frame.data : {};
  const code = frame.code ?? data.code;
  const message = frame.message ?? data.message;
  return {
    code: typeof code === "string" ? code : "unknown",
    message: typeof message === "string" ? message : undefined,
  };
}

/**
 * Parse one frame from the gateway. Lossless for large integers (amounts
 * past 2^53 survive). Returns `null` for malformed frames and frame types
 * this client doesn't know (the protocol may add some), which are dropped.
 */
export function parseFrame(raw: unknown): ServerFrame | null {
  let frame: unknown;
  try {
    frame = typeof raw === "string" ? JSONBigInt.parse(raw) : null;
  } catch {
    return null;
  }
  if (!isObject(frame)) return null;
  const data = isObject(frame.data) ? frame.data : undefined;

  switch (frame.type) {
    case "subscription_ack": {
      const subscribed = frame.subscribed ?? data?.subscribed ?? [];
      return isStringArray(subscribed)
        ? { type: "subscription_ack", subscribed }
        : null;
    }
    case "unsubscription_ack":
      return { type: "unsubscription_ack" };
    case "message": {
      const seq = toNumber(frame.seq);
      if (
        typeof frame.channel !== "string" ||
        seq === null ||
        !data ||
        typeof data.kind !== "string"
      ) {
        return null;
      }
      return {
        type: "message",
        channel: frame.channel,
        seq,
        ts: toNumber(frame.ts),
        data: data as RawMessageData,
      };
    }
    case "pong":
      return { type: "pong" };
    case "auth_ack":
      return { type: "auth_ack" };
    case "auth_error":
      return { type: "auth_error", ...codeAndMessage(frame) };
    case "error":
      return { type: "error", ...codeAndMessage(frame) };
    default:
      return null;
  }
}
