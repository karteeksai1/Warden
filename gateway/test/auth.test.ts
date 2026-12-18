import { describe, expect, it } from "vitest";
import type { Request } from "express";
import { extractApiKey } from "../src/auth.js";

describe("API key extraction", () => {
  it("accepts credentials from supported headers", () => {
    expect(extractApiKey({ headers: { "x-api-key": "  key-1  " }, query: {} } as unknown as Request)).toBe("key-1");
    expect(extractApiKey({ headers: { authorization: "Bearer key-2" }, query: {} } as unknown as Request)).toBe("key-2");
  });

  it("rejects credentials in query strings in every environment", () => {
    const previousEnvironment = process.env.NODE_ENV;
    process.env.NODE_ENV = "development";
    try {
      expect(extractApiKey({ headers: {}, query: { apiKey: "secret", api_key: "secret" } } as unknown as Request)).toBeUndefined();
    } finally {
      if (previousEnvironment === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previousEnvironment;
    }
  });
});
