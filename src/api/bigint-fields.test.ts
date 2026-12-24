import { bigIntTransformer } from "../core/http";
import { OdinApiClient } from "./api";

const LARGE = 12345678901234567890123n;
const PAGE = { page: 1, limit: 10 };

const TOKEN_KEYS = [
  "marketcap",
  "volume",
  "sold",
  "total_supply",
  "threshold",
  "swap_volume",
  "swap_volume_24",
  "btc_liquidity",
  "token_liquidity",
  "liquidity_threshold",
  "user_lp_tokens",
  "user_btc_liquidity",
  "user_token_liquidity",
];

type Row = Record<string, unknown>;
type Read = {
  name: string;
  keys: string[];
  read: (api: OdinApiClient) => Promise<unknown>;
  /** The response body around one row, and the row back out of the result. */
  body: (row: Row) => unknown;
  row: (result: never) => Row;
};

const page = {
  body: (row: Row): unknown => ({ data: [row], count: 1, page: 1, limit: 10 }),
  row: (result: { data: Row[] }) => result.data[0],
};
const nested = {
  body: (row: Row) => page.body({ balance: 1, token: row }),
  row: (result: { data: { token: Row }[] }) => result.data[0].token,
};

const READS: Read[] = [
  {
    name: "getBalances",
    keys: [...TOKEN_KEYS, "balance"],
    read: (api) => api.getBalances("p", PAGE),
    body: page.body,
    row: (result: Row[]) => result[0],
  },
  {
    name: "getBalance",
    keys: [...TOKEN_KEYS, "balance"],
    read: (api) => api.getBalance("p", "2jjj"),
    body: page.body,
    row: (result: Row) => result,
  },
  {
    name: "getTokens",
    keys: TOKEN_KEYS,
    read: (api) => api.getTokens(PAGE),
    ...page,
  },
  {
    name: "getToken",
    keys: TOKEN_KEYS,
    read: (api) => api.getToken("2jjj"),
    body: (row) => row,
    row: (result: Row) => result,
  },
  {
    name: "getUserCreatedTokens",
    keys: TOKEN_KEYS,
    read: (api) => api.getUserCreatedTokens("p", PAGE),
    ...page,
  },
  {
    name: "getUserTokens",
    keys: ["balance"],
    read: (api) => api.getUserTokens("p", PAGE),
    ...page,
  },
  {
    name: "getUserTokens token",
    keys: TOKEN_KEYS,
    read: (api) => api.getUserTokens("p", PAGE),
    ...nested,
  },
  {
    name: "getUserLiquidity",
    keys: ["balance"],
    read: (api) => api.getUserLiquidity("p", PAGE),
    ...page,
  },
  {
    name: "getUserLiquidity token",
    keys: TOKEN_KEYS,
    read: (api) => api.getUserLiquidity("p", PAGE),
    ...nested,
  },
  {
    name: "getUserActivity",
    keys: ["amount_token", "amount_btc"],
    read: (api) => api.getUserActivity("p", PAGE),
    ...page,
  },
  {
    name: "getUserTransactions",
    keys: ["amount"],
    read: (api) => api.getUserTransactions("p", PAGE),
    ...page,
  },
  {
    name: "updateTokenImage",
    keys: TOKEN_KEYS,
    read: (api) => api.updateTokenImage("2jjj", new File(["x"], "a.png")),
    body: (row) => ({ data: row }),
    row: (result: { data: Row }) => result.data,
  },
];

const CASES = READS.flatMap((read) =>
  read.keys.map((key) => ({ ...read, key, label: `${read.name} ${key}` }))
);

/** Run a read against a JSON body, parsed the way HttpClient parses it. */
async function readRow(read: Read, fields: string): Promise<Row> {
  const api = new OdinApiClient("dev");
  api.apiKey = "jwt";
  const text = JSON.stringify(read.body({ id: "2jjj", FIELDS: 0 })).replace(
    '"FIELDS":0',
    `"holder_count":3${fields}`
  );
  const http = api["_httpClient"];
  vi.spyOn(http, "get").mockImplementation(async () => bigIntTransformer(text));
  vi.spyOn(http, "post").mockImplementation(async () => bigIntTransformer(text));
  return read.row((await read.read(api)) as never);
}

describe("bigint fields of read results", () => {
  describe.each(CASES)("$label", ({ key, ...read }) => {
    it.each([
      ["small", "5000", 5000n],
      ["zero", "0", 0n],
      ["large", String(LARGE), LARGE],
      ["decimal string", '"5000"', 5000n],
    ])("is a bigint for a %s value", async (_name, json, expected) => {
      const row = await readRow(read, `,"${key}":${json}`);
      expect(row[key]).toBe(expected);
      expect(row.holder_count).toBe(3); // typed `number`, left alone
    });

    it("keeps null, and leaves a missing field out", async () => {
      expect((await readRow(read, `,"${key}":null`))[key]).toBeNull();
      expect(await readRow(read, "")).not.toHaveProperty(key);
    });

    it("doesn't fail the read on a value that isn't an integer", async () => {
      expect((await readRow(read, `,"${key}":1.5`))[key]).toBe(1n);
      expect((await readRow(read, `,"${key}":"n/a"`))[key]).toBeNull();
    });
  });

  it("returns a body that isn't JSON as it is", async () => {
    const api = new OdinApiClient("dev");
    vi.spyOn(api["_httpClient"], "get").mockResolvedValue("oops");
    await expect(api.getToken("2jjj")).resolves.toBe("oops");
  });

  it("leaves a missing or null nested token as it is", async () => {
    const api = new OdinApiClient("dev");
    vi.spyOn(api["_httpClient"], "get").mockResolvedValue({
      data: [{ balance: 1 }, { balance: 2, token: null }],
    });
    const { data } = await api.getUserTokens("p", PAGE);
    expect(data).toStrictEqual([{ balance: 1n }, { balance: 2n, token: null }]);
  });
});
