import { describe, expect, it, vi } from "vitest";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { DownstreamManager } from "../src/downstream.js";

describe("Downstream tool registry refresh", () => {
  it("removes tools that a healthy downstream server no longer advertises", async () => {
    const listTools = vi.fn()
      .mockResolvedValueOnce({ tools: [{ name: "old_tool", description: "Old", inputSchema: { type: "object" } }] })
      .mockResolvedValueOnce({ tools: [{ name: "new_tool", description: "New", inputSchema: { type: "object" } }] });
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      listTools
    } as unknown as Client;
    const manager = new DownstreamManager();
    manager.registerServer({ name: "catalog", transport: "http", endpoint: "http://localhost/sse" }, client);

    await manager.connectServer("catalog", {} as Transport);
    expect(manager.getTool("catalog.old_tool")).toBeDefined();

    await manager.refreshServerTools("catalog");
    expect(manager.getTool("catalog.old_tool")).toBeUndefined();
    expect(manager.getTool("catalog.new_tool")).toBeDefined();
    expect(manager.getAllTools().map((tool) => tool.namespacedName)).toEqual(["catalog.new_tool"]);
  });

  it("marks schema refresh failures unhealthy and blocks calls until recovery", async () => {
    const listTools = vi.fn()
      .mockResolvedValueOnce({ tools: [{ name: "read", description: "Read", inputSchema: { type: "object" } }] })
      .mockRejectedValueOnce(new Error("metadata unavailable"));
    const client = {
      connect: vi.fn().mockResolvedValue(undefined),
      listTools
    } as unknown as Client;
    const manager = new DownstreamManager();
    manager.registerServer({ name: "catalog", transport: "http", endpoint: "http://localhost/sse" }, client);
    await manager.connectServer("catalog", {} as Transport);

    await expect(manager.refreshServerTools("catalog")).rejects.toThrow("metadata unavailable");
    expect(manager.getServers()[0]?.status).toBe("unhealthy");
    expect(manager.getTool("catalog.read")).toBeUndefined();
    await expect(manager.callTool("catalog.read", {})).rejects.toThrow("is not healthy");
  });
});
