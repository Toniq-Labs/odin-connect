import { AxiosError, AxiosHeaders } from "axios";
import { OdinApiError, toApiError, toStrictApiError } from "./api-error";

function axiosError(status: number | undefined, data?: unknown): AxiosError {
  const err = new AxiosError("Request failed");
  if (status !== undefined) {
    err.response = {
      status,
      statusText: "",
      data,
      headers: {},
      config: { headers: new AxiosHeaders() },
    };
  }
  return err;
}

describe("toApiError", () => {
  it("turns an AxiosError with a response into an OdinApiError with its status", () => {
    const cause = axiosError(403, { message: "Community is private" });
    const err = toApiError(cause, "fallback");
    expect(err).toBeInstanceOf(OdinApiError);
    expect(err.name).toBe("OdinApiError");
    expect(err.message).toBe("Community is private");
    expect((err as OdinApiError).status).toBe(403);
    expect(err.cause).toBe(cause);
  });

  it("joins a NestJS validation message array", () => {
    const err = toApiError(
      axiosError(400, { message: ["page must be positive", 7, "limit too big"] }),
      "fallback"
    );
    expect(err.message).toBe("page must be positive; limit too big");
    expect((err as OdinApiError).status).toBe(400);
  });

  it("uses axios' message when the API sent none", () => {
    const err = toApiError(axiosError(500, "<html>"), "fallback");
    expect(err.message).toBe("Request failed");
    expect((err as OdinApiError).status).toBe(500);
  });

  it("has no status for a network error", () => {
    const err = toApiError(axiosError(undefined), "fallback");
    expect(err.name).toBe("OdinApiError");
    expect((err as OdinApiError).status).toBeUndefined();
    expect("status" in err).toBe(false);
  });

  it("passes any other Error through unchanged", () => {
    const original = new Error("API key is not set");
    expect(toApiError(original, "fallback")).toBe(original);
  });

  it("wraps a non-Error in an OdinApiError with the fallback message", () => {
    const err = toApiError("nope", "Image upload failed");
    expect(err).toBeInstanceOf(OdinApiError);
    expect(err.message).toBe("Image upload failed");
    expect(err.cause).toBe("nope");
  });
});

describe("OdinApiError", () => {
  it("names itself in the stack header", () => {
    const err = new OdinApiError("Token not found", { status: 404 });
    expect(err.name).toBe("OdinApiError");
    expect(err.stack?.startsWith("OdinApiError: Token not found")).toBe(true);
    expect(Object.keys(err)).not.toContain("name");
  });
});

describe("toStrictApiError", () => {
  it("wraps a non-axios Error, keeping its message and cause", () => {
    const cause = new TypeError("x.map is not a function");
    const err = toStrictApiError(cause, "fallback");
    expect(err.name).toBe("OdinApiError");
    expect(err.message).toBe("x.map is not a function");
    expect(err.status).toBeUndefined();
    expect(err.cause).toBe(cause);
  });

  it("passes an OdinApiError through", () => {
    const original = new OdinApiError("Nope", { status: 400 });
    expect(toStrictApiError(original, "fallback")).toBe(original);
  });
});
