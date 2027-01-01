import { OdinApi, PaginatedResponse } from "./api";
import { Activity } from "../core/models/activity";
import { Balance } from "../core/models/balance";
import { Token } from "../core/models/token";
import { Transaction } from "../core/models/transactions";
import { bigIntCaster } from "../core/utils/bigint";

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

  it("returns a user's tokens and liquidity as arrays apps can sort in place", () => {
    type Rows<K extends "getUserTokens" | "getUserLiquidity"> = Awaited<
      ReturnType<OdinApi[K]>
    >["data"];
    expectTypeOf<Rows<"getUserTokens">[number]["balance"]>().toEqualTypeOf<bigint>();
    expectTypeOf<Rows<"getUserTokens">>().toHaveProperty("push");
    expectTypeOf<Rows<"getUserLiquidity">>().toHaveProperty("push");
  });

  it("returns the exported page type from the other lists", () => {
    type Result<K extends keyof OdinApi> = OdinApi[K] extends (
      ...args: never[]
    ) => Promise<infer R>
      ? R
      : never;
    expectTypeOf<Result<"getBalances">>().toEqualTypeOf<ReadonlyArray<Balance>>();
    expectTypeOf<Result<"getTokens">>().toEqualTypeOf<PaginatedResponse<Token>>();
    expectTypeOf<Result<"getUserCreatedTokens">>().toEqualTypeOf<PaginatedResponse<Token>>();
    expectTypeOf<Result<"getUserActivity">>().toEqualTypeOf<PaginatedResponse<Activity>>();
    expectTypeOf<Result<"getUserTransactions">>().toEqualTypeOf<PaginatedResponse<Transaction>>();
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

describe("bigIntCaster", () => {
  type Row = { a: bigint; b?: bigint | null; c: number };

  it("needs every bigint field, and only those", () => {
    void bigIntCaster<Row>({ a: true, b: true });
    // @ts-expect-error b is missing
    void bigIntCaster<Row>({ a: true });
    // @ts-expect-error c is a number
    void bigIntCaster<Row>({ a: true, b: true, c: true });
  });
});
