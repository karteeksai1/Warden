import { pgTable, uuid, text, timestamp, boolean, jsonb, integer, pgEnum, index } from "drizzle-orm/pg-core";

export const serverTransportEnum = pgEnum("server_transport", ["http", "stdio"]);
export const serverStatusEnum = pgEnum("server_status", ["healthy", "unhealthy", "disabled"]);
export const policyDecisionEnum = pgEnum("policy_decision", ["allow", "deny", "require_approval"]);
export const approvalStatusEnum = pgEnum("approval_status", ["pending", "approved", "rejected", "expired", "executing", "executed", "execution_failed"]);

export const agents = pgTable("agents", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  apiKeyHash: text("api_key_hash").notNull(),
  role: text("role").default("agent").notNull(),
  allowedTools: jsonb("allowed_tools").$type<string[]>().default([]).notNull(),
  active: boolean("active").default(true).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  agentsApiKeyHashIndex: index("agents_api_key_hash_idx").on(table.apiKeyHash),
  agentsActiveIndex: index("agents_active_idx").on(table.active)
}));

export const servers = pgTable("servers", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull().unique(),
  transport: serverTransportEnum("transport").notNull(),
  endpoint: text("endpoint").notNull(),
  status: serverStatusEnum("status").default("healthy").notNull(),
  lastHealthCheckAt: timestamp("last_health_check_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
});

export const tools = pgTable("tools", {
  id: uuid("id").primaryKey().defaultRandom(),
  serverId: uuid("server_id").notNull().references(() => servers.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  description: text("description").notNull(),
  inputSchema: jsonb("input_schema").notNull(),
  schemaHash: text("schema_hash").notNull(),
  indexedSchemaHash: text("indexed_schema_hash"),
  approvedHash: text("approved_hash"),
  quarantined: boolean("quarantined").default(false).notNull(),
  isCore: boolean("is_core").default(false).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  toolsServerIdIndex: index("tools_server_id_idx").on(table.serverId),
  toolsNameIndex: index("tools_name_idx").on(table.name)
}));

export const traces = pgTable("traces", {
  id: uuid("id").primaryKey().defaultRandom(),
  sessionId: text("session_id").notNull(),
  agentId: uuid("agent_id").notNull().references(() => agents.id),
  toolId: uuid("tool_id").references(() => tools.id),
  toolName: text("tool_name").notNull(),
  arguments: jsonb("arguments"),
  result: jsonb("result"),
  policyDecision: policyDecisionEnum("policy_decision").notNull(),
  scannerVerdict: jsonb("scanner_verdict"),
  latencyMs: integer("latency_ms").notNull(),
  tokensIn: integer("tokens_in").default(0).notNull(),
  tokensOut: integer("tokens_out").default(0).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  tracesSessionIdIndex: index("traces_session_id_idx").on(table.sessionId),
  tracesAgentIdIndex: index("traces_agent_id_idx").on(table.agentId),
  tracesCreatedAtIndex: index("traces_created_at_idx").on(table.createdAt)
}));

export const approvals = pgTable("approvals", {
  id: uuid("id").primaryKey().defaultRandom(),
  traceId: uuid("trace_id").notNull().references(() => traces.id),
  requesterAgentId: uuid("requester_agent_id").references(() => agents.id),
  toolName: text("tool_name").notNull(),
  arguments: jsonb("arguments").notNull(),
  argumentsHash: text("arguments_hash").notNull(),
  status: approvalStatusEnum("status").default("pending").notNull(),
  decidedBy: text("decided_by"),
  decidedAt: timestamp("decided_at", { withTimezone: true }),
  reconciledBy: text("reconciled_by"),
  reconciledAt: timestamp("reconciled_at", { withTimezone: true }),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  approvalsTraceIdIndex: index("approvals_trace_id_idx").on(table.traceId),
  approvalsStatusIndex: index("approvals_status_idx").on(table.status)
}));

export const auditEvents = pgTable("audit_events", {
  id: uuid("id").primaryKey().defaultRandom(),
  actorAgentId: uuid("actor_agent_id").references(() => agents.id, { onDelete: "set null" }),
  actorName: text("actor_name").notNull(),
  action: text("action").notNull(),
  targetType: text("target_type").notNull(),
  targetId: text("target_id"),
  details: jsonb("details").$type<Record<string, unknown>>().default({}).notNull(),
  requestId: text("request_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull()
}, (table) => ({
  auditEventsActorIndex: index("audit_events_actor_idx").on(table.actorAgentId),
  auditEventsActionIndex: index("audit_events_action_idx").on(table.action),
  auditEventsCreatedAtIndex: index("audit_events_created_at_idx").on(table.createdAt)
}));

export type Agent = typeof agents.$inferSelect;
export type NewAgent = typeof agents.$inferInsert;
export type Server = typeof servers.$inferSelect;
export type NewServer = typeof servers.$inferInsert;
export type Tool = typeof tools.$inferSelect;
export type NewTool = typeof tools.$inferInsert;
export type Trace = typeof traces.$inferSelect;
export type NewTrace = typeof traces.$inferInsert;
export type Approval = typeof approvals.$inferSelect;
export type NewApproval = typeof approvals.$inferInsert;
export type AuditEvent = typeof auditEvents.$inferSelect;
export type NewAuditEvent = typeof auditEvents.$inferInsert;
