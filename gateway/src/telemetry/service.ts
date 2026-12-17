import crypto from "node:crypto";
import {
  TraceRecord,
  NewTraceInput,
  ApprovalRecord,
  NewApprovalInput,
  TraceFilter,
  ApprovalFilter,
  AnalyticsSummary,
  TraceSubscriber
} from "./types.js";
import { estimateTokens } from "./estimator.js";
import {
  TelemetryDatabase,
  InMemoryTelemetryDatabase,
  DrizzleTelemetryDatabase,
  computeArgumentsHash
} from "./database.js";
import { DatabaseClient } from "@warden/shared";
import { redactData } from "../scanner/redaction.js";

export class TelemetryService {
  private readonly db: TelemetryDatabase;
  private readonly subscribers: Set<TraceSubscriber> = new Set();
  private readonly pendingWrites: Set<Promise<void>> = new Set();

  constructor(databaseInput?: TelemetryDatabase | DatabaseClient) {
    if (!databaseInput) {
      this.db = new InMemoryTelemetryDatabase();
    } else if ("insertTrace" in databaseInput && typeof databaseInput.insertTrace === "function") {
      this.db = databaseInput as TelemetryDatabase;
    } else {
      this.db = new DrizzleTelemetryDatabase(databaseInput as DatabaseClient);
    }
  }

  recordTraceAsync(input: NewTraceInput): void {
    const traceId = input.id ?? crypto.randomUUID();
    const tokensIn = input.tokensIn ?? estimateTokens(input.arguments);
    const tokensOut = input.tokensOut ?? estimateTokens(input.result);

    const record: TraceRecord = {
      id: traceId,
      sessionId: input.sessionId,
      agentId: input.agentId,
      toolId: input.toolId,
      toolName: input.toolName,
      arguments: redactData(input.arguments).redactedContent as Record<string, unknown>,
      result: redactData(input.result).redactedContent,
      policyDecision: input.policyDecision,
      scannerVerdict: input.scannerVerdict,
      latencyMs: input.latencyMs,
      tokensIn,
      tokensOut,
      createdAt: input.createdAt ?? new Date()
    };

    setImmediate(() => this.trackWrite(this.executeAsyncWrite(record)));
  }

  private trackWrite(write: Promise<void>): void {
    this.pendingWrites.add(write);
    void write.finally(() => this.pendingWrites.delete(write));
  }

  async recordTrace(input: NewTraceInput): Promise<TraceRecord> {
    const id = input.id ?? crypto.randomUUID();
    const record: TraceRecord = {
      id,
      sessionId: input.sessionId,
      agentId: input.agentId,
      toolId: input.toolId,
      toolName: input.toolName,
      arguments: redactData(input.arguments).redactedContent as Record<string, unknown>,
      result: redactData(input.result).redactedContent,
      policyDecision: input.policyDecision,
      scannerVerdict: input.scannerVerdict,
      latencyMs: input.latencyMs,
      tokensIn: input.tokensIn ?? estimateTokens(input.arguments),
      tokensOut: input.tokensOut ?? estimateTokens(input.result),
      createdAt: input.createdAt ?? new Date()
    };
    await this.db.insertTrace(record);
    this.notifySubscribers(record);
    return record;
  }

  private async executeAsyncWrite(record: TraceRecord): Promise<void> {
    try {
      await this.db.insertTrace(record);
      this.notifySubscribers(record);
    } catch (err) {
      const safeError = redactData(err instanceof Error ? err.message : String(err)).redactedContent;
      process.stderr.write(
        `Failed to record telemetry trace asynchronously: ${String(safeError)}\n`
      );
    }
  }

  subscribeToTraces(listener: TraceSubscriber): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  private notifySubscribers(trace: TraceRecord): void {
    for (const listener of this.subscribers) {
      try {
        listener(trace);
      } catch (err) {
        process.stderr.write(
          `Error in trace subscriber notification: ${err instanceof Error ? err.message : String(err)}\n`
        );
      }
    }
  }

  async listTraces(filter?: TraceFilter): Promise<TraceRecord[]> {
    return this.db.listTraces(filter);
  }

  async getTraceById(id: string): Promise<TraceRecord | null> {
    return this.db.findTraceById(id);
  }

  async getAnalytics(): Promise<AnalyticsSummary> {
    return this.db.getAnalyticsSummary();
  }

  async createApproval(input: NewApprovalInput): Promise<ApprovalRecord> {
    const id = input.id ?? crypto.randomUUID();
    const argumentsHash = input.argumentsHash ?? computeArgumentsHash(input.arguments);
    const hours = input.expiresInHours ?? 24;
    const expiresAt = new Date(Date.now() + hours * 60 * 60 * 1000);

    const approval: ApprovalRecord = {
      id,
      traceId: input.traceId,
      requesterAgentId: input.requesterAgentId,
      toolName: input.toolName,
      arguments: input.arguments,
      argumentsHash,
      status: input.status ?? "pending",
      expiresAt,
      createdAt: new Date()
    };

    return this.db.insertApproval(approval);
  }

  async listApprovals(filter?: ApprovalFilter): Promise<ApprovalRecord[]> {
    await this.db.expireStaleApprovals();
    return this.db.listApprovals(filter);
  }

  async getApprovalById(id: string, requesterAgentId?: string): Promise<ApprovalRecord | null> {
    let approval = await this.db.findApprovalById(id, requesterAgentId);
    if (approval?.status === "pending" && approval.expiresAt <= new Date()) {
      approval = await this.db.expireApproval(id);
      if (approval && requesterAgentId && approval.requesterAgentId !== requesterAgentId) return null;
    }
    return approval;
  }

  async approve(id: string, decidedBy?: string): Promise<ApprovalRecord | null> {
    return this.db.updateApprovalStatus(id, "approved", decidedBy);
  }

  async deny(id: string, decidedBy?: string): Promise<ApprovalRecord | null> {
    return this.db.updateApprovalStatus(id, "rejected", decidedBy);
  }

  async markExecuted(id: string): Promise<ApprovalRecord | null> {
    return this.db.updateApprovalStatus(id, "executed");
  }

  async reconcileExecution(id: string, executed: boolean, decidedBy: string): Promise<ApprovalRecord | null> {
    return this.db.reconcileApprovalExecution(id, executed ? "executed" : "execution_failed", decidedBy);
  }

  async markExecuting(id: string): Promise<ApprovalRecord | null> {
    return this.db.updateApprovalStatus(id, "executing");
  }

  async flush(): Promise<void> {
    await new Promise((resolve) => setImmediate(resolve));
    while (this.pendingWrites.size > 0) {
      await Promise.all(Array.from(this.pendingWrites));
    }
  }
}
