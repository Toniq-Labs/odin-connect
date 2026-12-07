import { AxiosError } from "axios";

/**
 * A failed odin-api call. `message` is the API's own message when it sent one
 * (a NestJS validation `string[]` is joined with "; "), otherwise axios' or
 * the caller's fallback; `status` is the HTTP status when a response came
 * back (absent for network errors and timeouts); `cause` is the original
 * error.
 *
 * Check `error.name === "OdinApiError"` rather than `instanceof`, which can
 * fail when an app ends up with two copies of the SDK.
 */
export class OdinApiError extends Error {
  // On the prototype, not an own field, so `stack` (captured in `super()`)
  // already starts with "OdinApiError: ".
  static {
    Object.defineProperty(this.prototype, "name", {
      value: "OdinApiError",
      writable: true,
      configurable: true,
    });
  }
  declare readonly name: "OdinApiError";
  // `declare`: no own `status: undefined` field when there was no response.
  declare readonly status?: number;

  constructor(message: string, options: { status?: number; cause?: unknown } = {}) {
    super(message, { cause: options.cause });
    if (options.status !== undefined) this.status = options.status;
  }
}

/**
 * Normalise a failed odin-api call: an `AxiosError` becomes an
 * `OdinApiError` carrying the API's message and the HTTP status, any other
 * `Error` passes through unchanged (validation errors, "API key is not
 * set"), and anything else becomes `OdinApiError(fallback)`.
 */
export function toApiError(error: unknown, fallback: string): Error {
  if (error instanceof Error && error.name === "AxiosError") {
    const axiosError = error as AxiosError<{ message?: unknown }>;
    const message = axiosError.response?.data?.message;
    // NestJS validation 400s send `message` as a string[].
    const text = Array.isArray(message)
      ? message.filter((m): m is string => typeof m === "string").join("; ")
      : typeof message === "string"
        ? message
        : "";
    return new OdinApiError(text || axiosError.message || fallback, {
      status: axiosError.response?.status,
      cause: error,
    });
  }
  return error instanceof Error
    ? error
    : new OdinApiError(fallback, { cause: error });
}

/**
 * Like `toApiError`, but anything that is not already an `OdinApiError`
 * (a `TypeError` while processing an unexpected response, …) becomes one,
 * keeping its message and the original error as `cause`. For calls that
 * promise to throw only `OdinApiError`.
 */
export function toStrictApiError(error: unknown, fallback: string): OdinApiError {
  const normalized = toApiError(error, fallback);
  return normalized.name === "OdinApiError"
    ? (normalized as OdinApiError)
    : new OdinApiError(normalized.message || fallback, { cause: error });
}
