import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

const { Pool } = pg;

export function createDatabaseClient(connectionString: string, options: { maxConnections?: number; connectionTimeoutMs?: number } = {}) {
  const pool = new Pool({
    connectionString,
    max: options.maxConnections ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
    idleTimeoutMillis: 30_000,
    ssl: connectionString.includes("sslmode=require") ? { rejectUnauthorized: true } : undefined
  });

  return drizzle(pool, { schema });
}

export type DatabaseClient = ReturnType<typeof createDatabaseClient>;

export async function closeDatabaseClient(database: DatabaseClient): Promise<void> {
  await database.$client.end();
}
export * from "./schema.js";
export { eq, and, or, inArray } from "drizzle-orm";
