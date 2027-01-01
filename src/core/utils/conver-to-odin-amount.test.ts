import { describe, expect, it } from "vitest";
import { convertToOdinAmount } from ".";

describe("convertToOdinAmount", () => {
  it("should convert to Odin amount correctly", () => {
    // divisibility of 8 i.e. ODIN tokens, BTC
    expect(convertToOdinAmount("0.1", { decimals: 3, divisibility: 8 })).toBe(
      10_000_000_000n
    );
    expect(
      convertToOdinAmount("0.00000001", { decimals: 3, divisibility: 8 })
    ).toBe(1_000n);
    expect(
      convertToOdinAmount("0.00000000000000001", { decimals: 3, divisibility: 8 })
    ).toBe(0n);
    // divisibility of 16 i.e. PUPS
    expect(
      convertToOdinAmount("0.0000000000000005", { decimals: 3, divisibility: 16 })
    ).toBe(5_000n);
    expect(
      convertToOdinAmount("2.00000000002", { decimals: 3, divisibility: 16 })
    ).toBe(20_000_000_000_200_000_000n);

    // divisibility of 0 i.e. whole tokens only
    expect(
      convertToOdinAmount("120", { decimals: 0, divisibility: 0 })
    ).toBe(120n);
  });

  it("should handle invalid inputs gracefully", () => {
    expect(convertToOdinAmount("abc")).toBe(0n);
    expect(convertToOdinAmount("")).toBe(0n);
    expect(convertToOdinAmount("   ")).toBe(0n);
    expect(convertToOdinAmount(NaN)).toBe(0n);
  });
});

describe("convertToOdinAmount edge cases", () => {
  it("should handle very large numbers", () => {
    expect(
      convertToOdinAmount("12345678901234567890.123456789", { decimals: 3, divisibility: 8 })
    ).toBe(1234567890123456789012345678900n);
  });

  it("should handle numbers with excessive decimal places", () => {
    expect(
      convertToOdinAmount("1.1234567890123456789012345", {
        decimals: 3,
        divisibility: 8,
      })
    ).toBe(112345678901n); // truncated to 11 decimal places
  });

  it("should handle negative numbers", () => {
    expect(
      convertToOdinAmount("-0.1", { decimals: 3, divisibility: 8 })
    ).toBe(-10_000_000_000n);
    expect(
      convertToOdinAmount("-123.456", { decimals: 3, divisibility: 8 })
    ).toBe(-12345600000000n);
  });
});

describe("convertToOdinAmount exponent form", () => {
  it("should convert numbers JavaScript writes with an exponent", () => {
    expect(convertToOdinAmount(0.0000005)).toBe(50_000n);
    expect(convertToOdinAmount(-0.0000005)).toBe(-50_000n);
    expect(convertToOdinAmount(1.25e-7)).toBe(12_500n);
    expect(convertToOdinAmount(1e21)).toBe(10n ** 32n);
    expect(convertToOdinAmount(1.5e21)).toBe(15n * 10n ** 31n);
  });

  it("should not drop the exponent after a long mantissa", () => {
    // used to be read as 9.359..., ten million times too much
    expect(convertToOdinAmount(9.359069528225462e-7)).toBe(93_590n);
    expect(convertToOdinAmount("1.23456789012e-7")).toBe(12_345n);
  });

  it("should convert exponent text", () => {
    expect(convertToOdinAmount("5e-7")).toBe(50_000n);
    expect(convertToOdinAmount("5E-7")).toBe(50_000n);
    expect(convertToOdinAmount(" 5e-7 ")).toBe(50_000n);
    expect(convertToOdinAmount("1.5e3")).toBe(150_000_000_000_000n);
    expect(convertToOdinAmount("1.5e+3")).toBe(150_000_000_000_000n);
    expect(convertToOdinAmount(".5e1")).toBe(500_000_000_000n);
    expect(convertToOdinAmount("-2e-3")).toBe(-200_000_000n);
    expect(convertToOdinAmount("0.0015e3")).toBe(150_000_000_000n);
  });

  it("should truncate exponent text past the token's places", () => {
    expect(convertToOdinAmount("1.29e-10")).toBe(12n);
    expect(convertToOdinAmount("9e-12")).toBe(0n);
    expect(
      convertToOdinAmount("1.29e1", { decimals: 0, divisibility: 0 })
    ).toBe(12n);
    expect(
      convertToOdinAmount("5e-16", { decimals: 3, divisibility: 16 })
    ).toBe(5_000n);
  });

  it("should keep digits a floating point number would lose", () => {
    expect(convertToOdinAmount("12345678901234567890.12345678901e-1")).toBe(
      123456789012345678901234567890n
    );
  });

  it("should convert the largest and smallest numbers", () => {
    expect(convertToOdinAmount(Number.MAX_VALUE)).toBe(
      17976931348623157n * 10n ** (292n + 11n)
    );
    expect(convertToOdinAmount(Number.MIN_VALUE)).toBe(0n);
  });

  it("should return 0n for exponents too large to be an amount", () => {
    expect(convertToOdinAmount("1e988")).toBe(10n ** 999n);
    expect(convertToOdinAmount("1e989")).toBe(0n);
    expect(convertToOdinAmount("1e999999999")).toBe(0n);
    expect(convertToOdinAmount("-1e999999999")).toBe(0n);
    expect(convertToOdinAmount("1e-999999999")).toBe(0n);
    expect(convertToOdinAmount("1e" + "9".repeat(400))).toBe(0n);
    expect(convertToOdinAmount("1e-" + "9".repeat(400))).toBe(0n);
  });
});

describe("convertToOdinAmount invalid input", () => {
  const TOKENS = [
    { decimals: 0, divisibility: 0 },
    { decimals: 3, divisibility: 8 },
    { decimals: 3, divisibility: 16 },
  ];

  it.each([
    Infinity,
    -Infinity,
    NaN,
    "Infinity",
    "-Infinity",
    "NaN",
    "0x10",
    "0X1f",
    "0b11",
    "0o17",
    "abc",
    "",
    " ",
    ".",
    "+",
    "-",
    "+.",
    "-.",
    "+-1",
    "--1",
    "e",
    "e5",
    ".e5",
    "1e",
    "1e+",
    "1e5.5",
    "1e5e5",
    "1.2.3",
    "1,5",
    "1 5",
    "1_000",
    "5n",
    "$5",
    "\u0661",
    null,
    undefined,
    true,
    {},
    [],
    Symbol("1"),
    Object.create(null),
  ])("should return 0n without throwing (case %#)", (input) => {
    for (const token of TOKENS) {
      expect(convertToOdinAmount(input as string, token)).toBe(0n);
    }
  });

  it.each([null, { decimals: 3n, divisibility: 8n }, { decimals: 3n, divisibility: 8 }])(
    "should return 0n for an unusable token (case %#)",
    (token) => {
      expect(convertToOdinAmount("1", token as never)).toBe(0n);
    }
  );

  it("should count a missing or negative number of places as none", () => {
    expect(convertToOdinAmount("5", { decimals: 3 } as never)).toBe(5n);
    expect(
      convertToOdinAmount("1.5", { decimals: -5, divisibility: 2 })
    ).toBe(1n);
  });
});

describe("convertToOdinAmount normal input", () => {
  it.each<[string | number, bigint]>([
    ["1.5", 150_000_000_000n],
    [1.5, 150_000_000_000n],
    [".5", 50_000_000_000n],
    ["5.", 500_000_000_000n],
    ["0", 0n],
    [0, 0n],
    [-0, 0n],
    ["-0", 0n],
    ["0.0000005", 50_000n],
    ["007.5", 750_000_000_000n],
    ["  1.5\n", 150_000_000_000n],
    ["+1", 100_000_000_000n],
    ["-1", -100_000_000_000n],
    ["-.5", -50_000_000_000n],
    ["0.000000000019", 1n],
    ["-0.000000000019", -1n],
  ])("should convert %j as before", (input, expected) => {
    expect(convertToOdinAmount(input)).toBe(expected);
  });

  it("should cut decimals off for a token without places", () => {
    const token = { decimals: 0, divisibility: 0 };
    expect(convertToOdinAmount("12.7", token)).toBe(12n);
    expect(convertToOdinAmount("-12.7", token)).toBe(-12n);
    expect(convertToOdinAmount("-.5", token)).toBe(0n);
  });
});
