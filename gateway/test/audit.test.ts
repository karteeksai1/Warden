import { describe, expect, it } from "vitest";
import { AuditLog, InMemoryAuditEventStore } from "../src/audit.js";

describe("Administrative audit log", () => {
  it("stores action metadata without a secret payload and filters events", async () => {
    const store = new InMemoryAuditEventStore();
    const audit = new AuditLog(store);
    const older = new Date("2026-12-18T00:00:00.000Z");
    const newer = new Date("2026-12-18T00:01:00.000Z");

    await audit.record({
      actorAgentId: "admin-1",
      actorName: "security-admin",
      action: "agent.access_changed",
      targetType: "agent",
      targetId: "agent-2",
      details: {
        role: "agent",
        allowedTools: ["orders.get_order"],
        contact: "private@example.com",
        credential: "api_key=abcdefghijklmnopqrstuvwx"
      },
      requestId: "request-1",
      createdAt: older
    });
    await audit.record({
      actorAgentId: "admin-1",
      actorName: "security-admin",
      action: "agent.revoked",
      targetType: "agent",
      targetId: "agent-3",
      createdAt: newer
    });

    const all = await audit.list({ limit: 10, offset: 0 });
    expect(all.map((event) => event.action)).toEqual(["agent.revoked", "agent.access_changed"]);
    expect(all[1]?.details).toEqual({
      role: "agent",
      allowedTools: ["orders.get_order"],
      contact: "[REDACTED_EMAIL]",
      credential: "api_key= [REDACTED_API_KEY]"
    });
    await expect(audit.list({ action: "agent.revoked", limit: 10, offset: 0 })).resolves.toHaveLength(1);
  });
});
