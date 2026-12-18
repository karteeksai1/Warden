import crypto from "node:crypto";
import { eq, inArray } from "@warden/shared";
import { tools as toolsTable } from "@warden/shared";
import type { DatabaseClient } from "@warden/shared";
import { computeSchemaHash } from "./downstream.js";

export interface PineconeIndexOperations {
  upsertRecords(options: { records: Array<Record<string, unknown>> }): Promise<void>;
  describeIndexStats?(): Promise<unknown>;
  searchRecords(options: { query: { topK: number; inputs?: { text: string } } }): Promise<{
    result?: {
      hits?: Array<{ _id: string; _score?: number; fields?: Record<string, unknown> }>;
    };
  }>;
}

export interface PineconeClientLike {
  createIndexForModel?(options: {
    name: string;
    cloud: string;
    region: string;
    embed: {
      model: string;
      fieldMap: Record<string, string>;
      metric?: string;
    };
    suppressConflicts?: boolean;
    waitUntilReady?: boolean;
  }): Promise<unknown>;
  index(name: string): PineconeIndexOperations;
}

export interface BackoffOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  backoffFactor?: number;
  maxDelayMs?: number;
  jitter?: boolean;
}

export interface ToolRecord {
  id: string;
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  schemaHash: string;
  indexedSchemaHash?: string | null;
  approvedHash: string | null;
  quarantined: boolean;
  isCore: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ToolRegistrationInput {
  id?: string;
  serverId: string;
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  approvedHash?: string | null;
  autoApprove?: boolean;
  quarantined?: boolean;
  isCore?: boolean;
  index?: boolean;
}

export interface ToolSearchResult {
  query: string;
  tools: ToolRecord[];
  coreTools: ToolRecord[];
  droppedCount: number;
}

export interface RouterDatabase {
  findToolById(id: string): Promise<ToolRecord | null>;
  findToolByName?(name: string): Promise<ToolRecord | null>;
  findToolsByIds(ids: string[]): Promise<ToolRecord[]>;
  findAllTools?(): Promise<ToolRecord[]>;
  findCoreTools(): Promise<ToolRecord[]>;
  saveTool(tool: ToolRecord): Promise<ToolRecord>;
}

export function isRateLimitError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      status?: number;
      statusCode?: number;
      name?: string;
      message?: string;
      response?: { status?: number };
    };

    if (candidate.status === 429 || candidate.statusCode === 429 || candidate.response?.status === 429) {
      return true;
    }
    if (candidate.name === "PineconeRateLimitError" || candidate.name === "RateLimitError") {
      return true;
    }
    if (typeof candidate.message === "string") {
      const lower = candidate.message.toLowerCase();
      if (lower.includes("429") || lower.includes("rate limit") || lower.includes("resource_exhausted")) {
        return true;
      }
    }
  }
  return false;
}

export async function withExponentialBackoff<T>(
  operation: () => Promise<T>,
  options: BackoffOptions = {}
): Promise<T> {
  const maxRetries = options.maxRetries ?? 3;
  const initialDelayMs = options.initialDelayMs ?? 100;
  const backoffFactor = options.backoffFactor ?? 2;
  const maxDelayMs = options.maxDelayMs ?? 3000;
  const jitter = options.jitter ?? true;

  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      attempt++;
      const isRetryable = isRateLimitError(error);
      if (!isRetryable || attempt > maxRetries) {
        throw error;
      }
      const exponentialDelay = initialDelayMs * Math.pow(backoffFactor, attempt - 1);
      const delay = Math.min(maxDelayMs, exponentialDelay) + (jitter ? Math.random() * 20 : 0);
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

export function extractArgumentNames(inputSchema: unknown): string[] {
  if (typeof inputSchema === "object" && inputSchema !== null && "properties" in inputSchema) {
    const properties = (inputSchema as { properties?: Record<string, unknown> }).properties;
    if (typeof properties === "object" && properties !== null) {
      return Object.keys(properties);
    }
  }
  return [];
}

export function buildToolEmbeddingText(
  name: string,
  description: string,
  argumentNames: string[]
): string {
  const argumentSuffix = argumentNames.length > 0 ? ` Arguments: ${argumentNames.join(", ")}` : " Arguments: none";
  return `${name}: ${description}.${argumentSuffix}`;
}

export function computeCanonicalSchemaHash(schema: unknown): string {
  return computeSchemaHash(schema);
}

export class DrizzleRouterDatabase implements RouterDatabase {
  constructor(private readonly db: DatabaseClient) {}

  async findToolById(id: string): Promise<ToolRecord | null> {
    const rows = await this.db.select().from(toolsTable).where(eq(toolsTable.id, id));
    const row = rows[0];
    if (!row) {
      return null;
    }
    return this.mapRow(row);
  }

  async findToolByName(name: string): Promise<ToolRecord | null> {
    const rows = await this.db.select().from(toolsTable).where(eq(toolsTable.name, name)).limit(1);
    return rows[0] ? this.mapRow(rows[0]) : null;
  }

  async findAllTools(): Promise<ToolRecord[]> {
    return (await this.db.select().from(toolsTable)).map((row) => this.mapRow(row));
  }

  async findToolsByIds(ids: string[]): Promise<ToolRecord[]> {
    if (ids.length === 0) {
      return [];
    }
    const rows = await this.db.select().from(toolsTable).where(inArray(toolsTable.id, ids));
    return rows.map((row) => this.mapRow(row));
  }

  async findCoreTools(): Promise<ToolRecord[]> {
    const rows = await this.db.select().from(toolsTable).where(eq(toolsTable.isCore, true));
    return rows.map((row) => this.mapRow(row));
  }

  async saveTool(tool: ToolRecord): Promise<ToolRecord> {
    const existing = await this.findToolById(tool.id);
    if (existing) {
      const updatedRows = await this.db
        .update(toolsTable)
        .set({
          serverId: tool.serverId,
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          schemaHash: tool.schemaHash,
          indexedSchemaHash: tool.indexedSchemaHash ?? null,
          approvedHash: tool.approvedHash,
          quarantined: tool.quarantined,
          isCore: tool.isCore,
          updatedAt: new Date()
        })
        .where(eq(toolsTable.id, tool.id))
        .returning();
      const updatedRow = updatedRows[0];
      if (!updatedRow) {
        throw new Error(`Failed to update tool: ${tool.id}`);
      }
      return this.mapRow(updatedRow);
    }

    const insertedRows = await this.db
      .insert(toolsTable)
      .values({
        id: tool.id,
        serverId: tool.serverId,
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        schemaHash: tool.schemaHash,
        indexedSchemaHash: tool.indexedSchemaHash ?? null,
        approvedHash: tool.approvedHash,
        quarantined: tool.quarantined,
        isCore: tool.isCore
      })
      .returning();

    const insertedRow = insertedRows[0];
    if (!insertedRow) {
      throw new Error(`Failed to insert tool: ${tool.id}`);
    }
    return this.mapRow(insertedRow);
  }

  private mapRow(row: typeof toolsTable.$inferSelect): ToolRecord {
    return {
      id: row.id,
      serverId: row.serverId,
      name: row.name,
      description: row.description,
      inputSchema: row.inputSchema as Record<string, unknown>,
      schemaHash: row.schemaHash,
      indexedSchemaHash: row.indexedSchemaHash,
      approvedHash: row.approvedHash,
      quarantined: row.quarantined,
      isCore: row.isCore,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
  }
}

export class InMemoryRouterDatabase implements RouterDatabase {
  private readonly store: Map<string, ToolRecord> = new Map();

  async findToolById(id: string): Promise<ToolRecord | null> {
    return this.store.get(id) ?? null;
  }

  async findToolsByIds(ids: string[]): Promise<ToolRecord[]> {
    const results: ToolRecord[] = [];
    for (const id of ids) {
      const item = this.store.get(id);
      if (item) {
        results.push(item);
      }
    }
    return results;
  }

  async findToolByName(name: string): Promise<ToolRecord | null> {
    return Array.from(this.store.values()).find((tool) => tool.name === name) ?? null;
  }

  async findAllTools(): Promise<ToolRecord[]> {
    return Array.from(this.store.values());
  }

  async findCoreTools(): Promise<ToolRecord[]> {
    const coreList: ToolRecord[] = [];
    for (const item of this.store.values()) {
      if (item.isCore) {
        coreList.push(item);
      }
    }
    return coreList;
  }

  async saveTool(tool: ToolRecord): Promise<ToolRecord> {
    this.store.set(tool.id, { ...tool });
    return tool;
  }
}

export const SEARCH_TOOLS_NAME = "search_tools";
export const MAX_TOOL_SEARCH_QUERY_CHARS = 4_000;
export const MAX_TOOL_SEARCH_RESULTS = 20;

export const SEARCH_TOOLS_INPUT_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      minLength: 1,
      maxLength: MAX_TOOL_SEARCH_QUERY_CHARS,
      description: "Description of desired functionality or intent"
    },
    top_k: {
      type: "integer",
      minimum: 1,
      maximum: MAX_TOOL_SEARCH_RESULTS,
      description: "Maximum number of tools to retrieve (default: 5)"
    }
  },
  required: ["query"]
};

export const SEARCH_TOOLS_DEFINITION = {
  name: SEARCH_TOOLS_NAME,
  description: "Search for available tools matching a task description or query. Activates matches and refreshes tool list.",
  inputSchema: SEARCH_TOOLS_INPUT_SCHEMA
};

export const CHECK_APPROVAL_NAME = "gateway.check_approval";
export const CHECK_APPROVAL_DEFINITION = {
  name: CHECK_APPROVAL_NAME,
  description: "Check the status of an approval request created by this agent.",
  inputSchema: {
    type: "object",
    properties: { approval_id: { type: "string", description: "Approval request identifier" } },
    required: ["approval_id"]
  }
};

export interface RouterOptions {
  backoffOptions?: BackoffOptions;
  onToolListChanged?: () => Promise<void> | void;
}

export async function ensurePineconeIntegratedIndex(
  pinecone: PineconeClientLike,
  indexName: string,
  options: { cloud?: string; region?: string; waitUntilReady?: boolean } = {}
): Promise<void> {
  if (typeof pinecone.createIndexForModel === "function") {
    try {
      await pinecone.createIndexForModel({
        name: indexName,
        cloud: options.cloud ?? "aws",
        region: options.region ?? "us-east-1",
        embed: {
          model: "llama-text-embed-v2",
          fieldMap: { text: "text" },
          metric: "cosine"
        },
        suppressConflicts: true,
        waitUntilReady: options.waitUntilReady ?? false
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!message.includes("ALREADY_EXISTS") && !message.includes("already exists")) {
        throw error;
      }
    }
  }
}

export class SemanticToolRouter {
  private readonly database: RouterDatabase;
  private readonly pineconeIndex: PineconeIndexOperations;
  private readonly backoffOptions: BackoffOptions;
  private readonly toolListChangedCallbacks = new Set<() => Promise<void> | void>();
  private activeDiscoveredTools: Map<string, ToolRecord> = new Map();

  constructor(
    pineconeIndex: PineconeIndexOperations,
    database: RouterDatabase | DatabaseClient,
    options: RouterOptions = {}
  ) {
    this.pineconeIndex = pineconeIndex;
    if ("findToolById" in database) {
      this.database = database;
    } else {
      this.database = new DrizzleRouterDatabase(database);
    }
    this.backoffOptions = options.backoffOptions ?? {};
    if (options.onToolListChanged) this.toolListChangedCallbacks.add(options.onToolListChanged);
  }

  setNotificationHandler(callback: () => Promise<void> | void): void {
    this.toolListChangedCallbacks.clear();
    this.toolListChangedCallbacks.add(callback);
  }

  subscribeNotificationHandler(callback: () => Promise<void> | void): () => void {
    this.toolListChangedCallbacks.add(callback);
    return () => this.toolListChangedCallbacks.delete(callback);
  }

  private async notifyToolListChanged(): Promise<void> {
    await Promise.all(Array.from(this.toolListChangedCallbacks, async (callback) => callback()));
  }

  async registerTool(input: ToolRegistrationInput): Promise<ToolRecord> {
    const id = input.id ?? crypto.randomUUID();
    const existing = await this.database.findToolById(id);
    const argumentNames = extractArgumentNames(input.inputSchema);
    const schemaHash = computeCanonicalSchemaHash({
      name: input.name,
      description: input.description,
      inputSchema: input.inputSchema
    });

    let approvedHash = input.approvedHash ?? null;
    if (approvedHash === null && input.autoApprove === true) {
      approvedHash = schemaHash;
    }

    const toolRecord: ToolRecord = {
      id,
      serverId: input.serverId,
      name: input.name,
      description: input.description,
      inputSchema: input.inputSchema,
      schemaHash,
      indexedSchemaHash: existing?.indexedSchemaHash ?? null,
      approvedHash,
      quarantined: input.quarantined ?? false,
      isCore: input.isCore ?? false
    };

    const saved = await this.database.saveTool(toolRecord);

    const embeddingText = buildToolEmbeddingText(saved.name, saved.description, argumentNames);

    if (input.index !== false) {
      await withExponentialBackoff(
        () => this.pineconeIndex.upsertRecords({
          records: [{
            _id: saved.id,
            text: embeddingText,
            name: saved.name,
            description: saved.description,
            argument_names: argumentNames,
            server_id: saved.serverId
          }]
        }),
        this.backoffOptions
      );
      return this.database.saveTool({ ...saved, indexedSchemaHash: saved.schemaHash });
    }

    return saved;
  }

  async synchronizeDownstreamTool(input: Omit<ToolRegistrationInput, "approvedHash" | "autoApprove" | "isCore" | "index">, descriptionSafe = true): Promise<ToolRecord> {
    const [tool] = await this.synchronizeDownstreamTools([{ input, descriptionSafe }]);
    if (!tool) throw new Error(`Failed to synchronize tool ${input.name}`);
    return tool;
  }

  async synchronizeDownstreamTools(
    entries: Array<{ input: Omit<ToolRegistrationInput, "approvedHash" | "autoApprove" | "isCore" | "index">; descriptionSafe?: boolean }>
  ): Promise<ToolRecord[]> {
    if (!this.database.findToolByName) throw new Error("Tool name lookup is not supported by this registry");
    const synchronized: Array<{ tool: ToolRecord; argumentNames: string[]; descriptionSafe: boolean; needsIndex: boolean }> = [];
    for (const { input, descriptionSafe = true } of entries) {
      const existing = await this.database.findToolByName(input.name);
      const schemaHash = computeCanonicalSchemaHash({
        name: input.name,
        description: input.description,
        inputSchema: input.inputSchema
      });
      const schemaChanged = Boolean(existing && existing.schemaHash !== schemaHash);
      const needsIndex = !existing || existing.indexedSchemaHash !== schemaHash || existing.serverId !== input.serverId;
      const tool = await this.database.saveTool({
        id: existing?.id ?? input.id ?? crypto.randomUUID(),
        serverId: input.serverId,
        name: input.name,
        description: input.description,
        inputSchema: input.inputSchema,
        schemaHash,
        indexedSchemaHash: existing?.indexedSchemaHash ?? null,
        approvedHash: existing?.approvedHash ?? null,
        quarantined: !descriptionSafe || Boolean(existing?.quarantined) || schemaChanged,
        isCore: existing?.isCore ?? false
      });
      if (this.activeDiscoveredTools.has(tool.name)) {
        if (tool.quarantined) this.activeDiscoveredTools.delete(tool.name);
        else this.activeDiscoveredTools.set(tool.name, tool);
      }
      synchronized.push({ tool, argumentNames: extractArgumentNames(input.inputSchema), descriptionSafe, needsIndex });
    }

    const records = synchronized.filter(({ descriptionSafe, needsIndex }) => descriptionSafe && needsIndex).map(({ tool, argumentNames }) => ({
      _id: tool.id,
      text: buildToolEmbeddingText(tool.name, tool.description, argumentNames),
      name: tool.name,
      description: tool.description,
      argument_names: argumentNames,
      server_id: tool.serverId
    }));
    const synchronizedById = new Map(synchronized.map((entry) => [entry.tool.id, entry]));
    for (let offset = 0; offset < records.length; offset += 100) {
      const batch = records.slice(offset, offset + 100);
      await withExponentialBackoff(() => this.pineconeIndex.upsertRecords({ records: batch }), this.backoffOptions);
      const indexedIds = new Set(batch.map((record) => String(record._id)));
      for (const { tool } of synchronized) {
        if (!indexedIds.has(tool.id)) continue;
        const indexedTool = await this.database.saveTool({ ...tool, indexedSchemaHash: tool.schemaHash });
        const entry = synchronizedById.get(tool.id);
        if (entry) entry.tool = indexedTool;
        if (this.activeDiscoveredTools.has(indexedTool.name)) {
          this.activeDiscoveredTools.set(indexedTool.name, indexedTool);
        }
      }
    }
    return synchronized.map(({ tool }) => tool);
  }

  async searchTools(query: string, topK: number = 5): Promise<ToolSearchResult> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery || normalizedQuery.length > MAX_TOOL_SEARCH_QUERY_CHARS) {
      throw new Error(`Search query must contain 1 to ${MAX_TOOL_SEARCH_QUERY_CHARS} characters`);
    }
    if (!Number.isInteger(topK) || topK < 1 || topK > MAX_TOOL_SEARCH_RESULTS) {
      throw new Error(`top_k must be an integer from 1 to ${MAX_TOOL_SEARCH_RESULTS}`);
    }
    const pineconeResponse = await withExponentialBackoff(
      () =>
        this.pineconeIndex.searchRecords({
          query: {
            topK,
            inputs: { text: normalizedQuery }
          }
        }),
      this.backoffOptions
    );

    const hits = pineconeResponse.result?.hits ?? [];
    const hitIds = hits.map((hit) => hit._id);

    const candidateTools = await this.database.findToolsByIds(hitIds);
    const coreCandidateTools = await this.database.findCoreTools();

    const toolIdToCandidate = new Map<string, ToolRecord>();
    for (const tool of candidateTools) {
      toolIdToCandidate.set(tool.id, tool);
    }

    let droppedCount = 0;
    const verifiedMatchedTools: ToolRecord[] = [];

    for (const hitId of hitIds) {
      const tool = toolIdToCandidate.get(hitId);
      if (!tool) {
        droppedCount++;
        continue;
      }

      if (this.isToolApprovedAndSafe(tool)) {
        verifiedMatchedTools.push(tool);
      } else {
        droppedCount++;
      }
    }

    const verifiedCoreTools: ToolRecord[] = [];
    for (const coreTool of coreCandidateTools) {
      if (this.isToolApprovedAndSafe(coreTool)) {
        verifiedCoreTools.push(coreTool);
      }
    }

    for (const tool of verifiedMatchedTools) {
      this.activeDiscoveredTools.set(tool.name, tool);
    }

    await this.notifyToolListChanged();

    return {
      query: normalizedQuery,
      tools: verifiedMatchedTools,
      coreTools: verifiedCoreTools,
      droppedCount
    };
  }

  async getActiveTools(): Promise<ToolRecord[]> {
    const coreCandidateTools = await this.database.findCoreTools();
    const approvedCoreTools = coreCandidateTools.filter((t) => this.isToolApprovedAndSafe(t));

    const combinedMap = new Map<string, ToolRecord>();
    for (const coreTool of approvedCoreTools) {
      combinedMap.set(coreTool.name, coreTool);
    }
    for (const [name, discoveredTool] of this.activeDiscoveredTools.entries()) {
      if (this.isToolApprovedAndSafe(discoveredTool)) {
        combinedMap.set(name, discoveredTool);
      }
    }

    return Array.from(combinedMap.values());
  }

  async findToolByName(name: string): Promise<ToolRecord | null> {
    if (!this.database.findToolByName) throw new Error("Tool name lookup is not supported by this registry");
    return this.database.findToolByName(name);
  }

  async findToolById(id: string): Promise<ToolRecord | null> {
    return this.database.findToolById(id);
  }

  async listRegisteredTools(): Promise<ToolRecord[]> {
    if (!this.database.findAllTools) throw new Error("Tool listing is not supported by this registry");
    return this.database.findAllTools();
  }

  async checkHealth(): Promise<boolean> {
    if (!this.pineconeIndex.describeIndexStats) return true;
    try {
      await this.pineconeIndex.describeIndexStats();
      return true;
    } catch {
      return false;
    }
  }

  async approveTool(id: string, isCore?: boolean): Promise<ToolRecord | null> {
    const tool = await this.database.findToolById(id);
    if (!tool) return null;
    tool.approvedHash = tool.schemaHash;
    tool.quarantined = false;
    if (isCore !== undefined) tool.isCore = isCore;
    const saved = await this.database.saveTool(tool);
    if (this.activeDiscoveredTools.has(saved.name)) this.activeDiscoveredTools.set(saved.name, saved);
    await this.notifyToolListChanged();
    return saved;
  }

  async quarantineTool(id: string): Promise<ToolRecord | null> {
    const tool = await this.database.findToolById(id);
    if (!tool) return null;
    tool.quarantined = true;
    const saved = await this.database.saveTool(tool);
    this.activeDiscoveredTools.delete(tool.name);
    await this.notifyToolListChanged();
    return saved;
  }

  isToolApprovedAndSafe(tool: ToolRecord): boolean {
    if (tool.quarantined) {
      return false;
    }
    if (!tool.approvedHash) {
      return false;
    }
    if (tool.approvedHash !== tool.schemaHash) {
      return false;
    }
    return true;
  }
}
