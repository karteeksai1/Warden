import { TraceRecord } from "./types.js";

export type DerivedSecurityEvent = {
  id: string;
  timestamp: Date;
  type: "prompt_injection" | "rug_pull" | "pii_redaction";
  severity: "CRITICAL" | "HIGH" | "LOW";
  targetTool: string;
  agentName: string;
  sessionId: string;
  summary: string;
  payloadSnippet: string;
  actionTaken: "blocked" | "redacted" | "quarantined" | "alerted";
  details: { matchedPatterns?: string[]; redactedFields?: string[] };
};

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function deriveSecurityEvents(traces: TraceRecord[]): DerivedSecurityEvent[] {
  const events: DerivedSecurityEvent[] = [];
  for (const trace of traces) {
    const verdict = asRecord(trace.scannerVerdict);
    const reason = typeof verdict.reason === "string" ? verdict.reason :
      typeof verdict.injectionReason === "string" ? verdict.injectionReason : "Security scanner flagged this call";
    const patterns = stringArray(verdict.flags).concat(stringArray(verdict.injectionFlags));

    if (verdict.hasInjection === true) {
      events.push({
        id: `${trace.id}:prompt_injection`,
        timestamp: trace.createdAt,
        type: "prompt_injection",
        severity: "HIGH",
        targetTool: trace.toolName,
        agentName: trace.agentId ?? "unknown agent",
        sessionId: trace.sessionId,
        summary: "Prompt injection pattern detected by the security scanner",
        payloadSnippet: reason.slice(0, 300),
        actionTaken: trace.policyDecision === "deny" ? "blocked" : "alerted",
        details: patterns.length ? { matchedPatterns: Array.from(new Set(patterns)) } : {}
      });
    }

    if (verdict.safe === false && /schema|rug.?pull|not been approved/i.test(reason)) {
      events.push({
        id: `${trace.id}:rug_pull`,
        timestamp: trace.createdAt,
        type: "rug_pull",
        severity: "CRITICAL",
        targetTool: trace.toolName,
        agentName: trace.agentId ?? "unknown agent",
        sessionId: trace.sessionId,
        summary: "Tool schema integrity check failed",
        payloadSnippet: reason.slice(0, 300),
        actionTaken: trace.policyDecision === "deny" ? "quarantined" : "alerted",
        details: patterns.length ? { matchedPatterns: Array.from(new Set(patterns)) } : {}
      });
    }

    const redactionCount = Number(verdict.redactionCount ?? 0);
    if (Number.isFinite(redactionCount) && redactionCount > 0) {
      const redactionDetails = asRecord(verdict.redactionDetails);
      const redactedFields = Object.entries(redactionDetails)
        .filter(([, count]) => typeof count === "number" && count > 0)
        .map(([field]) => field);
      events.push({
        id: `${trace.id}:pii_redaction`,
        timestamp: trace.createdAt,
        type: "pii_redaction",
        severity: "LOW",
        targetTool: trace.toolName,
        agentName: trace.agentId ?? "unknown agent",
        sessionId: trace.sessionId,
        summary: `${redactionCount} sensitive value${redactionCount === 1 ? "" : "s"} redacted`,
        payloadSnippet: "Sensitive values are omitted from the event record",
        actionTaken: "redacted",
        details: redactedFields.length ? { redactedFields } : {}
      });
    }
  }
  return events;
}
