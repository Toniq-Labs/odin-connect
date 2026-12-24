import { OdinApi } from "./api";

// Type-checked by vitest (`typecheck` in vitest.config.ts): an unused
// `@ts-expect-error` fails the run, so widening `OdinApi` breaks this file.
describe("OdinApi types", () => {
  it("exposes only reads", () => {
    const api = new OdinApi();
    // @ts-expect-error no API key on the standalone client
    void api.apiKey;
    // @ts-expect-error uploads need a logged-in user
    void api.uploadImage;
    // @ts-expect-error community mutations need a logged-in user
    void api.communities.join;
    // @ts-expect-error internal configuration is not public
    void api.BASE_URL;
    expectTypeOf(api.communities.getCommunities).toBeFunction();
  });

  it("sorts tokens by holder_count, and by its deprecated name until 3.0", () => {
    const api = new OdinApi();
    const page = { page: 1, limit: 10 };
    void api.getTokens(page, { field: "holder_count", direction: "desc" });
    void api.getTokens(page, { field: "holders_count", direction: "desc" });
    // @ts-expect-error the API drops fields it doesn't know
    void api.getTokens(page, { field: "holder_counts", direction: "desc" });
  });

  it("has no role_in filter on communities", () => {
    const api = new OdinApi();
    void api.communities.getCommunities({ page: 1, limit: 10 }, undefined, {
      search: "odin",
    });
    void api.communities.getCommunities({ page: 1, limit: 10 }, undefined, {
      // @ts-expect-error role_in needs a logged-in user
      role_in: ["owner"],
    });
  });
});
