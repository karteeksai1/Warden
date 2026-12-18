import { describe, expect, it } from "vitest";
import { AuthService, agentCanAccessTool } from "../src/auth.js";

describe("Tool-level role access", () => {
  it("denies tools without explicit grants and supports namespaced globs", () => {
    expect(agentCanAccessTool(undefined, "orders.get_order")).toBe(false);
    expect(agentCanAccessTool({ role: "agent", allowedTools: [] }, "orders.get_order")).toBe(false);
    expect(agentCanAccessTool({ role: "agent", allowedTools: ["orders.get_*"] }, "orders.get_order")).toBe(true);
    expect(agentCanAccessTool({ role: "agent", allowedTools: ["orders.get_*"] }, "refunds.issue_refund")).toBe(false);
    expect(agentCanAccessTool({ role: "agent", allowedTools: ["crm.get_contact"] }, "crmXget_contact")).toBe(false);
    expect(agentCanAccessTool({ role: "admin", allowedTools: [] }, "refunds.issue_refund")).toBe(true);
  });

  it("checks requester tool grants for in-memory development agents", async () => {
    const auth = new AuthService();
    const requester = await auth.registerAgent("local-agent", "local-agent-key", {
      role: "agent",
      allowedTools: ["refunds.get_*"]
    });

    await expect(auth.agentHasToolAccess(requester.id, "refunds.get_refund_status")).resolves.toBe(true);
    await expect(auth.agentHasToolAccess(requester.id, "refunds.issue_refund")).resolves.toBe(false);
  });
});
