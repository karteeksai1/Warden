import { describe, expect, it } from "vitest";
import { validateToolArguments } from "../src/argument-validation.js";

describe("downstream tool argument validation", () => {
  const schema = {
    type: "object",
    properties: {
      email: { type: "string", format: "email" },
      count: { type: "integer", minimum: 1 }
    },
    required: ["email", "count"],
    additionalProperties: false
  };

  it("accepts arguments matching the advertised schema", () => {
    expect(validateToolArguments(schema, { email: "agent@example.com", count: 2 }).valid).toBe(true);
  });

  it("rejects missing, mistyped, and extra arguments", () => {
    const result = validateToolArguments(schema, { email: "bad", count: "2", extra: true });
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it("fails closed when the schema cannot be compiled", () => {
    expect(validateToolArguments({ type: "unknown-json-type" }, {}).valid).toBe(false);
  });
});
