/** Keys of `T` typed `bigint` (nullable and optional ones included). */
export type BigIntKeys<T> = {
  [K in keyof T]-?: [Extract<T[K], bigint>] extends [never] ? never : K;
}[keyof T];

/** Names every `bigint` key of `T`: a missing or extra key is a type error. */
export type BigIntFields<T> = Record<BigIntKeys<T>, true>;

/** A decimal number, with an optional fraction and exponent (`1.5e+21`). */
const DECIMAL = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d{1,2}))?$/i;

/**
 * An API amount as a `bigint`. Accepts numbers and decimal strings, also in
 * exponent form, without losing digits. Never throws, so one odd field can't
 * fail a whole read: a fraction is dropped (amounts are in the smallest unit),
 * and anything that isn't a number becomes `null`.
 */
export function toBigIntOrNull(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
  }
  const match = typeof value === "string" ? DECIMAL.exec(value) : null;
  if (!match) return null;
  const [, sign, integer, fraction = "", exponent = "0"] = match;
  const length = Math.max(integer.length + Number(exponent), 0);
  const digits = (integer + fraction).slice(0, length).padEnd(length, "0");
  return BigInt(`${sign}${digits || "0"}`);
}

/**
 * A function that returns a copy of an API row with every `bigint` field of
 * `T` really a `bigint`. The JSON parser only makes one when the value is too
 * large for a safe `number`. `null` stays `null`, and a missing field stays
 * missing.
 */
export function bigIntCaster<T extends object>(
  fields: BigIntFields<T>
): <R extends T>(row: R) => R {
  const keys = Object.keys(fields);
  return (row) => {
    // e.g. a body that wasn't JSON
    if (typeof row !== "object" || row === null) return row;
    const result = { ...row } as Record<string, unknown>;
    for (const key of keys) {
      if (result[key] !== undefined) result[key] = toBigIntOrNull(result[key]);
    }
    return result as typeof row;
  };
}
