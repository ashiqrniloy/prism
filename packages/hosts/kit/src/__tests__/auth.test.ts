import { expect, test } from "bun:test";
import { bearerMatches, resolveTokenRef, TokenRefError } from "../auth.js";

test("resolveTokenRef reads env refs and refuses literals, unset refs and disabled keyring refs", () => {
  expect(resolveTokenRef("env:TOKEN", { env: { TOKEN: "abc" } })).toBe("abc");
  const reason = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(TokenRefError);
      return (error as TokenRefError).reason;
    }
    return undefined;
  };
  expect(reason(() => resolveTokenRef("literal-token-value"))).toBe("literal");
  expect(reason(() => resolveTokenRef("env:NOPE", { env: {} }))).toBe("unset");
  expect(reason(() => resolveTokenRef("keyring:x", { keyring: false }))).toBe("unsupported");
  // The literal never reaches the message.
  try {
    resolveTokenRef("hunter2-literal");
  } catch (error) {
    expect((error as Error).message).not.toContain("hunter2");
  }
});

test("bearerMatches compares hashed values", () => {
  expect(bearerMatches("Bearer secret", "secret")).toBe(true);
  expect(bearerMatches("Bearer secret2", "secret")).toBe(false);
  expect(bearerMatches("Bearer ", "")).toBe(false);
  expect(bearerMatches(null, "secret")).toBe(false);
  expect(bearerMatches(undefined, "secret")).toBe(false);
});

test("keyring refs resolve through Bun secrets (service prism) and fail unset without the backend's text", async () => {
  const { spyOn } = await import("bun:test");
  const { secrets } = await import("bun");
  const lookup = spyOn(secrets, "get").mockResolvedValue("from-keyring");
  try {
    expect(await resolveTokenRef("keyring:remote")).toBe("from-keyring");
    expect(lookup).toHaveBeenCalledWith({ service: "prism", name: "remote" });
    lookup.mockResolvedValue(null as never);
    await expect(Promise.resolve(resolveTokenRef("keyring:missing"))).rejects.toMatchObject({ reason: "unset" });
    lookup.mockRejectedValue(new Error("private backend diagnostic"));
    const failure = await Promise.resolve(resolveTokenRef("keyring:broken")).catch((error: unknown) => error as TokenRefError);
    expect(failure).toMatchObject({ reason: "unset" });
    expect((failure as Error).message).not.toContain("private backend");
  } finally {
    lookup.mockRestore();
  }
});
