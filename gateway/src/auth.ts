import crypto from "node:crypto";
import { Request, Response, NextFunction } from "express";
import { and, eq } from "drizzle-orm";
import { DatabaseClient, agents } from "@warden/shared";
import { AuthenticatedAgent, AuthResult } from "./types.js";

export function hashApiKey(apiKey: string): string {
  return crypto.createHash("sha256").update(apiKey).digest("hex");
}

export type ToolAccessPrincipal = Pick<AuthenticatedAgent, "role" | "allowedTools">;

export function agentCanAccessTool(agent: ToolAccessPrincipal | undefined, toolName: string): boolean {
  if (!agent) return false;
  if (agent.role === "admin") return true;
  return (agent.allowedTools ?? []).some((pattern) => {
    const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${escaped}$`).test(toolName);
  });
}

export function extractApiKey(req: Request): string | undefined {
  const headerKey = req.headers["x-api-key"] || req.headers["X-API-KEY"];
  if (typeof headerKey === "string" && headerKey.trim().length > 0) {
    return headerKey.trim();
  }

  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const bearerToken = authHeader.slice(7).trim();
    if (bearerToken.length > 0) {
      return bearerToken;
    }
  }

  const queryKey = req.query.apiKey || req.query.api_key;
  if (process.env.NODE_ENV !== "production" && typeof queryKey === "string" && queryKey.trim().length > 0) {
    return queryKey.trim();
  }

  return undefined;
}

export class AuthService {
  private readonly dbClient?: DatabaseClient;
  private readonly inMemoryAgents: Map<string, AuthenticatedAgent> = new Map();

  constructor(dbClient?: DatabaseClient) {
    this.dbClient = dbClient;
  }

  async checkDatabaseHealth(): Promise<boolean> {
    if (!this.dbClient) return true;
    try {
      await this.dbClient.select({ id: agents.id }).from(agents).limit(1);
      return true;
    } catch {
      return false;
    }
  }

  async agentHasToolAccess(agentId: string, toolName: string): Promise<boolean> {
    if (!this.dbClient) {
      const agent = Array.from(this.inMemoryAgents.values()).find((entry) => entry.id === agentId && entry.active !== false);
      return agentCanAccessTool(agent, toolName);
    }
    const rows = await this.dbClient.select({ role: agents.role, allowedTools: agents.allowedTools })
      .from(agents).where(and(eq(agents.id, agentId), eq(agents.active, true))).limit(1);
    const row = rows[0];
    if (!row) return false;
    return agentCanAccessTool({
      role: row.role as AuthenticatedAgent["role"],
      allowedTools: row.allowedTools as string[]
    }, toolName);
  }

  registerInMemoryAgent(agent: AuthenticatedAgent): void {
    this.inMemoryAgents.set(agent.apiKeyHash, agent);
  }

  async registerAgent(
    name: string,
    rawApiKey: string,
    access: { role?: "agent" | "operator" | "admin"; allowedTools?: string[] } = {}
  ): Promise<AuthenticatedAgent> {
    const keyHash = hashApiKey(rawApiKey);

    if (this.dbClient) {
      const [inserted] = await this.dbClient.insert(agents).values({
        name,
        apiKeyHash: keyHash,
        role: access.role ?? "agent",
        allowedTools: access.allowedTools ?? [],
        active: true
      }).returning();

      if (!inserted) {
        throw new Error(`Failed to insert agent ${name}`);
      }

      const agentRecord: AuthenticatedAgent = {
        id: inserted.id,
        name: inserted.name,
        apiKeyHash: inserted.apiKeyHash,
        role: inserted.role as AuthenticatedAgent["role"],
        allowedTools: inserted.allowedTools as string[],
        active: inserted.active
      };
      return agentRecord;
    }

    const localAgent: AuthenticatedAgent = {
      id: crypto.randomUUID(),
      name,
      apiKeyHash: keyHash,
      role: access.role ?? "agent",
      allowedTools: access.allowedTools ?? [],
      active: true
    };
    this.inMemoryAgents.set(keyHash, localAgent);
    return localAgent;
  }

  async rotateAgentKey(id: string, rawApiKey: string): Promise<AuthenticatedAgent | null> {
    if (!this.dbClient) throw new Error("Persistent storage is required to rotate an agent key");
    const apiKeyHash = hashApiKey(rawApiKey);
    const [row] = await this.dbClient.update(agents).set({ apiKeyHash, active: true })
      .where(eq(agents.id, id)).returning();
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      apiKeyHash: row.apiKeyHash,
      role: row.role as AuthenticatedAgent["role"],
      allowedTools: row.allowedTools as string[],
      active: row.active
    };
  }

  async updateAgentAccess(
    id: string,
    access: { role: "agent" | "operator" | "admin"; allowedTools: string[] }
  ): Promise<AuthenticatedAgent | null> {
    if (!this.dbClient) throw new Error("Persistent storage is required to update agent access");
    const target = await this.dbClient.select({ id: agents.id, role: agents.role, active: agents.active })
      .from(agents).where(eq(agents.id, id)).limit(1);
    if (!target[0]) return null;
    if (target[0].active && target[0].role === "admin" && access.role !== "admin") {
      const activeAdmins = await this.dbClient.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.role, "admin"), eq(agents.active, true)));
      if (activeAdmins.length <= 1) throw new Error("Cannot demote the last active administrator");
    }
    const [row] = await this.dbClient.update(agents).set(access)
      .where(eq(agents.id, id)).returning();
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      apiKeyHash: row.apiKeyHash,
      role: row.role as AuthenticatedAgent["role"],
      allowedTools: row.allowedTools as string[],
      active: row.active
    };
  }

  async revokeAgent(id: string): Promise<boolean> {
    if (!this.dbClient) throw new Error("Persistent storage is required to revoke an agent");
    const target = await this.dbClient.select({ id: agents.id, role: agents.role })
      .from(agents).where(and(eq(agents.id, id), eq(agents.active, true))).limit(1);
    if (target[0]?.role === "admin") {
      const activeAdmins = await this.dbClient.select({ id: agents.id }).from(agents)
        .where(and(eq(agents.role, "admin"), eq(agents.active, true)));
      if (activeAdmins.length <= 1) throw new Error("Cannot revoke the last active administrator");
    }
    const rows = await this.dbClient.update(agents).set({ active: false })
      .where(and(eq(agents.id, id), eq(agents.active, true))).returning({ apiKeyHash: agents.apiKeyHash });
    for (const [key, agent] of this.inMemoryAgents) {
      if (agent.id === id || rows.some((row) => row.apiKeyHash === key)) this.inMemoryAgents.delete(key);
    }
    return rows.length > 0;
  }

  async authenticate(rawApiKey?: string): Promise<AuthResult> {
    if (!rawApiKey || rawApiKey.trim().length === 0) {
      return { authenticated: false, error: "Missing API key in headers or query parameter" };
    }

    const keyHash = hashApiKey(rawApiKey.trim());
    const memoryCached = this.dbClient ? undefined : this.inMemoryAgents.get(keyHash);
    if (memoryCached && memoryCached.active !== false) {
      return { authenticated: true, agent: memoryCached };
    }

    if (this.dbClient) {
      try {
        const found = await this.dbClient.select().from(agents).where(and(
          eq(agents.apiKeyHash, keyHash),
          eq(agents.active, true)
        )).limit(1);
        if (found && found.length > 0 && found[0]) {
          const agentRecord: AuthenticatedAgent = {
            id: found[0].id,
            name: found[0].name,
            apiKeyHash: found[0].apiKeyHash,
            role: found[0].role as AuthenticatedAgent["role"],
            allowedTools: found[0].allowedTools as string[],
            active: found[0].active
          };
          return { authenticated: true, agent: agentRecord };
        }
      } catch (error) {
        process.stderr.write(`Authentication store lookup failed: ${error instanceof Error ? error.name : "unknown error"}\n`);
        return {
          authenticated: false,
          error: "Authentication service unavailable"
        };
      }
    }

    return { authenticated: false, error: "Invalid API key" };
  }

  createMiddleware() {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      const apiKey = extractApiKey(req);
      const authResult = await this.authenticate(apiKey);

      if (!authResult.authenticated) {
        res.status(401).json({
          error: "Unauthorized",
          message: authResult.error
        });
        return;
      }

      (req as Request & { agent?: AuthenticatedAgent }).agent = authResult.agent;
      next();
    };
  }

  createRoleMiddleware(...allowedRoles: Array<"agent" | "operator" | "admin">) {
    const authenticate = this.createMiddleware();
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      await authenticate(req, res, () => {
        const agent = (req as Request & { agent?: AuthenticatedAgent }).agent;
        if (!agent || !allowedRoles.includes(agent.role ?? "agent")) {
          res.status(403).json({ error: "Forbidden", message: "Insufficient role" });
          return;
        }
        next();
      });
    };
  }
}
