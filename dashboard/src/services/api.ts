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

function gatewayFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const operatorKey = typeof window === "undefined" ? null : window.sessionStorage.getItem(OPERATOR_KEY_STORAGE_KEY);
  const headers = new Headers(init.headers);
  if (operatorKey) headers.set("x-api-key", operatorKey);
  return fetch(input, { ...init, headers });
}

async function responseError(response: Response): Promise<Error> {
  const body = await response.json().catch(() => null) as { error?: string; message?: string } | null;
  return new Error(body?.error ?? body?.message ?? `Gateway request failed with HTTP ${response.status}`);
}

export const api = {
  getOperatorKey(): string {
    return typeof window === "undefined" ? "" : window.sessionStorage.getItem(OPERATOR_KEY_STORAGE_KEY) ?? "";
  },

  setOperatorKey(key: string): void {
    if (typeof window === "undefined") return;
    if (key.trim()) window.sessionStorage.setItem(OPERATOR_KEY_STORAGE_KEY, key.trim());
    else window.sessionStorage.removeItem(OPERATOR_KEY_STORAGE_KEY);
  },

  // Check if live backend gateway is online
  async checkGatewayHealth(): Promise<{ online: boolean; version?: string; toolsCount?: number }> {
    try {
      const res = await fetch("/health", { signal: AbortSignal.timeout(1500) });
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
      const res = await fetch("/api/traces", { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback
    }
    return [...localTraces];
  },

  // Add new synthetic trace (for live feed testing/simulation)
  async pushSimulatedTrace(trace: TraceRecord): Promise<void> {
    localTraces = [trace, ...localTraces];
  },

  // Approvals Queue
  async getApprovals(): Promise<ApprovalRecord[]> {
    const res = await gatewayFetch("/api/approvals", { signal: AbortSignal.timeout(5000) });
    if (!res.ok) throw await responseError(res);
    return await res.json();
  },

  async decideApproval(
    approvalId: string,
    decision: "approved" | "rejected"
  ): Promise<ApprovalRecord> {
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
      const res = await fetch("/api/servers", { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback
    }
    return [...localServers];
  },

  // Tools
  async getTools(): Promise<ToolItem[]> {
    try {
      const res = await fetch("/api/tools", { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback
    }
    return [...localTools];
  },

  async toggleQuarantine(toolId: string, quarantined: boolean): Promise<ToolItem> {
    if (!quarantined) throw new Error("The gateway does not currently support removing a tool from quarantine");
    const res = await gatewayFetch(`/api/tools/${encodeURIComponent(toolId)}/quarantine`, { method: "POST" });
    if (!res.ok) throw await responseError(res);
    return await res.json();
  },

  async approveToolSchemaHash(toolId: string): Promise<ToolItem> {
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
      const res = await fetch("/api/security-events", { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback
    }
    return [...localSecurityEvents];
  },

  // Analytics
  async getAnalytics(): Promise<AnalyticsSummary> {
    try {
      const res = await fetch("/api/analytics", { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback
    }
    return {
      ...localAnalytics,
      pendingApprovals: localApprovals.filter((a) => a.status === "pending").length
    };
  },

  // Session Replay
  async getSessionReplay(sessionId: string): Promise<SessionReplayData | null> {
    try {
      const res = await fetch(`/api/sessions/${sessionId}`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return await res.json();
      }
    } catch {
      // Fallback
    }
    return localSessions[sessionId] ?? null;
  },

  async getSessionIds(): Promise<string[]> {
    return Object.keys(localSessions);
  }
};
