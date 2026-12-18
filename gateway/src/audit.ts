import crypto from "node:crypto";
import { desc, eq, auditEvents, DatabaseClient } from "@warden/shared";
import { redactData } from "./scanner/redaction.js";

export interface AuditEventInput {
  actorAgentId?: string;
  actorName: string;
  action: string;
  targetType: string;
  targetId?: string;
  details?: Record<string, unknown>;
  requestId?: string;
  createdAt?: Date;
}

export interface AuditEventRecord extends AuditEventInput {
  id: string;
  createdAt: Date;
}

export interface AuditEventStore {
  insert(event: AuditEventRecord): Promise<AuditEventRecord>;
  list(options: { action?: string; limit: number; offset: number }): Promise<AuditEventRecord[]>;
}

export class InMemoryAuditEventStore implements AuditEventStore {
  private readonly events: AuditEventRecord[] = [];

  async insert(event: AuditEventRecord): Promise<AuditEventRecord> {
    this.events.push(event);
    return event;
  }

  async list(options: { action?: string; limit: number; offset: number }): Promise<AuditEventRecord[]> {
    const filtered = options.action ? this.events.filter((event) => event.action === options.action) : this.events;
    return [...filtered]
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
      .slice(options.offset, options.offset + options.limit);
  }
}

export class DrizzleAuditEventStore implements AuditEventStore {
  constructor(private readonly db: DatabaseClient) {}

  async insert(event: AuditEventRecord): Promise<AuditEventRecord> {
    const [row] = await this.db.insert(auditEvents).values({
      id: event.id,
      actorAgentId: event.actorAgentId,
      actorName: event.actorName,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      details: event.details ?? {},
      requestId: event.requestId,
      createdAt: event.createdAt
    }).returning();
    if (!row) throw new Error("Audit event insert returned no row");
    return {
      id: row.id,
      actorAgentId: row.actorAgentId ?? undefined,
      actorName: row.actorName,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId ?? undefined,
      details: row.details as Record<string, unknown>,
      requestId: row.requestId ?? undefined,
      createdAt: row.createdAt
    };
  }

  async list(options: { action?: string; limit: number; offset: number }): Promise<AuditEventRecord[]> {
    const query = this.db.select().from(auditEvents);
    const rows = await (options.action
      ? query.where(eq(auditEvents.action, options.action)).orderBy(desc(auditEvents.createdAt)).limit(options.limit).offset(options.offset)
      : query.orderBy(desc(auditEvents.createdAt)).limit(options.limit).offset(options.offset));
    return rows.map((row) => ({
      id: row.id,
      actorAgentId: row.actorAgentId ?? undefined,
      actorName: row.actorName,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId ?? undefined,
      details: row.details as Record<string, unknown>,
      requestId: row.requestId ?? undefined,
      createdAt: row.createdAt
    }));
  }
}

export class AuditLog {
  private readonly store: AuditEventStore;

  constructor(database?: DatabaseClient | AuditEventStore) {
    this.store = database
      ? "select" in database && typeof database.select === "function"
        ? new DrizzleAuditEventStore(database as DatabaseClient)
        : database as AuditEventStore
      : new InMemoryAuditEventStore();
  }

  async record(input: AuditEventInput): Promise<AuditEventRecord> {
    const details = redactData(input.details ?? {}).redactedContent as Record<string, unknown>;
    return this.store.insert({
      ...input,
      id: crypto.randomUUID(),
      details,
      createdAt: input.createdAt ?? new Date()
    });
  }

  async list(options: { action?: string; limit: number; offset: number }): Promise<AuditEventRecord[]> {
    return this.store.list(options);
  }
}
