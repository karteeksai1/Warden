import { describe, expect, it, vi } from "vitest";
import type { DownstreamManager } from "../src/downstream.js";
import { verifyRefundOwnership } from "../src/refund-integrity.js";

describe("refund ownership verification", () => {
  it("matches the destination against the downstream order record", async () => {
    const downstream = {
      getTool: vi.fn().mockReturnValue({}),
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ order_id: "4821", destination_account: "acc_alice_101" }) }]
      })
    } as unknown as DownstreamManager;
    await expect(verifyRefundOwnership(downstream, {
      order_id: "4821",
      destination_account: "acc_alice_101"
    })).resolves.toBe("verified");
    expect(downstream.callTool).toHaveBeenCalledWith("orders.get_order", { order_id: "4821" });
  });

  it("denies a different destination account", async () => {
    const downstream = {
      getTool: vi.fn().mockReturnValue({}),
      callTool: vi.fn().mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ order_id: "4821", destination_account: "acc_alice_101" }) }]
      })
    } as unknown as DownstreamManager;
    await expect(verifyRefundOwnership(downstream, {
      order_id: "4821",
      destination_account: "acc_attacker_999"
    })).resolves.toBe("mismatch");
  });

  it("fails closed when the order lookup tool is unavailable", async () => {
    const downstream = {
      getTool: vi.fn().mockReturnValue(undefined),
      callTool: vi.fn()
    } as unknown as DownstreamManager;
    await expect(verifyRefundOwnership(downstream, {
      order_id: "4821",
      destination_account: "acc_alice_101"
    })).resolves.toBe("unavailable");
    expect(downstream.callTool).not.toHaveBeenCalled();
  });
});
