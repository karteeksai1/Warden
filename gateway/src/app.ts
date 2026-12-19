import express, { Request, Response } from "express";
import crypto from "node:crypto";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { AuthService } from "./auth.js";
import { DownstreamManager } from "./downstream.js";
import { createGatewayMcpServer } from "./proxy.js";
import { SemanticToolRouter, computeCanonicalSchemaHash } from "./router.js";
import { SecurityScanner } from "./scanner.js";
import { TelemetryService, ApprovalStatus, PolicyDecision } from "./telemetry/index.js";
import { computeArgumentsHash } from "./telemetry/database.js";
import { RedisPolicyEnforcer } from "./policy/redis-policy.js";
import { deriveSecurityEvents } from "./telemetry/security-events.js";
import { deriveSessionReplay } from "./telemetry/session-replay.js";
import { AuditLog } from "./audit.js";
import { verifyRefundOwnership } from "./refund-integrity.js";

function boundedQueryInteger(value: unknown, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(0, Math.min(parsed, maximum));
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export function createGatewayApp(
  authService: AuthService,
  downstreamManager: DownstreamManager,
  router?: SemanticToolRouter,
  scanner?: SecurityScanner,
  telemetry?: TelemetryService,
  options: { maxMcpSessionsPerAgent?: number; policyEnforcer?: RedisPolicyEnforcer; allowedDashboardOrigins?: string[]; auditLog?: AuditLog } = {}
) {
  const app = express();
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    const requestId = crypto.randomUUID();
    (req as Request & { wardenRequestId?: string }).wardenRequestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    next();
  });
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  app.use(express.json({ limit: "1mb", strict: true }));
  const allowedDashboardOrigins = new Set(options.allowedDashboardOrigins ?? []);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && allowedDashboardOrigins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization,X-API-Key");
      if (req.method === "OPTIONS") {
        res.status(204).end();
        return;
      }
    } else if (req.method === "OPTIONS") {
      res.status(403).end();
      return;
    }
    next();
  });
  const activeTransports = new Map<string, { transport: SSEServerTransport; agentId: string }>();
  const authMiddleware = authService.createMiddleware();
  const operatorMiddleware = authService.createRoleMiddleware("operator", "admin");
  const telemetryService = telemetry ?? new TelemetryService();
  const auditLog = options.auditLog ?? new AuditLog();
  const recordAdminAction = async (req: Request, res: Response, action: string, targetType: string, targetId: string, details: Record<string, unknown> = {}) => {
    const actor = (req as Request & { agent?: { id: string; name: string } }).agent;
    if (!actor) throw new Error("Authenticated actor is required for audit events");
    const requestId = (req as Request & { wardenRequestId?: string }).wardenRequestId;
    try {
      await auditLog.record({
        actorAgentId: actor.id,
        actorName: actor.name,
        action,
        targetType,
        targetId,
        details,
        requestId
      });
      res.setHeader("X-Warden-Audit-Status", "recorded");
    } catch (error) {
      res.setHeader("X-Warden-Audit-Status", "unavailable");
      process.stderr.write(`Failed to record administrative audit event action=${action} target=${targetType}:${targetId} error=${error instanceof Error ? error.name : "unknown"}\n`);
    }
  };
  app.locals.shutdownMcpSessions = async () => {
    await Promise.allSettled(Array.from(activeTransports.values(), (session) => session.transport.close()));
  };

  app.get("/health", async (_req: Request, res: Response) => {
    const tools = downstreamManager.getAllTools();

    res.json({
      status: "healthy",
      gateway: "warden",
      version: "0.1.0",
      tools_count: tools.length
    });
  });

  app.get("/ready", async (_req: Request, res: Response) => {
    const [downstreamHealth, databaseReady, policyStoreReady, semanticRouterReady] = await Promise.all([
      downstreamManager.checkHealth(),
      authService.checkDatabaseHealth(),
      options.policyEnforcer ? options.policyEnforcer.checkHealth() : Promise.resolve(false),
      router ? router.checkHealth() : Promise.resolve(false)
    ]);
    const downstreamReady = Object.values(downstreamHealth).every((state) => state.status === "healthy");
    const ready = semanticRouterReady && databaseReady && policyStoreReady && downstreamReady;
    res.status(ready ? 200 : 503).json({
      status: ready ? "ready" : "not_ready",
      semantic_router: semanticRouterReady,
      database: databaseReady ? "healthy" : "unhealthy",
      policy_store: policyStoreReady ? "healthy" : "unhealthy",
      downstream: downstreamReady ? "healthy" : "degraded"
    });
  });

  app.get("/audit-events", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    const action = req.query.action === undefined ? undefined : String(req.query.action);
    if (action && action.length > 100) {
      res.status(400).json({ error: "Invalid audit action filter" });
      return;
    }
    try {
      const limit = boundedQueryInteger(req.query.limit, 50, 500);
      const offset = boundedQueryInteger(req.query.offset, 0, 100_000);
      res.json({ events: await auditLog.list({ action, limit, offset }) });
    } catch {
      res.status(500).json({ error: "Audit log unavailable" });
    }
  });

  app.get("/sse", authMiddleware, async (req: Request, res: Response) => {
    const agentId = (req as Request & { agent?: { id: string } }).agent?.id;
    if (!agentId) {
      res.status(401).end();
      return;
    }
    if (!options.policyEnforcer) {
      res.status(503).json({ error: "Redis policy service is required before MCP sessions can be opened" });
      return;
    }
    const maxSessions = options.maxMcpSessionsPerAgent ?? 10;
    const currentSessions = Array.from(activeTransports.values()).filter((session) => session.agentId === agentId).length;
    if (currentSessions >= maxSessions) {
      res.status(429).json({ error: "Concurrent MCP session limit reached" });
      return;
    }
    const transport = new SSEServerTransport("/message", res);
    const sessionId = transport.sessionId;
    activeTransports.set(sessionId, { transport, agentId });

    res.on("close", () => {
      activeTransports.delete(sessionId);
    });

    const agent = (req as Request & { agent?: { id: string; role?: "agent" | "operator" | "admin"; allowedTools?: string[] } }).agent;
    const mcpServer = createGatewayMcpServer(
      downstreamManager,
      router,
      scanner,
      telemetryService,
      { sessionId, agentId: agent?.id, role: agent?.role, allowedTools: agent?.allowedTools, policyEnforcer: options.policyEnforcer }
    );
    await mcpServer.connect(transport);
  });

  app.post("/message", authMiddleware, async (req: Request, res: Response) => {
    const sessionId = req.query.sessionId as string | undefined;

    if (!sessionId) {
      res.status(400).json({ error: "Missing sessionId query parameter" });
      return;
    }

    const activeSession = activeTransports.get(sessionId);

    if (!activeSession) {
      res.status(404).json({ error: `Session not found: ${sessionId}` });
      return;
    }

    const agentId = (req as Request & { agent?: { id: string } }).agent?.id;
    if (activeSession.agentId !== agentId) {
      res.status(403).json({ error: "Session belongs to another agent" });
      return;
    }

    await activeSession.transport.handlePostMessage(req, res);
  });

  app.get("/traces", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const limit = boundedQueryInteger(req.query.limit, 50, 500);
      const offset = boundedQueryInteger(req.query.offset, 0, 100_000);
      const sessionId = req.query.sessionId ? String(req.query.sessionId) : undefined;
      const agentId = req.query.agentId ? String(req.query.agentId) : undefined;
      const toolName = req.query.toolName ? String(req.query.toolName) : undefined;
      const policyDecision = req.query.policyDecision as PolicyDecision | undefined;
      if ((agentId && !isUuid(agentId)) || (policyDecision && !["allow", "deny", "require_approval"].includes(policyDecision)) ||
          (toolName && toolName.length > 200)) {
        res.status(400).json({ error: "Invalid trace filter" });
        return;
      }

      const traces = await telemetryService.listTraces({
        limit,
        offset,
        sessionId,
        agentId,
        toolName,
        policyDecision
      });
      res.json(traces);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/traces/stream", operatorMiddleware, (req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    if (typeof res.flushHeaders === "function") {
      res.flushHeaders();
    }

    res.write(`: stream_open\n\n`);

    const unsubscribe = telemetryService.subscribeToTraces((trace) => {
      res.write(`event: trace\ndata: ${JSON.stringify(trace)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(": heartbeat\n\n"), 20_000);

    req.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.get("/security-events", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const limit = boundedQueryInteger(req.query.limit, 250, 500);
      const offset = boundedQueryInteger(req.query.offset, 0, 100_000);
      const traces = await telemetryService.listTraces({ limit, offset });
      res.json(deriveSecurityEvents(traces));
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/traces/sse", operatorMiddleware, (_req: Request, res: Response) => {
    res.redirect("/traces/stream");
  });

  app.get("/traces/:id", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const trace = await telemetryService.getTraceById(id);
      if (!trace) {
        res.status(404).json({ error: `Trace not found: ${id}` });
        return;
      }
      res.json(trace);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/approvals", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const status = req.query.status as ApprovalStatus | undefined;
      const toolName = req.query.toolName ? String(req.query.toolName) : undefined;
      if ((status && !["pending", "approved", "rejected", "expired", "executing", "executed", "execution_failed"].includes(status)) ||
          (toolName && toolName.length > 200)) {
        res.status(400).json({ error: "Invalid approval filter" });
        return;
      }
      const limit = boundedQueryInteger(req.query.limit, 50, 500);
      const offset = boundedQueryInteger(req.query.offset, 0, 100_000);

      const approvals = await telemetryService.listApprovals({
        status,
        toolName,
        limit,
        offset
      });
      res.json(approvals);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/approvals/:id", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const approval = await telemetryService.getApprovalById(id);
      if (!approval) {
        res.status(404).json({ error: `Approval not found: ${id}` });
        return;
      }
      res.json(approval);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/approvals/:id/approve", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const operator = (req as Request & { agent?: { id: string; name: string } }).agent;
      const decidedBy = operator?.name ?? "admin";
      const pending = await telemetryService.getApprovalById(id);
      if (!pending) {
        res.status(404).json({ error: `Approval not found: ${id}` });
        return;
      }
      if (pending.status !== "pending") {
        res.status(409).json({ error: `Approval is already ${pending.status}` });
        return;
      }
      if (!router || !scanner) {
        res.status(503).json({ error: "Secure tool registry is required to execute an approval" });
        return;
      }
      if (!pending.requesterAgentId || !await authService.agentHasToolAccess(pending.requesterAgentId, pending.toolName)) {
        res.status(403).json({ error: "Requesting agent no longer has access to this tool" });
        return;
      }
      const registeredTool = await router.findToolByName(pending.toolName);
      const downstreamTool = downstreamManager.getTool(pending.toolName);
      if (!registeredTool || !downstreamTool || !router.isToolApprovedAndSafe(registeredTool)) {
        res.status(409).json({ error: "Tool is no longer approved for execution" });
        return;
      }
      const schemaVerdict = await scanner.verifyToolSchema(registeredTool.id, {
        name: downstreamTool.namespacedName,
        description: downstreamTool.description,
        inputSchema: downstreamTool.inputSchema
      });
      if (!schemaVerdict.safe) {
        res.status(409).json({ error: "Tool schema integrity verification failed" });
        return;
      }
      const inputVerdict = scanner.scanForInjection(pending.arguments);
      if (inputVerdict.hasInjection) {
        res.status(409).json({ error: "Approval arguments failed security scanning" });
        return;
      }
      if (pending.toolName === "refunds.issue_refund") {
        const ownership = await verifyRefundOwnership(downstreamManager, pending.arguments);
        if (ownership !== "verified") {
          res.status(ownership === "unavailable" ? 503 : 409).json({
            error: ownership === "mismatch"
              ? "Refund destination does not match the verified order account"
              : "Order ownership could not be verified"
          });
          return;
        }
      }
      if (computeArgumentsHash(pending.arguments) !== pending.argumentsHash) {
        res.status(409).json({ error: "Approval arguments failed integrity verification" });
        return;
      }
      if (pending.toolName === "refunds.issue_refund") {
        if (!options.policyEnforcer) {
          res.status(503).json({ error: "Policy service is unavailable. Approval was not executed." });
          return;
        }
        try {
          const quota = await options.policyEnforcer.reserveDailyRefund(Number(pending.arguments.amount), pending.id);
          if (!quota.allowed) {
            res.status(429).json({ error: "Shared daily refund limit would be exceeded" });
            return;
          }
        } catch {
          res.status(503).json({ error: "Policy service is unavailable. Approval was not executed." });
          return;
        }
      }
      const updated = await telemetryService.approve(id, String(decidedBy));
      if (!updated) {
        res.status(409).json({ error: "Approval expired or was decided concurrently" });
        return;
      }
      const executing = await telemetryService.markExecuting(id);
      if (!executing) {
        res.status(409).json({ error: "Approval could not enter execution state" });
        return;
      }
      await recordAdminAction(req, res, "approval.approved", "approval", id, { toolName: executing.toolName });
      try {
        await downstreamManager.callTool(executing.toolName, executing.arguments);
      } catch (error) {
        process.stderr.write(`Approved call outcome requires reconciliation for ${id}: ${error instanceof Error ? error.name : "unknown error"}\n`);
        await recordAdminAction(req, res, "approval.execution_uncertain", "approval", id, { toolName: executing.toolName });
        res.status(502).json({ status: "executing", approval_id: id, error: "Execution outcome is uncertain and requires operator reconciliation" });
        return;
      }
      const executed = await telemetryService.markExecuted(id);
      await recordAdminAction(req, res, "approval.executed", "approval", id, { toolName: executing.toolName });
      res.json(executed ?? executing);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/approvals/:id/deny", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id);
      const operator = (req as Request & { agent?: { name: string } }).agent;
      const decidedBy = operator?.name ?? "admin";
      const updated = await telemetryService.deny(id, String(decidedBy));
      if (!updated) {
        res.status(404).json({ error: `Approval not found: ${id}` });
        return;
      }
      await recordAdminAction(req, res, "approval.denied", "approval", id);
      res.json(updated);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/approvals/:id/reconcile", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    const outcome = req.body?.outcome;
    if (outcome !== "executed" && outcome !== "not_executed") {
      res.status(400).json({ error: "outcome must be 'executed' or 'not_executed'" });
      return;
    }
    try {
      const operator = (req as Request & { agent?: { name: string } }).agent;
      const updated = await telemetryService.reconcileExecution(String(req.params.id), outcome === "executed", operator?.name ?? "admin");
      if (!updated) {
        const current = await telemetryService.getApprovalById(String(req.params.id));
        res.status(current ? 409 : 404).json({ error: current ? `Approval must be executing to reconcile, current status is ${current.status}` : "Approval not found" });
        return;
      }
      await recordAdminAction(req, res, "approval.reconciled", "approval", String(req.params.id), { outcome });
      res.json(updated);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/servers", operatorMiddleware, async (_req: Request, res: Response) => {
    try {
      const health = await downstreamManager.checkHealth();
      const allTools = downstreamManager.getAllTools();
      const registered = downstreamManager.getServers();

      const serverList = registered.map((srv) => {
        const srvHealth = health[srv.name];
        const srvTools = allTools.filter((t) => t.serverName === srv.name);
        return {
          name: srv.name,
          transport: srv.transport,
          endpoint: srv.endpoint,
          status: srvHealth?.status ?? srv.status,
          latency_ms: srvHealth?.latencyMs,
          tools_count: srvTools.length,
          tools: srvTools.map((t) => t.namespacedName)
        };
      });

      res.json({
        servers: serverList,
        total_servers: serverList.length,
        total_tools: allTools.length
      });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/agents/:id/rotate-key", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    try {
      const apiKey = crypto.randomBytes(32).toString("base64url");
      const agent = await authService.rotateAgentKey(String(req.params.id), apiKey);
      if (!agent) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      await recordAdminAction(req, res, "agent.key_rotated", "agent", agent.id);
      res.json({ id: agent.id, name: agent.name, apiKey });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.patch("/agents/:id/access", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    const role = req.body?.role;
    const allowedTools = req.body?.allowedTools;
    if (!(["agent", "operator", "admin"] as unknown[]).includes(role) ||
        !Array.isArray(allowedTools) || allowedTools.length > 100 ||
        !allowedTools.every((pattern: unknown) => typeof pattern === "string" && pattern.length > 0 && pattern.length <= 128 && /^[A-Za-z0-9_.*-]+$/.test(pattern))) {
      res.status(400).json({ error: "Provide a valid role and up to 100 tool glob patterns" });
      return;
    }
    try {
      const agent = await authService.updateAgentAccess(String(req.params.id), { role, allowedTools });
      if (!agent) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      await recordAdminAction(req, res, "agent.access_changed", "agent", agent.id, { role: agent.role, allowedTools: agent.allowedTools });
      res.json({ id: agent.id, name: agent.name, role: agent.role, allowedTools: agent.allowedTools });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(message.includes("last active administrator") ? 409 : 500).json({ error: message });
    }
  });

  app.post("/agents/:id/revoke", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    try {
      const revoked = await authService.revokeAgent(String(req.params.id));
      if (!revoked) {
        res.status(404).json({ error: "Agent not found" });
        return;
      }
      await recordAdminAction(req, res, "agent.revoked", "agent", String(req.params.id));
      res.status(204).end();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      res.status(message.includes("last active administrator") ? 409 : 500).json({ error: message });
    }
  });

  app.get("/tools", operatorMiddleware, async (_req: Request, res: Response) => {
    if (!router) {
      res.status(503).json({ error: "Semantic tool registry is not configured" });
      return;
    }
    try {
      res.json({ tools: await router.listRegisteredTools() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/tools/:id/approve", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    if (!router) {
      res.status(503).json({ error: "Semantic tool registry is not configured" });
      return;
    }
    try {
      const id = String(req.params.id);
      const registered = await router.findToolById(id);
      if (!registered) {
        res.status(404).json({ error: "Tool not found" });
        return;
      }
      const downstreamTool = downstreamManager.getTool(registered.name);
      if (!downstreamTool) {
        res.status(409).json({ error: "Tool is not currently advertised by its downstream server" });
        return;
      }
      const currentHash = computeCanonicalSchemaHash({
        name: downstreamTool.namespacedName,
        description: downstreamTool.description,
        inputSchema: downstreamTool.inputSchema
      });
      if (currentHash !== registered.schemaHash) {
        await router.quarantineTool(id);
        res.status(409).json({ error: "Tool schema changed since synchronization and was quarantined" });
        return;
      }
      const descriptionVerdict = scanner
        ? await scanner.scanToolDescription(downstreamTool.description, downstreamTool.namespacedName)
        : { safe: false };
      if (!descriptionVerdict.safe) {
        await router.quarantineTool(id);
        res.status(409).json({ error: "Tool description failed security scanning and was quarantined" });
        return;
      }
      const tool = await router.approveTool(id, req.body?.is_core === true);
      if (!tool) {
        res.status(404).json({ error: "Tool not found" });
        return;
      }
      await recordAdminAction(req, res, "tool.approved", "tool", tool.id, { name: tool.name, isCore: tool.isCore });
      res.json(tool);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.post("/tools/:id/quarantine", authService.createRoleMiddleware("admin"), async (req: Request, res: Response) => {
    if (!router) {
      res.status(503).json({ error: "Semantic tool registry is not configured" });
      return;
    }
    try {
      const tool = await router.quarantineTool(String(req.params.id));
      if (!tool) {
        res.status(404).json({ error: "Tool not found" });
        return;
      }
      await recordAdminAction(req, res, "tool.quarantined", "tool", tool.id, { name: tool.name });
      res.json(tool);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/analytics", operatorMiddleware, async (_req: Request, res: Response) => {
    try {
      const summary = await telemetryService.getAnalytics();
      res.json(summary);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/sessions", operatorMiddleware, async (req: Request, res: Response) => {
    try {
      const limit = boundedQueryInteger(req.query.limit, 500, 500);
      const traces = await telemetryService.listTraces({ limit, offset: 0 });
      res.json({ sessionIds: Array.from(new Set(traces.map((trace) => trace.sessionId))) });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  app.get("/sessions/:sessionId", operatorMiddleware, async (req: Request, res: Response) => {
    const sessionId = String(req.params.sessionId);
    if (!sessionId || sessionId.length > 200) {
      res.status(400).json({ error: "Invalid session ID" });
      return;
    }
    try {
      const [traces, approvals] = await Promise.all([
        telemetryService.listTraces({ sessionId, limit: 500, offset: 0 }),
        telemetryService.listApprovals({ limit: 500, offset: 0 })
      ]);
      const replay = deriveSessionReplay(sessionId, traces, approvals);
      if (!replay) {
        res.status(404).json({ error: "Session not found" });
        return;
      }
      res.json(replay);
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : String(error) });
    }
  });

  return app;
}
