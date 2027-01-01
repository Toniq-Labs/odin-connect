import { toBigIntOrNull } from "./bigint";

describe("toBigIntOrNull", () => {
  it.each([
    [7n, 7n],
    [0, 0n],
    [-5, -5n],
    [1e21, 10n ** 21n],
    ["0", 0n],
    ["-42", -42n],
    ["99999999999999999999", 99999999999999999999n],
    // Decimal.toString() switches to exponent form at 1e21
    ["1e+21", 10n ** 21n],
    ["1.234567890123456789012345e+24", 1234567890123456789012345n],
    ["1.5e3", 1500n],
  ])("reads %s exactly", (value, expected) => {
    expect(toBigIntOrNull(value)).toBe(expected);
  });

  it.each([
    [1.9, 1n],
    [-1.9, -1n],
    ["1.9", 1n],
    ["-0.5", 0n],
    ["15e-1", 1n],
    ["5e-3", 0n],
  ])("drops the fraction of %s", (value, expected) => {
    expect(toBigIntOrNull(value)).toBe(expected);
  });

  it.each([null, undefined, "", "abc", "1e999", NaN, Infinity, true, {}])(
    "returns null for %s",
    (value) => {
      expect(toBigIntOrNull(value)).toBeNull();
    }
  );
});
