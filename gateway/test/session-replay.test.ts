import { describe, expect, it } from "vitest";
import { deriveSessionReplay } from "../src/telemetry/session-replay.js";
import { ApprovalRecord, TraceRecord } from "../src/telemetry/types.js";

function trace(id: string, createdAt: string, policyDecision: TraceRecord["policyDecision"], scannerVerdict?: unknown): TraceRecord {
  return {
    id,
    sessionId: "session-1",
    agentId: "agent-1",
    toolName: policyDecision === "require_approval" ? "refunds.issue_refund" : "orders.get_order",
    arguments: { note: "redacted" },
    result: { status: "redacted" },
    policyDecision,
    scannerVerdict,
    latencyMs: 10,
    tokensIn: 1,
    tokensOut: 1,
    createdAt: new Date(createdAt)
  };
}

describe("Trace-derived session replay", () => {
  it("returns null for sessions without stored traces", () => {
    expect(deriveSessionReplay("missing", [])).toBeNull();
  });

  it("reconstructs approval steps from redacted traces and approval records", () => {
    const firstTrace = trace("trace-1", "2026-12-18T00:00:00Z", "require_approval");
    firstTrace.result = { customer_email: "private@example.com" };
    const approval: ApprovalRecord = {
      id: "approval-1",
      traceId: "trace-1",
      toolName: "refunds.issue_refund",
      arguments: { amount: 80 },
      argumentsHash: "hash",
      status: "pending",
      expiresAt: new Date("2026-12-19T00:00:00Z"),
      createdAt: new Date("2026-12-18T00:00:01Z")
    };
    const replay = deriveSessionReplay("session-1", [firstTrace], [approval]);

    expect(replay?.status).toBe("paused_for_approval");
    expect(replay?.customerPrompt).toContain("not retained");
    expect(replay?.steps.map((step) => step.title)).toEqual(["Human approval required", "Approval pending"]);
    expect(JSON.stringify(replay)).not.toContain('"amount":80');
    expect(JSON.stringify(replay)).not.toContain("private@example.com");
  });

  it("orders traces and marks a denied final step blocked", () => {
    const replay = deriveSessionReplay("session-1", [
      trace("trace-2", "2026-12-18T00:00:02Z", "deny", { hasInjection: true, flags: ["instruction_override"] }),
      trace("trace-1", "2026-12-18T00:00:00Z", "allow")
    ]);
    expect(replay?.status).toBe("blocked");
    expect(replay?.steps[0]?.title).toBe("Tool call orders.get_order");
    expect(replay?.steps[1]?.stage).toBe("security_scan");
    expect(replay?.totalDurationMs).toBe(2_000);
  });

  it("timestamps reconciled approval state at the reconciliation time", () => {
    const approval: ApprovalRecord = {
      id: "approval-1",
      traceId: "trace-1",
      toolName: "refunds.issue_refund",
      arguments: {},
      argumentsHash: "hash",
      status: "execution_failed",
      expiresAt: new Date("2026-12-19T00:00:00Z"),
      createdAt: new Date("2026-12-18T00:00:01Z"),
      decidedAt: new Date("2026-12-18T00:00:02Z"),
      reconciledAt: new Date("2026-12-18T00:10:00Z")
    };
    const replay = deriveSessionReplay("session-1", [
      trace("trace-1", "2026-12-18T00:00:00Z", "require_approval")
    ], [approval]);

    expect(replay?.steps[1]?.timestamp).toBe("2026-12-18T00:10:00.000Z");
  });
});
