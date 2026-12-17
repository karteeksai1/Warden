import { describe, expect, it } from "vitest";
import { deriveSecurityEvents } from "../src/telemetry/security-events.js";
import { TraceRecord } from "../src/telemetry/types.js";

function trace(scannerVerdict: unknown, policyDecision: TraceRecord["policyDecision"] = "deny"): TraceRecord {
  return {
    id: "trace-1",
    sessionId: "session-1",
    agentId: "agent-1",
    toolName: "orders.get_order",
    arguments: { notes: "raw content must not appear" },
    result: {},
    policyDecision,
    scannerVerdict,
    latencyMs: 10,
    tokensIn: 1,
    tokensOut: 1,
    createdAt: new Date("2026-12-18T00:00:00Z")
  };
}

describe("Derived security event feed", () => {
  it("derives injection and redaction events without copying payload contents", () => {
    const events = deriveSecurityEvents([trace({
      hasInjection: true,
      injectionReason: "Instruction override detected",
      injectionFlags: ["instruction_override"],
      redactionCount: 1,
      redactionDetails: { emails: 1, cards: 0 }
    })]);

    expect(events.map((event) => event.type)).toEqual(["prompt_injection", "pii_redaction"]);
    expect(events[0]?.actionTaken).toBe("blocked");
    expect(events[0]?.details.matchedPatterns).toEqual(["instruction_override"]);
    expect(events[1]?.details.redactedFields).toEqual(["emails"]);
    expect(JSON.stringify(events)).not.toContain("raw content must not appear");
  });

  it("classifies schema-integrity failures as critical rug-pull events", () => {
    const events = deriveSecurityEvents([trace({
      safe: false,
      reason: "Schema hash mismatch: potential rug pull detected",
      quarantined: true
    })]);

    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "rug_pull", severity: "CRITICAL", actionTaken: "quarantined" });
  });
});
