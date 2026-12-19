import dotenv from "dotenv";
import { Pinecone } from "@pinecone-database/pinecone";
import { parseEnvironment, createDatabaseClient, closeDatabaseClient } from "@warden/shared";
import { AuthService } from "./auth.js";
import { DownstreamManager } from "./downstream.js";
import { createGatewayApp } from "./app.js";
import { SecurityScanner } from "./scanner.js";
import { TelemetryService } from "./telemetry/index.js";
import { RedisPolicyEnforcer } from "./policy/redis-policy.js";
import { AuditLog } from "./audit.js";
import { PineconeClientLike } from "./router.js";
import { DrizzleRegistryServerStore, initializeSemanticToolRegistry, refreshAndSynchronizeDownstreamRegistry, scheduleDownstreamRegistryRefresh } from "./registry-sync.js";

dotenv.config();

export * from "./types.js";
export * from "./auth.js";
export * from "./downstream.js";
export * from "./proxy.js";
export * from "./app.js";
export * from "./router.js";
export * from "./scanner.js";
export * from "./telemetry/index.js";
export * from "./policy/redis-policy.js";
export * from "./audit.js";
export * from "./registry-sync.js";
export * from "./refund-integrity.js";
export * from "./argument-validation.js";
export * from "./telemetry/security-events.js";
export * from "./telemetry/session-replay.js";

async function bootstrap() {
  const env = parseEnvironment(process.env);
  const dbClient = createDatabaseClient(env.DATABASE_URL);
  const redisPolicy = new RedisPolicyEnforcer(RedisPolicyEnforcer.createClient(env.REDIS_URL), {
    requestsPerMinute: env.AGENT_REQUESTS_PER_MINUTE,
    dailyRefundLimitCents: Math.round(env.DAILY_REFUND_CAP_USD * 100)
  });
  const authService = new AuthService(dbClient);
  const downstreamManager = new DownstreamManager(
    env.DOWNSTREAM_TIMEOUT_MS,
    env.DOWNSTREAM_CIRCUIT_FAILURE_THRESHOLD,
    env.DOWNSTREAM_CIRCUIT_COOLDOWN_MS,
    env.DOWNSTREAM_MAX_CONCURRENT_CALLS
  );

  downstreamManager.registerServer({
    name: "orders",
    transport: "http",
    endpoint: process.env.ORDERS_URL || "http://localhost:4001/sse"
  });

  downstreamManager.registerServer({
    name: "refunds",
    transport: "http",
    endpoint: process.env.REFUNDS_URL || "http://localhost:4002/sse"
  });

  downstreamManager.registerServer({
    name: "kb",
    transport: "http",
    endpoint: process.env.KB_URL || "http://localhost:4003/sse"
  });

  downstreamManager.registerServer({
    name: "email",
    transport: "http",
    endpoint: process.env.EMAIL_URL || "http://localhost:4004/sse"
  });

  await Promise.all(Array.from(["orders", "refunds", "kb", "email"], async (name) => {
    try {
      await downstreamManager.connectServer(name);
    } catch (error) {
      process.stderr.write(`Downstream ${name} unavailable at startup: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }));

  const pinecone = new Pinecone({ apiKey: env.PINECONE_API_KEY }) as unknown as PineconeClientLike;
  const scanner = new SecurityScanner(dbClient);
  const { router, sync: registrySync } = await initializeSemanticToolRegistry({
    pinecone,
    indexName: env.PINECONE_INDEX_NAME,
    cloud: env.PINECONE_CLOUD,
    region: env.PINECONE_REGION,
    database: dbClient,
    downstream: downstreamManager,
    scanner,
    serverStore: new DrizzleRegistryServerStore(dbClient)
  });
  process.stdout.write(`Synchronized ${registrySync.toolsSynchronized} downstream tools, quarantined ${registrySync.toolsQuarantined}\n`);

  const telemetryService = new TelemetryService(dbClient);
  const auditLog = new AuditLog(dbClient);
  const app = createGatewayApp(
    authService,
    downstreamManager,
    router,
    scanner,
    telemetryService,
    {
      maxMcpSessionsPerAgent: env.MAX_MCP_SESSIONS_PER_AGENT,
      policyEnforcer: redisPolicy,
      allowedDashboardOrigins: env.DASHBOARD_ORIGINS.split(",").map((origin) => origin.trim()).filter(Boolean),
      auditLog
    }
  );
  const registryRefresh = scheduleDownstreamRegistryRefresh(env.DOWNSTREAM_SCHEMA_REFRESH_MS, () =>
    refreshAndSynchronizeDownstreamRegistry(
      downstreamManager,
      router,
      scanner,
      new DrizzleRegistryServerStore(dbClient)
    )
  );

  const httpServer = app.listen(env.PORT, () => {
    process.stdout.write(`Warden MCP Gateway running on port ${env.PORT}\n`);
  });

  const shutdown = (signal: string) => {
    process.stdout.write(`Received ${signal}, shutting down gateway\n`);
    const forceExit = setTimeout(() => {
      httpServer.closeAllConnections();
      process.exit(1);
    }, 10_000);
    forceExit.unref();
    const closeSessions = app.locals.shutdownMcpSessions as () => Promise<void>;
    void Promise.allSettled([registryRefresh.close(), closeSessions()]).then((results) => {
      for (const result of results) {
        if (result.status === "rejected") {
          process.stderr.write(`Failed during gateway shutdown: ${result.reason instanceof Error ? result.reason.name : "unknown"}\n`);
        }
      }
      httpServer.close(() => {
        void Promise.allSettled([downstreamManager.disconnectAll(), telemetryService.flush(), redisPolicy.close()])
          .then(() => closeDatabaseClient(dbClient))
          .finally(() => {
            clearTimeout(forceExit);
            process.exit(0);
          });
      });
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (process.env.NODE_ENV !== "test" && process.argv[1]?.endsWith("index.ts")) {
  bootstrap().catch((error) => {
    process.stderr.write(`Gateway bootstrap error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
