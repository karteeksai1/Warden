import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema.js";

const { Pool } = pg;
const databasePools = new WeakMap<object, pg.Pool>();

export function createDatabaseClient(connectionString: string, options: { maxConnections?: number; connectionTimeoutMs?: number } = {}) {
  const pool = new Pool({
    connectionString,
    max: options.maxConnections ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
    idleTimeoutMillis: 30_000,
    ssl: connectionString.includes("sslmode=require") ? { rejectUnauthorized: true } : undefined
  });

  const database = drizzle(pool, { schema });
  databasePools.set(database, pool);
  return database;
}

export type DatabaseClient = ReturnType<typeof createDatabaseClient>;

export async function closeDatabaseClient(database: DatabaseClient): Promise<void> {
  const pool = databasePools.get(database);
  if (!pool) throw new Error("Database client was not created by createDatabaseClient");
  await pool.end();
}
export * from "./schema.js";
export { eq, and, or, inArray, desc } from "drizzle-orm";
