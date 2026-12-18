import crypto from "node:crypto";
import dotenv from "dotenv";
import { closeDatabaseClient, createDatabaseClient, parseEnvironment } from "@warden/shared";
import { AuthService } from "./auth.js";
import { AuditLog } from "./audit.js";

dotenv.config();

async function main(): Promise<void> {
  const values = new Map<string, string>();
  for (let index = 2; index < process.argv.length; index += 2) {
    const key = process.argv[index];
    const value = process.argv[index + 1];
    if (key?.startsWith("--") && value) values.set(key.slice(2), value);
  }

  const name = values.get("name");
  const role = values.get("role") ?? "agent";
  if (!name || !["agent", "operator", "admin"].includes(role)) {
    throw new Error("Usage: npm run agent:create -- --name <name> [--role agent|operator|admin] [--tools orders.*,kb.*]");
  }
  const env = parseEnvironment(process.env);
  const database = createDatabaseClient(env.DATABASE_URL);
  const auth = new AuthService(database);
  const auditLog = new AuditLog(database);
  const apiKey = crypto.randomBytes(32).toString("base64url");
  const allowedTools = (values.get("tools") ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  try {
    const agent = await auth.registerAgent(name, apiKey, {
      role: role as "agent" | "operator" | "admin",
      allowedTools
    });
    try {
      await auditLog.record({
        actorName: "system:agent-provisioning",
        action: "agent.created",
        targetType: "agent",
        targetId: agent.id,
        details: { role: agent.role, allowedTools: agent.allowedTools }
      });
    } catch (error) {
      process.stderr.write(`Agent was created but its audit event could not be persisted: ${error instanceof Error ? error.name : "unknown error"}\n`);
    }
    process.stdout.write(`${JSON.stringify({ id: agent.id, name: agent.name, role: agent.role, allowedTools, apiKey }, null, 2)}\n`);
  } finally {
    await closeDatabaseClient(database);
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
