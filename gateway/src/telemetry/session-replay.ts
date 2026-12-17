import { ApprovalRecord, TraceRecord } from "./types.js";

export type DerivedReplayStep = {
  stepNumber: number;
  timestamp: string;
  title: string;
  stage: "user_query" | "semantic_routing" | "policy_check" | "security_scan" | "downstream_execution" | "sanitization" | "response";
  details: string;
  meta: Record<string, unknown>;
  latencyMs: number;
  status: "success" | "warning" | "error" | "pending";
};

export type DerivedSessionReplay = {
  sessionId: string;
  agentName: string;
  startedAt: string;
  totalDurationMs: number;
  customerPrompt: string;
  status: "completed" | "paused_for_approval" | "blocked";
  steps: DerivedReplayStep[];
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

export function deriveSessionReplay(
  sessionId: string,
  traces: TraceRecord[],
  approvals: ApprovalRecord[] = []
): DerivedSessionReplay | null {
  if (!traces.length) return null;
  const ordered = [...traces].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const approvalsByTrace = new Map(approvals.filter((approval) => approval.traceId).map((approval) => [approval.traceId!, approval]));
  const steps: DerivedReplayStep[] = [];

  for (const trace of ordered) {
    const verdict = record(trace.scannerVerdict);
    const result = record(trace.result);
    const injectionFlags = strings(verdict.flags).concat(strings(verdict.injectionFlags));
    const isSearch = trace.toolName === "gateway.search_tools";
    let stage: DerivedReplayStep["stage"] = isSearch ? "semantic_routing" : "downstream_execution";
    let title = isSearch ? "Semantic tool search" : `Tool call ${trace.toolName}`;
    let details = `Gateway recorded a ${trace.policyDecision} decision for ${trace.toolName}.`;
    let status: DerivedReplayStep["status"] = trace.policyDecision === "deny" ? "error" : "success";

    if (trace.policyDecision === "require_approval") {
      stage = "policy_check";
      title = "Human approval required";
      details = `The policy engine paused ${trace.toolName} for human review.`;
      status = "pending";
    } else if (verdict.hasInjection === true || verdict.safe === false) {
      stage = "security_scan";
      title = "Security scan denied the call";
      details = "The security scanner blocked this call. Stored payload content is redacted.";
      status = "error";
    }

    steps.push({
      stepNumber: steps.length + 1,
      timestamp: trace.createdAt.toISOString(),
      title,
      stage,
      details,
      meta: {
        toolName: trace.toolName,
        policyDecision: trace.policyDecision,
        scannerFlags: Array.from(new Set(injectionFlags)),
        redactionCount: Number(verdict.redactionCount ?? 0),
        resultStatus: typeof result.status === "string" ? result.status : undefined,
        resultIsError: result.isError === true || typeof result.error === "string"
      },
      latencyMs: trace.latencyMs,
      status
    });

    const approval = approvalsByTrace.get(trace.id);
    if (approval) {
      const approvalStatus = approval.status;
      const approvalStageStatus: DerivedReplayStep["status"] = approvalStatus === "pending" || approvalStatus === "executing"
        ? "pending"
        : approvalStatus === "rejected" || approvalStatus === "expired" || approvalStatus === "execution_failed"
        ? "error"
        : "success";
      steps.push({
        stepNumber: steps.length + 1,
        timestamp: (approval.reconciledAt ?? approval.decidedAt ?? approval.createdAt).toISOString(),
        title: `Approval ${approvalStatus}`,
        stage: "policy_check",
        details: `Approval state was recorded as ${approvalStatus}.`,
        meta: {
          approvalId: approval.id,
          status: approvalStatus,
          decidedBy: approval.decidedBy ?? null,
          reconciledBy: approval.reconciledBy ?? null
        },
        latencyMs: 0,
        status: approvalStageStatus
      });
    }
  }

  const first = ordered[0]!;
  const last = ordered[ordered.length - 1]!;
  const matchingApprovals = approvals.filter((approval) => approval.traceId && ordered.some((trace) => trace.id === approval.traceId));
  const hasPendingApproval = matchingApprovals.some((approval) => approval.status === "pending" || approval.status === "executing");
  const hasFailedApproval = matchingApprovals.some((approval) => approval.status === "execution_failed" || approval.status === "rejected" || approval.status === "expired");
  const status: DerivedSessionReplay["status"] = hasPendingApproval
    ? "paused_for_approval"
    : hasFailedApproval || last.policyDecision === "deny"
    ? "blocked"
    : "completed";

  return {
    sessionId,
    agentName: first.agentId ? `Agent ${first.agentId}` : "Unknown agent",
    startedAt: first.createdAt.toISOString(),
    totalDurationMs: Math.max(0, last.createdAt.getTime() - first.createdAt.getTime()),
    customerPrompt: "Raw prompts are not retained in gateway telemetry.",
    status,
    steps
  };
}
