import { ConnectedUser } from "./connected-user";
import type { OdinApiClient } from "../api/api";
import type { OdinCanisterClient } from "./canister";
import type { WsToken } from "../core/models/ws";

const BAL = "odin.p.user-balances";

function userWith(apiKey: string | null) {
  const wsToken: WsToken = {
    token: "t",
    expiresAt: new Date(Date.now() + 300_000),
    granted: ["odin.btc.price"],
    denied: [
      { channel: BAL, code: "UNAUTHORIZED", message: "Log in" },
      { channel: "odin..x", code: "INVALID_CHANNEL", message: "Bad channel" },
    ],
  };
  const api = { apiKey, getWsToken: vi.fn(async () => wsToken) };
  return new ConnectedUser(
    "p",
    null,
    api as unknown as OdinApiClient,
    {} as OdinCanisterClient
  );
}

describe("ConnectedUser.getWsToken", () => {
  it("passes the API's denials through when the user has an API key", async () => {
    const token = await userWith("jwt").getWsToken([BAL]);
    expect(token.denied[0].message).toBe("Log in");
  });

  it("says requires_api is missing when the user has no API key", async () => {
    const token = await userWith(null).getWsToken([BAL]);
    expect(token.denied[0]).toEqual(
      expect.objectContaining({ channel: BAL, code: "UNAUTHORIZED" })
    );
    expect(token.denied[0].message).toContain("requires_api: true");
    expect(token.denied[1].message).toBe("Bad channel");
  });
});
