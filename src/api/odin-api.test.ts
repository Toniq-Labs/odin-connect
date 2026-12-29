// @vitest-environment node
import { AxiosError, AxiosHeaders } from "axios";
import { OdinApi, OdinApiError } from "./index";
import { OdinApiClient } from "./api";

function notFound(): AxiosError {
  const err = new AxiosError("Request failed with status code 404");
  err.response = {
    status: 404,
    statusText: "Not Found",
    data: { message: "Token not found" },
    headers: {},
    config: { headers: new AxiosHeaders() },
  };
  return err;
}

describe("OdinApi (standalone, no browser)", () => {
  it("runs without window or storage", () => {
    expect(typeof window).toBe("undefined");
    expect(typeof localStorage).toBe("undefined");
    expect(() => new OdinApi()).not.toThrow();
  });

  it("defaults to prod and reads from the env's API", async () => {
    const api = new OdinApi();
    expect(api.env).toBe("prod");
    const get = vi
      .spyOn(api["_httpClient"], "get")
      .mockResolvedValue({ id: "2jjj" });
    await expect(api.getToken("2jjj")).resolves.toEqual({ id: "2jjj" });
    expect(get).toHaveBeenCalledWith("https://api.odin.fun/v2/token/2jjj");
  });

  it("uses the env it was given", () => {
    const api = new OdinApi({ env: "dev" });
    expect(api.env).toBe("dev");
    expect(api.getUserAvatarUrl("p")).toBe("https://images.odin.fun/dev/user/p");
  });

  it("throws OdinApiError with the status from a failed read", async () => {
    const api = new OdinApi();
    vi.spyOn(api["_httpClient"], "get").mockRejectedValue(notFound());
    const err = await api.getToken("nope").catch((e) => e);
    expect(err).toBeInstanceOf(OdinApiError);
    expect(err.name).toBe("OdinApiError");
    expect(err.message).toBe("Token not found");
    expect(err.status).toBe(404);
  });

  it("normalises reads that transform the response too", async () => {
    const api = new OdinApi();
    vi.spyOn(api["_httpClient"], "get").mockRejectedValue(notFound());
    const err = await api.getUserTokens("p", { page: 1, limit: 10 }).catch((e) => e);
    expect(err.name).toBe("OdinApiError");
    expect(err.status).toBe(404);
  });

  it("wraps a failure while processing the response in OdinApiError", async () => {
    const api = new OdinApi();
    vi.spyOn(api["_httpClient"], "get").mockResolvedValue({
      data: [{ balance: null }],
    });
    const err = await api.getUserTokens("p", { page: 1, limit: 10 }).catch((e) => e);
    expect(err.name).toBe("OdinApiError");
    expect(err.status).toBeUndefined();
    expect(err.cause).toBeInstanceOf(TypeError);
  });

  it("wraps an unparsed community response in OdinApiError", async () => {
    const api = new OdinApi();
    vi.spyOn(api["_httpClient"], "get").mockResolvedValue("not json");
    const err = await api.communities
      .getCommunities({ page: 1, limit: 10 })
      .catch((e) => e);
    expect(err.name).toBe("OdinApiError");
    expect(err.cause).toBeInstanceOf(TypeError);
  });

  it("rejects role_in with OdinApiError before any request", async () => {
    const api = new OdinApi();
    const get = vi.spyOn(api["_httpClient"], "get");
    const err = await api.communities
      // @ts-expect-error role_in is not on the reader type
      .getCommunities({ page: 1, limit: 10 }, undefined, { role_in: ["owner"] })
      .catch((e) => e);
    expect(err.name).toBe("OdinApiError");
    expect(err.message).toBe("API key is not set");
    expect(get).not.toHaveBeenCalled();
  });

  it("sends no Authorization header on community reads", async () => {
    const api = new OdinApi();
    const get = vi
      .spyOn(api["_httpClient"], "get")
      .mockResolvedValue({ principal: "c", stats: {} });
    await api.communities.getCommunity("c");
    const options = get.mock.calls[0][1] as { headers?: unknown } | undefined;
    expect(options?.headers).toBeUndefined();
  });

});

describe("odinConnect.api (OdinApiClient) in 2.x", () => {
  it("is an OdinApi", () => {
    expect(new OdinApiClient("dev")).toBeInstanceOf(OdinApi);
  });

  it("keeps throwing the raw axios error from reads", async () => {
    const api = new OdinApiClient("prod");
    const original = notFound();
    vi.spyOn(api["_httpClient"], "get").mockRejectedValue(original);
    await expect(api.getToken("nope")).rejects.toBe(original);
  });

  it("keeps the deprecated members working", () => {
    const api = new OdinApiClient("legacy");
    expect(api.BASE_URL).toBe("https://api.odin.fun/v1");
    expect(api.ENV).toBe("legacy");
    expect(api.env).toBe("legacy");
    api.apiKey = "jwt";
    expect(api.apiKey).toBe("jwt");
  });

  it("sends the API key on community reads once set", async () => {
    const api = new OdinApiClient("prod");
    api.apiKey = "jwt";
    const get = vi
      .spyOn(api["_httpClient"], "get")
      .mockResolvedValue({ principal: "c", stats: {} });
    await api.communities.getCommunity("c");
    const options = get.mock.calls[0][1] as { headers?: Record<string, string> };
    expect(options.headers?.Authorization).toBe("Bearer jwt");
  });
});

describe("getWsToken", () => {
  const response = {
    token: "jwt.ws",
    expires_at: "2026-12-03T00:05:00.000Z",
    granted: ["odin.2jjj.token-trades"],
    denied: [
      { channel: "odin.p.user-balances", code: "UNAUTHORIZED", message: "Log in" },
    ],
  };

  it("asks anonymously from OdinApi and maps the response", async () => {
    const api = new OdinApi({ env: "dev" });
    const post = vi.spyOn(api["_httpClient"], "post").mockResolvedValue(response);
    const token = await api.getWsToken(["odin.2jjj.token-trades", "odin.p.user-balances"]);
    expect(post).toHaveBeenCalledWith(
      "https://api.odin.fun/dev/ws/token",
      { channels: ["odin.2jjj.token-trades", "odin.p.user-balances"] },
      undefined
    );
    expect(token).toEqual({
      token: "jwt.ws",
      expiresAt: new Date("2026-12-03T00:05:00.000Z"),
      granted: ["odin.2jjj.token-trades"],
      denied: response.denied,
    });
  });

  it("sends the user's key from OdinApiClient", async () => {
    const api = new OdinApiClient("prod");
    api.apiKey = "jwt";
    const post = vi.spyOn(api["_httpClient"], "post").mockResolvedValue(response);
    await api.getWsToken(["odin.p.user-balances"]);
    expect(post.mock.calls[0][2]).toEqual({ headers: { Authorization: "Bearer jwt" } });
  });

  it("throws OdinApiError, also from OdinApiClient", async () => {
    const api = new OdinApiClient("prod");
    vi.spyOn(api["_httpClient"], "post").mockRejectedValue(notFound());
    const err = await api.getWsToken(["x"]).catch((e) => e);
    expect(err).toBeInstanceOf(OdinApiError);
    expect(err.status).toBe(404);
  });

  it("rejects a response without a usable expiry", async () => {
    const api = new OdinApi();
    vi.spyOn(api["_httpClient"], "post").mockResolvedValue({ ...response, expires_at: "soon" });
    await expect(api.getWsToken(["x"])).rejects.toBeInstanceOf(OdinApiError);
  });

  it("wraps an error from an unexpected response in OdinApiError", async () => {
    const api = new OdinApi();
    vi.spyOn(api["_httpClient"], "post").mockResolvedValue(null);
    const err = await api.getWsToken(["x"]).catch((e) => e);
    expect(err).toBeInstanceOf(OdinApiError);
    expect(err.cause).toBeInstanceOf(TypeError);
  });
});
