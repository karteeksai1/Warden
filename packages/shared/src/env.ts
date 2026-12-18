import { z } from "zod";

const postgresUrlValidation = z.string().min(1).refine(
  (value) => value.startsWith("postgres://") || value.startsWith("postgresql://"),
  { message: "Must be a valid PostgreSQL connection string" }
);

export const environmentSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  MAX_MCP_SESSIONS_PER_AGENT: z.coerce.number().int().min(1).max(500).default(10),
  AGENT_REQUESTS_PER_MINUTE: z.coerce.number().int().min(1).max(100_000).default(30),
  DAILY_REFUND_CAP_USD: z.coerce.number().positive().max(1_000_000).default(1_000),
  DASHBOARD_ORIGINS: z.string().default("").refine((value) => value.split(",").every((origin) => {
    if (!origin.trim()) return true;
    try {
      const parsed = new URL(origin.trim());
      return parsed.origin === origin.trim() && (parsed.protocol === "https:" || parsed.protocol === "http:");
    } catch {
      return false;
    }
  }), { message: "DASHBOARD_ORIGINS must be a comma-separated list of exact HTTP(S) origins" }),
  DOWNSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).max(120_000).default(10_000),
  DOWNSTREAM_CIRCUIT_FAILURE_THRESHOLD: z.coerce.number().int().min(1).max(100).default(5),
  DOWNSTREAM_CIRCUIT_COOLDOWN_MS: z.coerce.number().int().min(100).max(600_000).default(30_000),
  DOWNSTREAM_MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).max(10_000).default(50),
  DOWNSTREAM_SCHEMA_REFRESH_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(30_000),
  NEON_DATABASE_URL: postgresUrlValidation.optional(),
  DATABASE_URL: postgresUrlValidation.optional(),
  REDIS_URL: z.string().min(1).refine(
    (value) => value.startsWith("redis://") || value.startsWith("rediss://"),
    { message: "REDIS_URL must be a valid Redis connection string" }
  ),
  PINECONE_API_KEY: z.string().min(1, "PINECONE_API_KEY is required"),
  PINECONE_INDEX_NAME: z.string().min(1, "PINECONE_INDEX_NAME is required"),
  PINECONE_CLOUD: z.enum(["aws", "gcp", "azure"]).default("aws"),
  PINECONE_REGION: z.string().min(1).default("us-east-1")
}).superRefine((data, context) => {
  const databaseUrl = data.NEON_DATABASE_URL || data.DATABASE_URL;
  if (!databaseUrl) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["NEON_DATABASE_URL"],
      message: "Either NEON_DATABASE_URL or DATABASE_URL must be provided"
    });
  }
}).transform((data) => {
  const databaseUrl = (data.NEON_DATABASE_URL || data.DATABASE_URL)!;
  return {
    ...data,
    DATABASE_URL: databaseUrl,
    NEON_DATABASE_URL: databaseUrl
  };
});

export type Environment = z.infer<typeof environmentSchema>;

export function parseEnvironment(rawEnvironment: Record<string, string | undefined>): Environment {
  return environmentSchema.parse(rawEnvironment);
}

export function safeParseEnvironment(rawEnvironment: Record<string, string | undefined>) {
  return environmentSchema.safeParse(rawEnvironment);
}
