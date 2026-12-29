import { BaseToken } from "../models/token";
import { IMAGE_CDN_ENV, OdinEnv } from "../constants";

export { isDelegationValid } from "./session";
export { DEFAULT_LANG, normalizeOdinLang } from "./lang";
export { createTokenValidators } from "./token-validators";

/**
 * Build a token's image URL from its id using the env-aware image CDN.
 * @param tokenId Token id (e.g. `Token.id`).
 * @param env Target environment; defaults to `"prod"`.
 */
export function buildTokenImageUrl(
  tokenId: string,
  env: OdinEnv = "prod"
): string {
  return `${IMAGE_CDN_ENV[env]}/token/${tokenId}`;
}

/** Plain decimal text, optionally with an exponent: `1.5`, `.5`, `-2`, `5e-7`. */
const DECIMAL_TEXT = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/**
 * Longest result, in digits, `convertToOdinAmount` builds. Far above any real
 * amount (`Number.MAX_VALUE` has 309 integer digits); it stops text such as
 * `"1e999999999"` from allocating a huge string.
 */
const MAX_AMOUNT_DIGITS = 1000;

/**
 * Convert a decimal amount to its on-chain bigint representation. Decimal
 * places the token doesn't have are cut off, not rounded.
 *
 * Never throws: anything that isn't plain decimal text
 * (`"abc"`, `"0x10"`, `Infinity`) or is absurdly large returns `0n`.
 * @param numberStr Amount as a number or decimal text; exponent form (`5e-7`) works too.
 * @param token Token the amount is in; defaults to 3 decimals and divisibility 8 (BTC, ODIN tokens).
 */
export function convertToOdinAmount(
  numberStr: string | number,
  token: Pick<BaseToken, "decimals" | "divisibility"> = {
    decimals: 3,
    divisibility: 8,
  }
): bigint {
  let text: string;
  let places: number;
  try {
    text = String(numberStr).trim();
    // A missing or negative number of places counts as none
    places = Math.max(0, token.decimals + token.divisibility || 0);
  } catch {
    return 0n; // untyped callers: a null token, an object without a text form
  }

  const match = DECIMAL_TEXT.exec(text);
  if (!match) return 0n;

  const [, sign, integerText, decimalPart = "", exponent = "0"] = match;
  const integerPart = integerText.replace(/^0+/, "");
  const digits = integerPart + decimalPart;

  // Moving the decimal point right by the exponent and the token's places
  // leaves this many digits in front of it; the rest is cut off.
  const length = integerPart.length + Number(exponent) + places;
  if (length <= 0 || length > MAX_AMOUNT_DIGITS) return 0n;

  const amount = BigInt(digits.slice(0, length).padEnd(length, "0"));

  return sign === "-" ? -amount : amount;
}
