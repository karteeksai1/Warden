import { Redis } from "ioredis";

const TOKEN_BUCKET_SCRIPT = `
local capacity = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local serverTime = redis.call('TIME')
local now = tonumber(serverTime[1]) * 1000 + math.floor(tonumber(serverTime[2]) / 1000)
local values = redis.call('HMGET', KEYS[1], 'tokens', 'updated_at')
local tokens = tonumber(values[1]) or capacity
local updatedAt = tonumber(values[2]) or now
local elapsed = math.max(0, now - updatedAt)
tokens = math.min(capacity, tokens + elapsed * capacity / windowMs)
if tokens < 1 then
  redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated_at', now)
  redis.call('PEXPIRE', KEYS[1], windowMs * 2)
  return {0, math.floor(tokens)}
end
tokens = tokens - 1
redis.call('HSET', KEYS[1], 'tokens', tokens, 'updated_at', now)
redis.call('PEXPIRE', KEYS[1], windowMs * 2)
return {1, math.floor(tokens)}
`;

const DAILY_REFUND_SCRIPT = `
local current = tonumber(redis.call('GET', KEYS[1]) or '0')
local amount = tonumber(ARGV[1])
local maximum = tonumber(ARGV[2])
if KEYS[2] ~= '' and redis.call('EXISTS', KEYS[2]) == 1 then return {1, current} end
if current + amount > maximum then return {0, current} end
current = redis.call('INCRBY', KEYS[1], amount)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3]))
if KEYS[2] ~= '' then
  redis.call('SET', KEYS[2], amount, 'EX', tonumber(ARGV[3]))
end
return {1, current}
`;

export interface RedisPolicyOptions {
  requestsPerMinute: number;
  dailyRefundLimitCents: number;
  keyPrefix?: string;
}

export interface PolicyCheckResult {
  allowed: boolean;
  remaining?: number;
  currentCents?: number;
}

export class RedisPolicyEnforcer {
  private readonly prefix: string;

  constructor(
    private readonly redis: Pick<Redis, "eval" | "quit" | "ping" | "time">,
    private readonly options: RedisPolicyOptions
  ) {
    this.prefix = options.keyPrefix ?? "warden:policy";
    if (!Number.isInteger(options.requestsPerMinute) || options.requestsPerMinute < 1) {
      throw new Error("requestsPerMinute must be a positive integer");
    }
    if (!Number.isSafeInteger(options.dailyRefundLimitCents) || options.dailyRefundLimitCents < 1) {
      throw new Error("dailyRefundLimitCents must be a positive safe integer");
    }
  }

  static createClient(redisUrl: string): Redis {
    const client = new Redis(redisUrl, {
      maxRetriesPerRequest: 1,
      enableOfflineQueue: false,
      lazyConnect: false
    });
    client.on("error", () => process.stderr.write("Redis policy store connection error\n"));
    return client;
  }

  async consumeAgentRequest(agentId: string): Promise<PolicyCheckResult> {
    const result = await this.redis.eval(
      TOKEN_BUCKET_SCRIPT,
      1,
      `${this.prefix}:rate:${agentId}`,
      this.options.requestsPerMinute,
      60_000
    ) as number[];
    return { allowed: Number(result[0]) === 1, remaining: Number(result[1]) };
  }

  async reserveDailyRefund(amount: number, reservationId?: string): Promise<PolicyCheckResult> {
    if (!Number.isFinite(amount) || amount <= 0 || amount > Number.MAX_SAFE_INTEGER / 100) {
      return { allowed: false };
    }
    const cents = Math.round(amount * 100);
    if (cents < 1) return { allowed: false };
    const [seconds] = await this.redis.time();
    const serverNow = Number(seconds) * 1000;
    const date = new Date(serverNow).toISOString().slice(0, 10);
    const secondsUntilUtcDayEnds = Math.ceil((Date.parse(`${date}T00:00:00.000Z`) + 2 * 86_400_000 - serverNow) / 1000);
    const result = await this.redis.eval(
      DAILY_REFUND_SCRIPT,
      2,
      `${this.prefix}:refunds:${date}`,
      reservationId ? `${this.prefix}:refund-reservation:${date}:${reservationId}` : "",
      cents,
      this.options.dailyRefundLimitCents,
      secondsUntilUtcDayEnds
    ) as number[];
    return { allowed: Number(result[0]) === 1, currentCents: Number(result[1]) };
  }

  async checkHealth(): Promise<boolean> {
    try {
      return (await this.redis.ping()) === "PONG";
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
