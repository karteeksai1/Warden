import { describe, it, expect } from "vitest";
import { parseEnvironment, safeParseEnvironment } from "../src/env.js";

describe("Environment Schema Validation", () => {
  const validBaseConfig = {
    NEON_DATABASE_URL: "postgresql://user:pass@ep-sample.neon.tech/warden?sslmode=require",
    REDIS_URL: "redis://localhost:6379",
    PINECONE_API_KEY: "test-pinecone-key",
    PINECONE_INDEX_NAME: "test-index"
  };

  it("should successfully parse valid environment configuration using NEON_DATABASE_URL", () => {
    const result = parseEnvironment(validBaseConfig);

    expect(result.NODE_ENV).toBe("development");
    expect(result.PORT).toBe(3000);
    expect(result.NEON_DATABASE_URL).toBe(validBaseConfig.NEON_DATABASE_URL);
    expect(result.DATABASE_URL).toBe(validBaseConfig.NEON_DATABASE_URL);
    expect(result.REDIS_URL).toBe(validBaseConfig.REDIS_URL);
    expect(result.AGENT_REQUESTS_PER_MINUTE).toBe(30);
    expect(result.DAILY_REFUND_CAP_USD).toBe(1_000);
    expect(result.DOWNSTREAM_SCHEMA_REFRESH_MS).toBe(30_000);
    expect(result.DASHBOARD_ORIGINS).toBe("");
    expect(result.PINECONE_API_KEY).toBe(validBaseConfig.PINECONE_API_KEY);
    expect(result.PINECONE_INDEX_NAME).toBe(validBaseConfig.PINECONE_INDEX_NAME);
    expect(result.PINECONE_CLOUD).toBe("aws");
    expect(result.PINECONE_REGION).toBe("us-east-1");
  });

  it("accepts Pinecone cloud and region overrides", () => {
    const result = parseEnvironment({ ...validBaseConfig, PINECONE_CLOUD: "gcp", PINECONE_REGION: "us-central1" });
    expect(result.PINECONE_CLOUD).toBe("gcp");
    expect(result.PINECONE_REGION).toBe("us-central1");
  });

  it("rejects unsupported Pinecone clouds", () => {
    expect(safeParseEnvironment({ ...validBaseConfig, PINECONE_CLOUD: "on-prem" }).success).toBe(false);
  });

  it("validates downstream schema refresh interval bounds", () => {
    expect(safeParseEnvironment({ ...validBaseConfig, DOWNSTREAM_SCHEMA_REFRESH_MS: "500" }).success).toBe(false);
    expect(parseEnvironment({ ...validBaseConfig, DOWNSTREAM_SCHEMA_REFRESH_MS: "60000" }).DOWNSTREAM_SCHEMA_REFRESH_MS).toBe(60_000);
  });

  it("should accept DATABASE_URL as fallback when NEON_DATABASE_URL is omitted", () => {
    const fallbackConfig = {
      DATABASE_URL: "postgresql://user:pass@ep-fallback.neon.tech/warden",
      REDIS_URL: "redis://localhost:6379",
      PINECONE_API_KEY: "test-pinecone-key",
      PINECONE_INDEX_NAME: "test-index"
    };

    const result = parseEnvironment(fallbackConfig);
    expect(result.DATABASE_URL).toBe(fallbackConfig.DATABASE_URL);
    expect(result.NEON_DATABASE_URL).toBe(fallbackConfig.DATABASE_URL);
  });

  it("should accept valid postgres:// alternative scheme", () => {
    const config = {
      ...validBaseConfig,
      NEON_DATABASE_URL: "postgres://user:pass@localhost:5432/warden"
    };

    const result = parseEnvironment(config);
    expect(result.NEON_DATABASE_URL).toBe(config.NEON_DATABASE_URL);
  });

  it("should accept rediss:// secure redis scheme", () => {
    const config = {
      ...validBaseConfig,
      REDIS_URL: "rediss://default:token@secure-host:6379"
    };

    const result = parseEnvironment(config);
    expect(result.REDIS_URL).toBe(config.REDIS_URL);
  });

  it("should coerce string port to integer", () => {
    const config = {
      ...validBaseConfig,
      PORT: "8080"
    };

    const result = parseEnvironment(config);
    expect(result.PORT).toBe(8080);
  });

  it("should reject invalid port numbers below range", () => {
    const config = {
      ...validBaseConfig,
      PORT: "0"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should reject negative port numbers", () => {
    const config = {
      ...validBaseConfig,
      PORT: "-50"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should reject port numbers exceeding 65535", () => {
    const config = {
      ...validBaseConfig,
      PORT: "70000"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should reject non-numeric port strings", () => {
    const config = {
      ...validBaseConfig,
      PORT: "not-a-number"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should reject invalid database url schemes", () => {
    const config = {
      ...validBaseConfig,
      NEON_DATABASE_URL: "mysql://user:pass@localhost:3306/db"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should reject invalid redis url schemes", () => {
    const config = {
      ...validBaseConfig,
      REDIS_URL: "http://localhost:6379"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should coerce configured distributed policy limits", () => {
    const result = parseEnvironment({
      ...validBaseConfig,
      AGENT_REQUESTS_PER_MINUTE: "60",
      DAILY_REFUND_CAP_USD: "2500.50"
    });
    expect(result.AGENT_REQUESTS_PER_MINUTE).toBe(60);
    expect(result.DAILY_REFUND_CAP_USD).toBe(2_500.5);
  });

  it("should reject non-positive distributed policy limits", () => {
    expect(safeParseEnvironment({ ...validBaseConfig, AGENT_REQUESTS_PER_MINUTE: "0" }).success).toBe(false);
    expect(safeParseEnvironment({ ...validBaseConfig, DAILY_REFUND_CAP_USD: "-1" }).success).toBe(false);
  });

  it("should accept exact dashboard HTTP origins and reject paths or malformed origins", () => {
    expect(parseEnvironment({ ...validBaseConfig, DASHBOARD_ORIGINS: "https://dashboard.example.com,http://localhost:5173" }).DASHBOARD_ORIGINS)
      .toBe("https://dashboard.example.com,http://localhost:5173");
    expect(safeParseEnvironment({ ...validBaseConfig, DASHBOARD_ORIGINS: "https://dashboard.example.com/app" }).success).toBe(false);
    expect(safeParseEnvironment({ ...validBaseConfig, DASHBOARD_ORIGINS: "not-an-origin" }).success).toBe(false);
  });

  it("should reject when both NEON_DATABASE_URL and DATABASE_URL are missing", () => {
    const config = {
      REDIS_URL: "redis://localhost:6379",
      PINECONE_API_KEY: "test-pinecone-key",
      PINECONE_INDEX_NAME: "test-index"
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });

  it("should reject empty string values for required fields", () => {
    const config = {
      ...validBaseConfig,
      PINECONE_API_KEY: ""
    };

    const result = safeParseEnvironment(config);
    expect(result.success).toBe(false);
  });
});
