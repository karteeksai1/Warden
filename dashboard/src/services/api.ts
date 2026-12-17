/// <reference types="vite/client" />

import {
  MOCK_ANALYTICS,
  MOCK_APPROVALS,
  MOCK_SECURITY_EVENTS,
  MOCK_SERVERS,
  MOCK_SESSION_REPLAYS,
  MOCK_TOOLS,
  MOCK_TRACES
} from "./mockData.js";
import type {
  AnalyticsSummary,
  ApprovalRecord,
  SecurityEvent,
  ServerRecord,
  SessionReplayData,
  ToolItem,
  TraceRecord
} from "../types.js";

// In-memory mutable state initialized from mock data
let localTraces: TraceRecord[] = [...MOCK_TRACES];
let localApprovals: ApprovalRecord[] = [...MOCK_APPROVALS];
let localServers: ServerRecord[] = [...MOCK_SERVERS];
let localTools: ToolItem[] = [...MOCK_TOOLS];
let localSecurityEvents: SecurityEvent[] = [...MOCK_SECURITY_EVENTS];
const localAnalytics: AnalyticsSummary = { ...MOCK_ANALYTICS };
const localSessions: Record<string, SessionReplayData> = { ...MOCK_SESSION_REPLAYS };
const OPERATOR_KEY_STORAGE_KEY = "warden.operatorApiKey";
const DEMO_MODE = import.meta.env.VITE_WARDEN_DEMO_MODE === "true";
const GATEWAY_API_BASE_URL = import.meta.env.VITE_WARDEN_API_BASE_URL?.replace(/\/$/, "");

function gatewayUrl(input: RequestInfo | URL): RequestInfo | URL {
  if (!GATEWAY_API_BASE_URL || typeof input !== "string") return input;
  const path = input.replace(/^\/api(?=\/|$)/, "");
  return new URL(path, GATEWAY_API_BASE_URL).toString();
}

function gatewayFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  let operatorKey: string | null = null;
  try {
    operatorKey = typeof window === "undefined" ? null : window.sessionStorage.getItem(OPERATOR_KEY_STORAGE_KEY);
  } catch {
    // The request proceeds unauthenticated and the gateway rejects protected routes.
  }
  const headers = new Headers(init.headers);
  if (operatorKey) headers.set("x-api-key", operatorKey);
  return fetch(gatewayUrl(input), { ...init, headers });
}

async function responseError(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  return new Error(body?.error ?? body?.message ?? `Gateway request failed with HTTP ${response.status}`);
}

export const api = {
  isDemoMode(): boolean {
    return DEMO_MODE;
  },

  getOperatorKey(): string {
    try {
      return typeof window === "undefined" ? "" : window.sessionStorage.getItem(OPERATOR_KEY_STORAGE_KEY) ?? "";
    } catch {
      return "";
    }
  },

  setOperatorKey(key: string): void {
    if (typeof window === "undefined") return;
    try {
      if (key.trim()) window.sessionStorage.setItem(OPERATOR_KEY_STORAGE_KEY, key.trim());
      else window.sessionStorage.removeItem(OPERATOR_KEY_STORAGE_KEY);
    } catch {
      throw new Error("This browser does not allow session storage. The operator key was not saved.");
    }
  },

  // Check if live backend gateway is online
  async checkGatewayHealth(): Promise<{ online: boolean; version?: string; toolsCount?: number }> {
    try {
      const res = await fetch(gatewayUrl("/health"), { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const data = await res.json();
        return { online: true, version: data.version, toolsCount: data.tools_count };
      }
    } catch {
      // Fallback
    }
    return { online: false };
  },

  // Traces / Live Feed
  async getTraces(): Promise<TraceRecord[]> {
    try {
      const res = await gatewayFetch("/api/traces", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      const traces = await res.json() as TraceRecord[];
      return traces.map((trace) => ({ ...trace, agentName: trace.agentName || trace.agentId || "Unknown agent" }));
    } catch (error) {
      if (!DEMO_MODE) throw error;
    }
    return [...localTraces];
  },

  // Add new synthetic trace (for live feed testing/simulation)
  async pushSimulatedTrace(trace: TraceRecord): Promise<void> {
    if (!DEMO_MODE) throw new Error("Simulated traces are available only in dashboard demo mode");
    localTraces = [trace, ...localTraces];
  },

  // Approvals Queue
  async getApprovals(): Promise<ApprovalRecord[]> {
    try {
      const res = await gatewayFetch("/api/approvals", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      return await res.json();
    } catch (error) {
      if (!DEMO_MODE) throw error;
      return [...localApprovals];
    }
  },

  async decideApproval(
    approvalId: string,
    decision: "approved" | "rejected"
  ): Promise<ApprovalRecord> {
    if (DEMO_MODE) throw new Error("Approval decisions are disabled while dashboard demo mode is active");
    const action = decision === "approved" ? "approve" : "deny";
    const res = await gatewayFetch(`/api/approvals/${encodeURIComponent(approvalId)}/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }
    });
    if (!res.ok) throw await responseError(res);
    return await res.json();
  },

  async reconcileApprovalExecution(
    approvalId: string,
    outcome: "executed" | "not_executed"
  ): Promise<ApprovalRecord> {
    if (DEMO_MODE) throw new Error("Approval reconciliation is disabled while dashboard demo mode is active");
    const res = await gatewayFetch(`/api/approvals/${encodeURIComponent(approvalId)}/reconcile`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ outcome })
    });
    if (!res.ok) throw await responseError(res);
    return await res.json();
  },

  // Servers
  async getServers(): Promise<ServerRecord[]> {
    try {
      const res = await gatewayFetch("/api/servers", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      const body = await res.json() as { servers?: Array<Record<string, unknown>> };
      if (!Array.isArray(body.servers)) throw new Error("Gateway returned an invalid server list");
      return body.servers.map((server) => ({
        id: String(server.name),
        name: String(server.name),
        transport: server.transport === "stdio" ? "stdio" : "http",
        endpoint: String(server.endpoint ?? ""),
        status: server.status === "healthy" || server.status === "disabled" ? server.status : "unhealthy",
        toolCount: Number(server.tools_count ?? 0),
        latencyMs: Number(server.latency_ms ?? 0),
        lastHealthCheckAt: new Date().toISOString()
      }));
    } catch (error) {
      if (!DEMO_MODE) throw error;
    }
    return [...localServers];
  },

  // Tools
  async getTools(): Promise<ToolItem[]> {
    try {
      const res = await gatewayFetch("/api/tools", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      const body = await res.json() as { tools?: Array<Record<string, unknown>> };
      if (!Array.isArray(body.tools)) throw new Error("Gateway returned an invalid tool list");
      return body.tools.map((tool) => {
        const name = String(tool.name);
        const schemaHash = String(tool.schemaHash ?? tool.schema_hash ?? "");
        const approvedHash = typeof tool.approvedHash === "string" ? tool.approvedHash : null;
        return {
          id: String(tool.id),
          serverId: String(tool.serverId ?? tool.server_id ?? name.split(".")[0]),
          serverName: String(tool.serverName ?? name.split(".")[0]),
          name,
          description: String(tool.description ?? ""),
          inputSchema: tool.inputSchema as ToolItem["inputSchema"],
          schemaHash,
          approvedHash,
          hashStatus: approvedHash === null ? "unapproved" : approvedHash === schemaHash ? "verified" : "mismatched",
          quarantined: tool.quarantined === true,
          isCore: tool.isCore === true,
          createdAt: String(tool.createdAt ?? new Date().toISOString()),
          updatedAt: String(tool.updatedAt ?? new Date().toISOString())
        };
      });
    } catch (error) {
      if (!DEMO_MODE) throw error;
    }
    return [...localTools];
  },

  async toggleQuarantine(toolId: string, quarantined: boolean): Promise<ToolItem> {
    if (DEMO_MODE) throw new Error("Gateway mutations are disabled while dashboard demo mode is active");
    if (!quarantined) throw new Error("The gateway does not currently support removing a tool from quarantine");
    const res = await gatewayFetch(`/api/tools/${encodeURIComponent(toolId)}/quarantine`, { method: "POST" });
    if (!res.ok) throw await responseError(res);
    return await res.json();
  },

  async approveToolSchemaHash(toolId: string): Promise<ToolItem> {
    if (DEMO_MODE) throw new Error("Gateway mutations are disabled while dashboard demo mode is active");
    const res = await gatewayFetch(`/api/tools/${encodeURIComponent(toolId)}/approve`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ is_core: false })
    });
    if (!res.ok) throw await responseError(res);
    return await res.json();
  },

  // Security Events
  async getSecurityEvents(): Promise<SecurityEvent[]> {
    try {
      const res = await gatewayFetch("/api/security-events", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      return await res.json();
    } catch (error) {
      if (!DEMO_MODE) throw error;
    }
    return [...localSecurityEvents];
  },

  // Analytics
  async getAnalytics(): Promise<AnalyticsSummary> {
    try {
      const res = await gatewayFetch("/api/analytics", { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      const summary = await res.json() as {
        totalCalls: number;
        totalErrors: number;
        errorRate: number;
        latency: { p50: number; p95: number };
        policyDecisions: { allow: number; deny: number; require_approval: number };
        topTools: Array<{ toolName: string; calls: number; avgLatencyMs: number }>;
      };
      return {
        source: "live",
        totalRequests: summary.totalCalls,
        totalErrors: summary.totalErrors,
        errorRate: summary.errorRate,
        callLatencyP50Ms: summary.latency.p50,
        callLatencyP95Ms: summary.latency.p95,
        blockedAttacks: summary.policyDecisions.deny,
        falsePositives: 0,
        pendingApprovals: summary.policyDecisions.require_approval,
        avgTokenReductionPercent: 0,
        p50RouterLatencyMs: summary.latency.p50,
        p95RouterLatencyMs: summary.latency.p95,
        tokenReductionBySize: [],
        routerLatencyBySize: [],
        policyDecisionsBreakdown: summary.policyDecisions,
        topTools: summary.topTools.map((tool) => ({
          name: tool.toolName,
          calls: tool.calls,
          avgLatencyMs: tool.avgLatencyMs
        }))
      };
    } catch (error) {
      if (!DEMO_MODE) throw error;
    }
    return {
      ...localAnalytics,
      pendingApprovals: localApprovals.filter((a) => a.status === "pending").length
    };
  },

  // Session Replay
  async getSessionReplay(sessionId: string): Promise<SessionReplayData | null> {
    try {
      const res = await gatewayFetch(`/api/sessions/${encodeURIComponent(sessionId)}`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw await responseError(res);
      return await res.json();
    } catch (error) {
      if (!DEMO_MODE) throw error;
    }
    return localSessions[sessionId] ?? null;
  },

  async getSessionIds(): Promise<string[]> {
    if (DEMO_MODE) return Object.keys(localSessions);
    const res = await gatewayFetch("/api/sessions", { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw await responseError(res);
    const body = await res.json() as { sessionIds?: unknown };
    if (!Array.isArray(body.sessionIds)) throw new Error("Gateway returned an invalid session list");
    return body.sessionIds.filter((id): id is string => typeof id === "string");
  }
};
