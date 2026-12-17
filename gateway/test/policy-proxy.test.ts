import { describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { DownstreamManager } from "../src/downstream.js";
import { createGatewayMcpServer } from "../src/proxy.js";
import { RedisPolicyEnforcer } from "../src/policy/redis-policy.js";

async function withGatewayClient<T>(
  downstreamManager: DownstreamManager,
  policyEnforcer: RedisPolicyEnforcer,
  agentId: string,
  allowedTools: string[],
  run: (client: Client) => Promise<T>
): Promise<T> {
  const server = createGatewayMcpServer(downstreamManager, undefined, undefined, undefined, {
    agentId,
    role: "agent",
    allowedTools,
    policyEnforcer
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "policy-proxy-test", version: "1.0.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    return await run(client);
  } finally {
    await client.close();
    await server.close();
  }
}

function createDownstreamManager() {
  const callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "should not execute" }] });
  const manager = {
    getAllTools: () => [],
    getTool: vi.fn(),
    callTool
  } as unknown as DownstreamManager;
  return { manager, callTool };
}

function getFirstTextContent(result: unknown): string {
  if (typeof result === "object" && result !== null && "content" in result) {
    const firstItem = (result as { content: Array<{ text?: string }> }).content[0];
    return firstItem?.text ?? "";
  }
  return "";
}

describe("Redis policy enforcement in MCP calls", () => {
  it("denies a call before downstream execution when the agent bucket is empty", async () => {
    const { manager, callTool } = createDownstreamManager();
    const policyEnforcer = {
      consumeAgentRequest: vi.fn().mockResolvedValue({ allowed: false, remaining: 0 }),
      reserveDailyRefund: vi.fn()
    } as unknown as RedisPolicyEnforcer;

    const result = await withGatewayClient(manager, policyEnforcer, "agent-rate-limited", ["orders.*"], (client) =>
      client.callTool({ name: "orders.get_order", arguments: { order_id: "4821" } })
    );
    expect(result.isError).toBe(true);
    expect(getFirstTextContent(result)).toContain("rate limit was exceeded");
    expect(policyEnforcer.consumeAgentRequest).toHaveBeenCalledWith("agent-rate-limited");
    expect(callTool).not.toHaveBeenCalled();
  });

  it("denies a refund before downstream execution when the shared cap is exceeded", async () => {
    const { manager, callTool } = createDownstreamManager();
    const policyEnforcer = {
      consumeAgentRequest: vi.fn().mockResolvedValue({ allowed: true, remaining: 29 }),
      reserveDailyRefund: vi.fn().mockResolvedValue({ allowed: false, currentCents: 100_000 })
    } as unknown as RedisPolicyEnforcer;

    const result = await withGatewayClient(manager, policyEnforcer, "agent-refund-capped", ["refunds.*"], (client) =>
      client.callTool({
        name: "refunds.issue_refund",
        arguments: { order_id: "4821", amount: 30, destination_account: "acc_alice_101", reason: "test" }
      })
    );
    expect(result.isError).toBe(true);
    expect(getFirstTextContent(result)).toContain("daily refund limit would be exceeded");
    expect(policyEnforcer.reserveDailyRefund).toHaveBeenCalledWith(30);
    expect(callTool).not.toHaveBeenCalled();
  });
});
