import { describe, expect, it, vi } from "vitest";
import { RedisPolicyEnforcer } from "../src/policy/redis-policy.js";

function createRedisMock(result: unknown) {
  return {
    eval: vi.fn().mockResolvedValue(result),
    quit: vi.fn().mockResolvedValue("OK"),
    ping: vi.fn().mockResolvedValue("PONG"),
    time: vi.fn().mockResolvedValue(["1797534000", "0"])
  };
}

describe("Redis-backed gateway policy", () => {
  it("uses an agent-scoped atomic token bucket and returns its decision", async () => {
    const redis = createRedisMock([0, 0]);
    const policy = new RedisPolicyEnforcer(redis, {
      requestsPerMinute: 30,
      dailyRefundLimitCents: 100_000,
      keyPrefix: "test"
    });

    await expect(policy.consumeAgentRequest("agent-123")).resolves.toMatchObject({
      allowed: false,
      remaining: 0
    });
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("HMGET"),
      1,
      "test:rate:agent-123",
      30,
      60_000
    );
  });

  it("reserves the shared daily refund amount in integer cents and keys approvals idempotently", async () => {
    const redis = createRedisMock([1, 12_500]);
    const policy = new RedisPolicyEnforcer(redis, {
      requestsPerMinute: 30,
      dailyRefundLimitCents: 100_000,
      keyPrefix: "test"
    });

    await expect(policy.reserveDailyRefund(125, "approval-1")).resolves.toMatchObject({
      allowed: true,
      currentCents: 12_500
    });
    expect(redis.eval).toHaveBeenCalledWith(
      expect.stringContaining("INCRBY"),
      2,
      expect.stringMatching(/^test:refunds:\d{4}-\d{2}-\d{2}$/),
      expect.stringMatching(/^test:refund-reservation:\d{4}-\d{2}-\d{2}:approval-1$/),
      12_500,
      100_000,
      expect.any(Number)
    );
    expect(redis.time).toHaveBeenCalledOnce();
  });

  it("fails closed for invalid refund amounts and propagates Redis failures", async () => {
    const redis = createRedisMock([1, 0]);
    const policy = new RedisPolicyEnforcer(redis, {
      requestsPerMinute: 30,
      dailyRefundLimitCents: 100_000
    });

    await expect(policy.reserveDailyRefund(0)).resolves.toEqual({ allowed: false });
    expect(redis.eval).not.toHaveBeenCalled();
    redis.eval.mockRejectedValueOnce(new Error("offline"));
    await expect(policy.consumeAgentRequest("agent-123")).rejects.toThrow("offline");
  });
});
