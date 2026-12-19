import { DownstreamManager } from "./downstream.js";

export type RefundOwnershipCheck = "verified" | "mismatch" | "unavailable";

export async function verifyRefundOwnership(
  downstream: DownstreamManager,
  arguments_: Record<string, unknown>
): Promise<RefundOwnershipCheck> {
  const orderId = arguments_.order_id;
  const destinationAccount = arguments_.destination_account;
  if (typeof orderId !== "string" || !orderId.trim() ||
      typeof destinationAccount !== "string" || !destinationAccount.trim()) return "mismatch";
  if (!downstream.getTool("orders.get_order")) return "unavailable";

  try {
    const result = await downstream.callTool("orders.get_order", { order_id: orderId });
    if (result.isError) return "mismatch";
    const text = result.content.find((item) => item.type === "text")?.text;
    if (!text) return "unavailable";
    let order: unknown;
    try {
      order = JSON.parse(text);
    } catch {
      return "unavailable";
    }
    if (!order || typeof order !== "object") return "unavailable";
    const record = order as Record<string, unknown>;
    if (record.order_id !== orderId || typeof record.destination_account !== "string") return "unavailable";
    return record.destination_account === destinationAccount ? "verified" : "mismatch";
  } catch {
    return "unavailable";
  }
}
