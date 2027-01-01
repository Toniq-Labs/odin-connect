import { describe, expect, it, vi } from "vitest";
import { OdinCanisterClient } from "./canister";
import { ConnectedUser } from "./connected-user";
import type { OdinApiClient } from "../api/api";
import type { WindowClient } from "./window";

const ORIGIN = "https://odin.fun";
const P = "user-principal";

function setup() {
  const popup = { closed: false } as Window;
  const open = vi.fn((_url: URL) => popup);
  const api = { uploadImage: async () => "img-id" } as unknown as OdinApiClient;
  const client = new OdinCanisterClient(
    { open } as unknown as WindowClient,
    api,
    { name: "TestApp" },
    ORIGIN
  );
  // called the way apps do, so the principal ConnectedUser adds is checked too
  const user = new ConnectedUser(P, null, api, client);
  const reply = (path: string, message: string, origin = ORIGIN) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        origin,
        source: popup,
        data: { path, message },
      })
    );
  return { user, open, reply };
}

/** Sent with every action; left out of the per-action comparison. */
const COMMON = ["v", "sdk_v", "request_id", "app_name", "referrer", "lang"];
/** Sorted pairs, not an object, so a parameter sent twice is noticed. */
const actionParams = (url: URL) =>
  [...url.searchParams].filter(([key]) => !COMMON.includes(key)).sort();

// Literals on purpose: this is the contract with odin.fun's /authorize pages,
// so nothing here may be read from ACTIONS. All values differ, so a swapped
// or repeated one is noticed.
const CASES: [
  path: string,
  success: string,
  call: (u: ConnectedUser) => Promise<boolean>,
  params: Record<string, string>,
][] = [
  ["/authorize/buy", "purchased",
    (u) => u.buy({ token: "t1", btcAmount: 11n }),
    { principal: P, token: "t1", amount: "11" }],
  ["/authorize/sell", "sold",
    (u) => u.sell({ token: "t1", tokenAmount: 12n }),
    { principal: P, token: "t1", amount: "12" }],
  ["/authorize/transfer", "transferred",
    (u) => u.transfer({ token: "t1", amount: 13n, destination: "dest" }),
    { principal: P, token: "t1", amount: "13", destination: "dest" }],
  ["/authorize/swap", "swapped",
    (u) => u.swap({ fromToken: "t1", toToken: "t2", fromAmount: 14n }),
    { principal: P, from: "t1", to: "t2", amount: "14" }],
  ["/authorize/add_liquidity", "addedLiquidity",
    (u) => u.addLiquidity({ token: "t1", btcAmount: 15n }),
    { principal: P, token: "t1", amount: "15" }],
  ["/authorize/remove_liquidity", "removedLiquidity",
    (u) => u.removeLiquidity({ token: "t1", lpAmount: 16n }),
    { principal: P, token: "t1", amount: "16" }],
  ["/authorize/icrc_approve", "approved",
    (u) => u.icrcApprove({ token: "t1", spender: "spend", amount: 17n }),
    { principal: P, token: "t1", spender: "spend", amount: "17" }],
  ["/authorize/create_token", "tokenCreated",
    (u) => u.createToken({
      name: "My Token", ticker: "TICK", description: "About",
      image: new File(["x"], "i.png", { type: "image/png" }), buy: 18n,
      vanity_ticker: "Vanity", discount: "ABCDE12345",
      website: "https://site.example", twitter: "https://x.com/handle",
      telegram: "https://t.me/channel",
    }),
    {
      principal: P, name: "My Token", ticker: "TICK", description: "About",
      image: "img-id", buy: "18",
      vanity_ticker: "Vanity", discount: "ABCDE12345",
      website: "https://site.example", twitter: "https://x.com/handle",
      telegram: "https://t.me/channel",
    }],
];

describe("what each action sends to odin.fun", () => {
  it.each(CASES)("%s", async (path, success, call, params) => {
    const { user, open, reply } = setup();
    const result = call(user);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));

    const url = open.mock.calls[0][0];
    expect(url.origin + url.pathname).toBe(ORIGIN + path);
    expect(actionParams(url)).toEqual(Object.entries(params).sort());
    expect(url.searchParams.getAll("app_name")).toEqual(["TestApp"]);

    // an answer from another origin is ignored, Odin's own settles it
    reply(path, "rejected", "https://evil.example");
    reply(path, success);
    await expect(result).resolves.toBe(true);
  });
});
