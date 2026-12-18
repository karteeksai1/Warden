import { servers, DatabaseClient } from "@warden/shared";
import { DownstreamManager, NamespacedTool } from "./downstream.js";
import { PineconeClientLike, RouterDatabase, SemanticToolRouter, ToolRecord, ensurePineconeIntegratedIndex } from "./router.js";
import { SecurityScanner } from "./scanner.js";

export interface RegistryServerDescriptor {
  name: string;
  transport: "http" | "stdio";
  endpoint: string;
  status: "healthy" | "unhealthy" | "connecting";
}

export interface RegistryServerStore {
  upsertServer(server: RegistryServerDescriptor): Promise<string>;
}

export function redactServerEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return endpoint.split(/[?#]/, 1)[0] || "[redacted endpoint]";
  }
}

export class DrizzleRegistryServerStore implements RegistryServerStore {
  constructor(private readonly db: DatabaseClient) {}

  async upsertServer(server: RegistryServerDescriptor): Promise<string> {
    const [row] = await this.db.insert(servers).values({
      name: server.name,
      transport: server.transport,
      endpoint: redactServerEndpoint(server.endpoint),
      status: server.status === "healthy" ? "healthy" : "unhealthy",
      lastHealthCheckAt: server.status === "healthy" ? new Date() : null
    }).onConflictDoUpdate({
      target: servers.name,
      set: {
        transport: server.transport,
        endpoint: redactServerEndpoint(server.endpoint),
        status: server.status === "healthy" ? "healthy" : "unhealthy",
        lastHealthCheckAt: server.status === "healthy" ? new Date() : null
      }
    }).returning({ id: servers.id });
    if (!row) throw new Error(`Failed to synchronize downstream server ${server.name}`);
    return row.id;
  }
}

export interface RegistrySyncResult {
  serversSynchronized: number;
  toolsSynchronized: number;
  toolsQuarantined: number;
}

export async function initializeSemanticToolRegistry(options: {
  pinecone: PineconeClientLike;
  indexName: string;
  cloud: string;
  region: string;
  database: DatabaseClient | RouterDatabase;
  downstream: Pick<DownstreamManager, "getServers" | "getAllTools">;
  scanner: SecurityScanner;
  serverStore: RegistryServerStore;
}): Promise<{ router: SemanticToolRouter; sync: RegistrySyncResult }> {
  await ensurePineconeIntegratedIndex(options.pinecone, options.indexName, {
    cloud: options.cloud,
    region: options.region,
    waitUntilReady: true
  });
  const router = new SemanticToolRouter(options.pinecone.index(options.indexName), options.database);
  const sync = await synchronizeDownstreamRegistry(options.downstream, router, options.scanner, options.serverStore);
  return { router, sync };
}

export async function synchronizeDownstreamRegistry(
  downstream: Pick<DownstreamManager, "getServers" | "getAllTools">,
  router: SemanticToolRouter,
  scanner: SecurityScanner,
  serverStore: RegistryServerStore
): Promise<RegistrySyncResult> {
  const serverStates = downstream.getServers() as RegistryServerDescriptor[];
  const serverIds = new Map<string, string>();
  for (const server of serverStates) {
    serverIds.set(server.name, await serverStore.upsertServer(server));
  }

  const availableTools = downstream.getAllTools();
  let toolsSynchronized = 0;
  let toolsQuarantined = 0;
  const observedByServer = new Map<string, Set<string>>();
  for (const server of serverStates) {
    if (server.status !== "healthy") continue;
    const serverId = serverIds.get(server.name);
    if (!serverId) throw new Error(`Downstream server ${server.name} has no registry ID`);
    const tools = availableTools.filter((tool) => tool.serverName === server.name);
    const entries = await Promise.all(tools.map(async (tool: NamespacedTool) => {
      const verdict = await scanner.scanToolDescription(tool.description, tool.namespacedName);
      return {
        input: {
          serverId,
          name: tool.namespacedName,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>
        },
        descriptionSafe: verdict.safe
      };
    }));
    const synchronized = await router.synchronizeDownstreamTools(entries);
    toolsSynchronized += synchronized.length;
    toolsQuarantined += synchronized.filter((tool) => tool.quarantined).length;
    observedByServer.set(server.name, new Set(tools.map((tool) => tool.namespacedName)));
  }

  const existingTools: ToolRecord[] = await router.listRegisteredTools();
  for (const server of serverStates) {
    if (server.status !== "healthy") continue;
    const serverId = serverIds.get(server.name);
    const observedNames = observedByServer.get(server.name) ?? new Set<string>();
    for (const tool of existingTools) {
      if (tool.serverId === serverId && !observedNames.has(tool.name) && !tool.quarantined) {
        const quarantined = await router.quarantineTool(tool.id);
        if (quarantined) toolsQuarantined++;
      }
    }
  }

  return {
    serversSynchronized: serverIds.size,
    toolsSynchronized,
    toolsQuarantined
  };
}

export async function refreshAndSynchronizeDownstreamRegistry(
  downstream: Pick<DownstreamManager, "getServers" | "getAllTools" | "refreshServerTools" | "reconnectServer">,
  router: SemanticToolRouter,
  scanner: SecurityScanner,
  serverStore: RegistryServerStore
): Promise<RegistrySyncResult> {
  for (const server of downstream.getServers()) {
    try {
      if (server.status === "healthy") await downstream.refreshServerTools(server.name);
      else await downstream.reconnectServer(server.name);
    } catch (error) {
      process.stderr.write(`Downstream registry refresh failed server=${server.name} error=${error instanceof Error ? error.name : "unknown"}\n`);
    }
  }
  return synchronizeDownstreamRegistry(downstream, router, scanner, serverStore);
}

export function scheduleDownstreamRegistryRefresh(
  intervalMs: number,
  refresh: () => Promise<unknown>
): { close(): Promise<void>; runNow(): Promise<void> } {
  let currentRun: Promise<void> | undefined;
  const runNow = async () => {
    if (currentRun) return currentRun;
    currentRun = (async () => {
      try {
        await refresh();
      } catch (error) {
        process.stderr.write(`Downstream registry synchronization failed error=${error instanceof Error ? error.name : "unknown"}\n`);
      } finally {
        currentRun = undefined;
      }
    })();
    return currentRun;
  };
  const timer = setInterval(() => void runNow(), intervalMs);
  timer.unref();
  return {
    close: async () => {
      clearInterval(timer);
      await currentRun;
    },
    runNow
  };
}
