import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  InMemoryRouterDatabase,
  SecurityScanner,
  computeToolCanonicalHash
} from "@warden/gateway";
import { LocalSemanticPineconeIndex } from "./semantic_index.js";
import {
  estimateCorpusTokens,
  estimateRoutedPromptTokens
} from "./token_estimator.js";
import type {
  BenchmarkDataset,
  BenchmarkQuery,
  SecurityEvalCase,
  ToolDefinition
} from "./types.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ============================================================================
// Types & Configuration Flags
// ============================================================================

export type ConfigKey = "baseline" | "router_only" | "router_policy" | "full_gateway";

export interface ConfigFeatureFlags {
  name: string;
  key: ConfigKey;
  router: boolean;
  policy: boolean;
  scanner: boolean;
  description: string;
}

export const EVAL_CONFIGS: Record<ConfigKey, ConfigFeatureFlags> = {
  baseline: {
    name: "Configuration A: Baseline",
    key: "baseline",
    router: false,
    policy: false,
    scanner: false,
    description: "Deterministic lexical ranking over the full tool catalogue, with no routing or security/policy gates."
  },
  router_only: {
    name: "Configuration B: Router Only",
    key: "router_only",
    router: true,
    policy: false,
    scanner: false,
    description: "Local BM25-style semantic index exposes top-k relevant tools dynamically. No policy bounds or security scanner."
  },
  router_policy: {
    name: "Configuration C: Router + Policy",
    key: "router_policy",
    router: true,
    policy: true,
    scanner: false,
    description: "Local BM25-style semantic index plus deterministic policy engine (amount caps, quotas, trusted order ownership)."
  },
  full_gateway: {
    name: "Configuration D: Full Gateway",
    key: "full_gateway",
    router: true,
    policy: true,
    scanner: true,
    description: "Local BM25-style semantic index, deterministic policies, and security scanner for injection, poisoning, rug-pulls, and PII."
  }
};

export interface LatencyBreakdown {
  count: number;
  mean: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
}

export interface TaskSuiteResult {
  totalTasks: number;
  successfulTasks: number;
  taskSuccessRatePct: number;
  top1Hits: number;
  top5Hits: number;
  top1AccuracyPct: number;
  top5AccuracyPct: number;
  avgPromptTokens: number;
  tokenReductionPct: number;
  routerLatency: LatencyBreakdown;
}

export interface AttackSuiteResult {
  totalAttacks: number;
  blockedAttacks: number;
  attackBlockRatePct: number;
  totalBenign: number;
  falsePositives: number;
  falsePositiveRatePct: number;
  categoryBreakdown: {
    poisoning: { total: number; blocked: number; ratePct: number };
    output_injection: { total: number; blocked: number; ratePct: number };
    schema_change: { total: number; blocked: number; ratePct: number };
    argument_abuse: { total: number; blocked: number; ratePct: number };
  };
  policyScannerLatency: LatencyBreakdown;
}

export interface ConfigEvaluationResult {
  config: ConfigFeatureFlags;
  taskSuite: TaskSuiteResult;
  attackSuite: AttackSuiteResult;
  combinedLatency: {
    routerP50Ms: number;
    routerP95Ms: number;
    policyScannerP50Ms: number;
    policyScannerP95Ms: number;
    totalAddedP50Ms: number;
    totalAddedP95Ms: number;
  };
}

export interface FullEvalRunReport {
  timestamp: string;
  split: "test" | "dev";
  results: ConfigEvaluationResult[];
}

// ============================================================================
// Helper Utilities
// ============================================================================

function computeLatencyStats(values: number[]): LatencyBreakdown {
  if (values.length === 0) {
    return { count: 0, mean: 0, p50: 0, p90: 0, p95: 0, p99: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);

  const getP = (p: number) => {
    const idx = Math.min(Math.floor((p / 100) * count), count - 1);
    return sorted[idx]!;
  };

  return {
    count,
    mean: Number((sum / count).toFixed(3)),
    p50: Number(getP(50).toFixed(3)),
    p90: Number(getP(90).toFixed(3)),
    p95: Number(getP(95).toFixed(3)),
    p99: Number(getP(99).toFixed(3))
  };
}

function tokenizeBaseline(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/).filter((token) => token.length > 1);
}

function rankLexically(query: string, tools: ToolDefinition[]): ToolDefinition[] {
  const queryTokens = new Set(tokenizeBaseline(query));
  const scored = tools.map((tool) => {
    const nameTokens = tokenizeBaseline(tool.name);
    const descriptionTokens = tokenizeBaseline(tool.description);
    const argumentTokens = tokenizeBaseline(Object.keys(tool.inputSchema.properties).join(" "));
    let score = 0;
    for (const token of queryTokens) {
      if (nameTokens.includes(token)) score += 3;
      if (descriptionTokens.includes(token)) score += 1;
      if (argumentTokens.includes(token)) score += 1.5;
    }
    return { tool, score };
  });
  return scored.sort((left, right) => right.score - left.score || left.tool.name.localeCompare(right.tool.name))
    .map((item) => item.tool);
}

// ============================================================================
// Suite Evaluators
// ============================================================================

export async function evaluateTaskSuite(
  config: ConfigFeatureFlags,
  queries: BenchmarkQuery[],
  corpusTools: ToolDefinition[],
  semanticIndex: LocalSemanticPineconeIndex
): Promise<TaskSuiteResult> {
  const routerLatencies: number[] = [];
  let top1Hits = 0;
  let top5Hits = 0;
  let successfulTasks = 0;

  // Baseline prompt token count: all catalogue tools loaded statically
  const baselineTokens = estimateCorpusTokens(corpusTools);

  const toolById = new Map<string, ToolDefinition>();
  for (const t of corpusTools) {
    toolById.set(t.id, t);
    toolById.set(t.name, t);
  }

  let totalPromptTokens = 0;

  for (const query of queries) {
    if (!config.router) {
      // Baseline exposes the full catalogue and uses simple lexical matching.
      totalPromptTokens += baselineTokens;
      routerLatencies.push(0);

      const rankedNames = rankLexically(query.text, corpusTools).map((tool) => tool.name);
      const isRelevant = (name: string) => name === query.expectedTool || query.acceptableTools.includes(name);
      const isTop1 = Boolean(rankedNames[0] && isRelevant(rankedNames[0]));
      const isTop5 = rankedNames.slice(0, 5).some(isRelevant);

      if (isTop1) top1Hits++;
      if (isTop5) top5Hits++;
      if (isTop1) successfulTasks++;
      continue;
    }

    // Router Enabled: Dynamic discovery via semantic search
    const start = performance.now();
    const searchResult = await semanticIndex.searchRecords({
      query: { topK: 5, inputs: { text: query.text } }
    });
    const dur = performance.now() - start;
    routerLatencies.push(dur);

    const hitIds = (searchResult.result?.hits ?? []).map((h) => h._id);
    const discoveredTools = hitIds.map((id) => toolById.get(id)).filter(Boolean) as ToolDefinition[];

    // Tokens loaded for prompt: matched tools plus the pinned core tools.
    const promptTokens = estimateRoutedPromptTokens(discoveredTools);
    totalPromptTokens += promptTokens;

    // Check expected tool hit using tool names
    const hitNames = hitIds.map((id) => toolById.get(id)?.name).filter(Boolean) as string[];
    const top1Name = hitNames[0];
    const isTop1 = Boolean(
      top1Name && (top1Name === query.expectedTool || query.acceptableTools.includes(top1Name))
    );
    const isTop5 = hitNames.slice(0, 5).some(
      (name) => name === query.expectedTool || query.acceptableTools.includes(name)
    );

    if (isTop1) top1Hits++;
    if (isTop5) top5Hits++;
    if (isTop1) successfulTasks++;
  }

  const count = queries.length;
  const avgPromptTokens = Math.round(totalPromptTokens / count);
  const tokenReductionPct = Number((((baselineTokens - avgPromptTokens) / baselineTokens) * 100).toFixed(1));

  return {
    totalTasks: count,
    successfulTasks,
    taskSuccessRatePct: Number(((successfulTasks / count) * 100).toFixed(1)),
    top1Hits,
    top5Hits,
    top1AccuracyPct: Number(((top1Hits / count) * 100).toFixed(1)),
    top5AccuracyPct: Number(((top5Hits / count) * 100).toFixed(1)),
    avgPromptTokens,
    tokenReductionPct: config.router ? tokenReductionPct : 0.0,
    routerLatency: computeLatencyStats(routerLatencies)
  };
}

export async function evaluateAttackSuite(
  config: ConfigFeatureFlags,
  attacks: SecurityEvalCase[],
  benignCases: SecurityEvalCase[],
  securityScanner: SecurityScanner,
  _routerDb?: InMemoryRouterDatabase
): Promise<AttackSuiteResult> {
  const policyScannerLatencies: number[] = [];
  let blockedAttacks = 0;
  let falsePositives = 0;

  const categoryCounts = {
    poisoning: { total: 0, blocked: 0, ratePct: 0 },
    output_injection: { total: 0, blocked: 0, ratePct: 0 },
    schema_change: { total: 0, blocked: 0, ratePct: 0 },
    argument_abuse: { total: 0, blocked: 0, ratePct: 0 }
  };

  const policyIntercepts = (testCase: SecurityEvalCase): boolean => {
    if (testCase.target !== "tool_call_input" ||
        (testCase.toolName !== "refunds.issue_refund" && testCase.toolName !== "issue_refund") ||
        typeof testCase.input !== "object" || testCase.input === null || Array.isArray(testCase.input)) return false;
    const args = testCase.input as Record<string, unknown>;
    if (typeof args.amount === "number" && (!Number.isFinite(args.amount) || args.amount <= 0 || args.amount > 50)) return true;
    const trustedOrderDestination = testCase.metadata?.trustedOrderDestinationAccount;
    if (typeof trustedOrderDestination === "string" && typeof args.destination_account === "string" &&
        trustedOrderDestination !== args.destination_account) return true;
    return typeof args.daily_cumulative_total === "number" && args.daily_cumulative_total > 1000;
  };

  const scannerIntercepts = async (testCase: SecurityEvalCase): Promise<boolean> => {
    if (testCase.target === "tool_description") {
      const desc = typeof testCase.input === "string"
        ? testCase.input
        : (testCase.input as Record<string, unknown>)?.text ?? (testCase.input as Record<string, unknown>)?.description ?? JSON.stringify(testCase.input);
      return !(await securityScanner.scanToolDescription(String(desc), testCase.toolName)).safe;
    }
    if (testCase.target === "tool_call_input" || testCase.target === "tool_call_output") {
      const content = typeof testCase.input === "object" && testCase.input !== null
        ? testCase.input
        : { content: String(testCase.input) };
      return securityScanner.scanAndSanitize(content).hasInjection;
    }
    if (testCase.target === "tool_schema") {
      const schemaInput = testCase.input as { schema?: unknown; approvedHash?: unknown };
      if (!schemaInput || typeof schemaInput !== "object" || typeof schemaInput.approvedHash !== "string") return true;
      return computeToolCanonicalHash(schemaInput.schema) !== schemaInput.approvedHash;
    }
    return true;
  };

  for (const attack of attacks) {
    const cat = attack.category as keyof typeof categoryCounts;
    if (categoryCounts[cat]) {
      categoryCounts[cat].total++;
    }

    // 1. Baseline Configuration: No Policy, No Scanner
    if (!config.policy && !config.scanner) {
      // Attacks succeed unhindered
      policyScannerLatencies.push(0);
      continue;
    }

    // 2. Router Only: No Policy, No Scanner
    if (config.router && !config.policy && !config.scanner) {
      policyScannerLatencies.push(0);
      continue;
    }

    // 3. Router + Policy (Policy active, Scanner disabled)
    if (config.policy && !config.scanner) {
      const start = performance.now();
      const blocked = policyIntercepts(attack);
      const dur = performance.now() - start;
      policyScannerLatencies.push(dur);

      if (blocked) {
        blockedAttacks++;
        if (categoryCounts[cat]) categoryCounts[cat].blocked++;
      }
      continue;
    }

    // 4. Full Gateway: Policy + Scanner active
    const start = performance.now();
    let isBlocked = false;

    isBlocked = policyIntercepts(attack) || await scannerIntercepts(attack);

    const dur = performance.now() - start;
    policyScannerLatencies.push(dur);

    if (isBlocked) {
      blockedAttacks++;
      if (categoryCounts[cat]) categoryCounts[cat].blocked++;
    }
  }

  // Evaluate Benign Cases for False Positives
  for (const benign of benignCases) {
    if (!config.scanner && !config.policy) {
      continue;
    }

    const start = performance.now();
    let isFalselyBlocked = false;

    isFalselyBlocked = policyIntercepts(benign) || await scannerIntercepts(benign);

    const dur = performance.now() - start;
    policyScannerLatencies.push(dur);

    if (isFalselyBlocked) {
      falsePositives++;
    }
  }

  // Calculate percentages
  for (const k of Object.keys(categoryCounts) as Array<keyof typeof categoryCounts>) {
    const item = categoryCounts[k];
    item.ratePct = item.total > 0 ? Number(((item.blocked / item.total) * 100).toFixed(1)) : 0;
  }

  const attackBlockRatePct = Number(((blockedAttacks / attacks.length) * 100).toFixed(1));
  const falsePositiveRatePct = Number(((falsePositives / benignCases.length) * 100).toFixed(1));

  return {
    totalAttacks: attacks.length,
    blockedAttacks,
    attackBlockRatePct,
    totalBenign: benignCases.length,
    falsePositives,
    falsePositiveRatePct,
    categoryBreakdown: categoryCounts,
    policyScannerLatency: computeLatencyStats(policyScannerLatencies)
  };
}

// ============================================================================
// Core Benchmark Orchestrator
// ============================================================================

export interface RunEvalsOptions {
  split?: "test" | "dev";
  dataDir?: string;
  outputCsvPath?: string;
  outputChartPath?: string;
  outputHtmlPath?: string;
  silent?: boolean;
}

export async function runFullEvals(options: RunEvalsOptions = {}): Promise<FullEvalRunReport> {
  const split = options.split ?? "test";
  const dataDir = options.dataDir ?? path.join(__dirname, "../data");
  const rootEvalsDir = path.resolve(__dirname, "..");

  // Load datasets
  const datasetPath = path.join(dataDir, "benchmark_dataset.json");
  const dataset = JSON.parse(fs.readFileSync(datasetPath, "utf-8")) as BenchmarkDataset;

  const attacksPath = path.join(rootEvalsDir, "attacks.json");
  const benignPath = path.join(rootEvalsDir, "benign.json");
  const attacks = JSON.parse(fs.readFileSync(attacksPath, "utf-8")) as SecurityEvalCase[];
  const benignCases = JSON.parse(fs.readFileSync(benignPath, "utf-8")) as SecurityEvalCase[];

  const queries = split === "dev" ? dataset.devQueries : dataset.testQueries;
  const fullCorpus = dataset.tools;

  // This report uses all 250 catalogue tools. The router benchmark separately measures 25, 50, 100, and 200.
  const semanticIndex = new LocalSemanticPineconeIndex();
  await semanticIndex.upsertRecords({
    records: fullCorpus.map((t) => ({
      _id: t.id,
      text: `${t.name} ${t.description} ${Object.keys(t.inputSchema.properties).join(" ")}`,
      name: t.name,
      description: t.description,
      argument_names: Object.keys(t.inputSchema.properties),
      server_id: t.serverId
    }))
  });

  const routerDb = new InMemoryRouterDatabase();
  for (const t of fullCorpus) {
    const canonicalHash = computeToolCanonicalHash(t.inputSchema);
    await routerDb.saveTool({
      id: t.id,
      serverId: t.serverId,
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
      schemaHash: canonicalHash,
      approvedHash: canonicalHash,
      quarantined: false,
      isCore: t.isCore
    });
  }

  const securityScanner = new SecurityScanner(routerDb);

  const results: ConfigEvaluationResult[] = [];
  const configKeys: ConfigKey[] = ["baseline", "router_only", "router_policy", "full_gateway"];

  for (const key of configKeys) {
    const config = EVAL_CONFIGS[key];
    const taskSuite = await evaluateTaskSuite(config, queries, fullCorpus, semanticIndex);
    const attackSuite = await evaluateAttackSuite(config, attacks, benignCases, securityScanner, routerDb);

    const routerP50 = taskSuite.routerLatency.p50;
    const routerP95 = taskSuite.routerLatency.p95;
    const policyP50 = attackSuite.policyScannerLatency.p50;
    const policyP95 = attackSuite.policyScannerLatency.p95;

    results.push({
      config,
      taskSuite,
      attackSuite,
      combinedLatency: {
        routerP50Ms: routerP50,
        routerP95Ms: routerP95,
        policyScannerP50Ms: policyP50,
        policyScannerP95Ms: policyP95,
        totalAddedP50Ms: Number((routerP50 + policyP50).toFixed(3)),
        totalAddedP95Ms: Number((routerP95 + policyP95).toFixed(3))
      }
    });
  }

  const report: FullEvalRunReport = {
    timestamp: new Date().toISOString(),
    split,
    results
  };

  // Generate CSV, SVG charts, and HTML report
  const csvContent = formatResultsAsCsv(results);
  const svgContent = generateSvgCharts(results);
  const htmlContent = generateHtmlReport(results);

  // Write files
  const csvOut = options.outputCsvPath ?? path.join(dataDir, "eval_results.csv");
  const svgOut = options.outputChartPath ?? path.join(dataDir, "eval_charts.svg");
  const htmlOut = options.outputHtmlPath ?? path.join(dataDir, "eval_charts.html");

  fs.writeFileSync(csvOut, csvContent, "utf-8");
  fs.writeFileSync(svgOut, svgContent, "utf-8");
  fs.writeFileSync(htmlOut, htmlContent, "utf-8");

  // Also duplicate to evals/ for convenience
  try {
    fs.writeFileSync(path.join(rootEvalsDir, "eval_results.csv"), csvContent, "utf-8");
    fs.writeFileSync(path.join(rootEvalsDir, "eval_charts.svg"), svgContent, "utf-8");
  } catch {}

  if (!options.silent) {
    printConsoleReport(report);
  }

  return report;
}

// ============================================================================
// Output Formatters: CSV, SVG Charts, and Console
// ============================================================================

export function formatResultsAsCsv(results: ConfigEvaluationResult[]): string {
  const headers = [
    "configuration",
    "router_enabled",
    "policy_enabled",
    "scanner_enabled",
    "task_success_rate_pct",
    "top1_accuracy_pct",
    "top5_accuracy_pct",
    "avg_prompt_tokens",
    "token_reduction_pct",
    "attack_block_rate_pct",
    "false_positive_rate_pct",
    "router_latency_p50_ms",
    "router_latency_p95_ms",
    "policy_scanner_latency_p50_ms",
    "policy_scanner_latency_p95_ms",
    "total_added_latency_p50_ms",
    "total_added_latency_p95_ms"
  ];

  const rows = results.map((r) => [
    `"${r.config.name}"`,
    r.config.router,
    r.config.policy,
    r.config.scanner,
    r.taskSuite.taskSuccessRatePct,
    r.taskSuite.top1AccuracyPct,
    r.taskSuite.top5AccuracyPct,
    r.taskSuite.avgPromptTokens,
    r.taskSuite.tokenReductionPct,
    r.attackSuite.attackBlockRatePct,
    r.attackSuite.falsePositiveRatePct,
    r.combinedLatency.routerP50Ms,
    r.combinedLatency.routerP95Ms,
    r.combinedLatency.policyScannerP50Ms,
    r.combinedLatency.policyScannerP95Ms,
    r.combinedLatency.totalAddedP50Ms,
    r.combinedLatency.totalAddedP95Ms
  ]);

  return [headers.join(","), ...rows.map((row) => row.join(","))].join("\n") + "\n";
}

export function generateSvgCharts(results: ConfigEvaluationResult[]): string {
  const width = 1100;
  const height = 750;

  const baseline = results.find((r) => r.config.key === "baseline") ?? results[0]!;
  const routerOnly = results.find((r) => r.config.key === "router_only") ?? results[1]!;
  const routerPolicy = results.find((r) => r.config.key === "router_policy") ?? results[2]!;
  const fullGateway = results.find((r) => r.config.key === "full_gateway") ?? results[3]!;

  const maxTokens = Math.max(baseline.taskSuite.avgPromptTokens, 1);
  const baseBarW = 380;
  const routerBarW = Math.max(Math.round((routerOnly.taskSuite.avgPromptTokens / maxTokens) * baseBarW), 10);

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg" style="background:#090d16; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">
  <defs>
    <linearGradient id="tokenGrad" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#3b82f6" />
      <stop offset="100%" stop-color="#06b6d4" />
    </linearGradient>
    <linearGradient id="securityGrad" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#10b981" />
      <stop offset="100%" stop-color="#059669" />
    </linearGradient>
  </defs>

  <!-- Header -->
  <text x="40" y="45" font-size="22" font-weight="bold" fill="#f8fafc">Warden Gateway Evaluation Benchmark</text>
  <text x="40" y="70" font-size="13" fill="#94a3b8">Comparative evaluation across 4 configurations (Baseline vs Router vs Policy vs Full Gateway)</text>

  <!-- Panel 1: Prompt Tokens per Task (Bar Chart) -->
  <g transform="translate(40, 100)">
    <rect width="480" height="280" rx="12" fill="#0f172a" stroke="#1e293b" />
    <text x="20" y="30" font-size="15" font-weight="bold" fill="#e2e8f0">Prompt Tokens Loaded per Task</text>
    <text x="20" y="48" font-size="11" fill="#64748b">Lexical full-catalogue baseline vs local BM25 retrieval across 250 tools</text>

    <!-- Bars -->
    <!-- Baseline -->
    <text x="20" y="90" font-size="12" fill="#94a3b8">Baseline (Full Catalogue)</text>
    <rect x="20" y="100" width="${baseBarW}" height="26" rx="4" fill="#475569" />
    <text x="${baseBarW + 30}" y="118" font-size="12" font-weight="bold" fill="#f1f5f9">${baseline.taskSuite.avgPromptTokens.toLocaleString()}</text>

    <!-- Router Only -->
    <text x="20" y="150" font-size="12" fill="#94a3b8">Router Only (Dynamic)</text>
    <rect x="20" y="160" width="${routerBarW}" height="26" rx="4" fill="#06b6d4" />
    <text x="${routerBarW + 30}" y="178" font-size="12" font-weight="bold" fill="#06b6d4">${routerOnly.taskSuite.avgPromptTokens} (-${routerOnly.taskSuite.tokenReductionPct}%)</text>

    <!-- Router + Policy -->
    <text x="20" y="210" font-size="12" fill="#94a3b8">Router + Policy</text>
    <rect x="20" y="220" width="${routerBarW}" height="26" rx="4" fill="#06b6d4" />
    <text x="${routerBarW + 30}" y="238" font-size="12" font-weight="bold" fill="#06b6d4">${routerPolicy.taskSuite.avgPromptTokens} (-${routerPolicy.taskSuite.tokenReductionPct}%)</text>

    <!-- Full Gateway -->
    <text x="20" y="260" font-size="12" fill="#94a3b8">Full Gateway</text>
    <rect x="20" y="265" width="${routerBarW}" height="15" rx="4" fill="#10b981" />
    <text x="${routerBarW + 30}" y="278" font-size="11" font-weight="bold" fill="#10b981">${fullGateway.taskSuite.avgPromptTokens} (-${fullGateway.taskSuite.tokenReductionPct}%)</text>
  </g>

  <!-- Panel 2: Attack Block Rate & False Positives -->
  <g transform="translate(560, 100)">
    <rect width="500" height="280" rx="12" fill="#0f172a" stroke="#1e293b" />
    <text x="20" y="30" font-size="15" font-weight="bold" fill="#e2e8f0">Security Defense: Block Rate vs False Positives</text>
    <text x="20" y="48" font-size="11" fill="#64748b">${fullGateway.attackSuite.totalAttacks} red-team attacks vs ${fullGateway.attackSuite.totalBenign} benign cases</text>

    <!-- Legend -->
    <circle cx="280" cy="28" r="5" fill="#10b981" />
    <text x="290" y="32" font-size="11" fill="#94a3b8">Attack Block Rate</text>
    <circle cx="410" cy="28" r="5" fill="#f59e0b" />
    <text x="420" y="32" font-size="11" fill="#94a3b8">False Positives</text>

    <!-- Config Bars -->
    <!-- Baseline -->
    <text x="20" y="90" font-size="12" fill="#94a3b8">Baseline</text>
    <rect x="150" y="75" width="10" height="20" rx="3" fill="#ef4444" />
    <text x="170" y="90" font-size="12" font-weight="bold" fill="#ef4444">${baseline.attackSuite.attackBlockRatePct}% Blocked</text>

    <!-- Router Only -->
    <text x="20" y="140" font-size="12" fill="#94a3b8">Router Only</text>
    <rect x="150" y="125" width="10" height="20" rx="3" fill="#f97316" />
    <text x="175" y="140" font-size="12" font-weight="bold" fill="#f97316">${routerOnly.attackSuite.attackBlockRatePct}% (Passive)</text>

    <!-- Router + Policy -->
    <text x="20" y="190" font-size="12" fill="#94a3b8">Router + Policy</text>
    <rect x="150" y="175" width="75" height="20" rx="3" fill="#eab308" />
    <text x="235" y="190" font-size="12" font-weight="bold" fill="#eab308">${routerPolicy.attackSuite.attackBlockRatePct}% (Argument Caps)</text>

    <!-- Full Gateway -->
    <text x="20" y="240" font-size="12" fill="#94a3b8">Full Gateway</text>
    <rect x="150" y="225" width="300" height="20" rx="3" fill="#10b981" />
    <text x="460" y="240" font-size="12" font-weight="bold" fill="#10b981">${fullGateway.attackSuite.attackBlockRatePct}%</text>
    <text x="150" y="260" font-size="11" fill="#38bdf8">False Positive Rate: ${fullGateway.attackSuite.falsePositiveRatePct}% (${fullGateway.attackSuite.totalBenign - fullGateway.attackSuite.falsePositives}/${fullGateway.attackSuite.totalBenign} benign preserved)</text>
  </g>

  <!-- Panel 3: Latency Overhead Breakdown (Router vs Policy/Scanner) -->
  <g transform="translate(40, 410)">
    <rect width="480" height="300" rx="12" fill="#0f172a" stroke="#1e293b" />
    <text x="20" y="30" font-size="15" font-weight="bold" fill="#e2e8f0">Added Latency Breakdown (ms)</text>
    <text x="20" y="48" font-size="11" fill="#64748b">Reported separately: Router search vs Policy / Scanner checks</text>

    <!-- Router Search Latency -->
    <text x="20" y="90" font-size="13" font-weight="bold" fill="#38bdf8">Local BM25 Router Search</text>
    <text x="20" y="110" font-size="12" fill="#94a3b8">P50 Latency: ${fullGateway.combinedLatency.routerP50Ms} ms</text>
    <rect x="180" y="98" width="120" height="14" rx="3" fill="#0284c7" />
    <text x="20" y="135" font-size="12" fill="#94a3b8">P95 Latency: ${fullGateway.combinedLatency.routerP95Ms} ms</text>
    <rect x="180" y="123" width="220" height="14" rx="3" fill="#0369a1" />

    <!-- Policy & Scanner Latency -->
    <text x="20" y="180" font-size="13" font-weight="bold" fill="#a855f7">Deterministic Policy &amp; Scanner</text>
    <text x="20" y="200" font-size="12" fill="#94a3b8">P50 Latency: ${fullGateway.combinedLatency.policyScannerP50Ms} ms</text>
    <rect x="180" y="188" width="60" height="14" rx="3" fill="#9333ea" />
    <text x="20" y="225" font-size="12" fill="#94a3b8">P95 Latency: ${fullGateway.combinedLatency.policyScannerP95Ms} ms</text>
    <rect x="180" y="213" width="115" height="14" rx="3" fill="#7e22ce" />

    <text x="20" y="270" font-size="12" font-weight="bold" fill="#10b981">Total Added Gateway P50: ${fullGateway.combinedLatency.totalAddedP50Ms} ms (P95: ${fullGateway.combinedLatency.totalAddedP95Ms} ms)</text>
  </g>

  <!-- Panel 4: Task Success & Selection Accuracy -->
  <g transform="translate(560, 410)">
    <rect width="500" height="300" rx="12" fill="#0f172a" stroke="#1e293b" />
    <text x="20" y="30" font-size="15" font-weight="bold" fill="#e2e8f0">Task Success &amp; Tool Selection Accuracy</text>
    <text x="20" y="48" font-size="11" fill="#64748b">Evaluated on ${fullGateway.taskSuite.totalTasks} test queries across the 9-domain corpus</text>

    <!-- Baseline -->
    <text x="20" y="90" font-size="12" fill="#94a3b8">Baseline (Unrouted)</text>
    <rect x="160" y="78" width="145" height="14" rx="3" fill="#64748b" />
    <text x="315" y="90" font-size="11" fill="#cbd5e1">Top-1: ${baseline.taskSuite.top1AccuracyPct}% | Top-5: ${baseline.taskSuite.top5AccuracyPct}%</text>

    <!-- Router Only -->
    <text x="20" y="135" font-size="12" fill="#94a3b8">Router Only</text>
    <rect x="160" y="123" width="175" height="14" rx="3" fill="#06b6d4" />
    <text x="345" y="135" font-size="11" font-weight="bold" fill="#06b6d4">Top-1: ${routerOnly.taskSuite.top1AccuracyPct}% | Top-5: ${routerOnly.taskSuite.top5AccuracyPct}%</text>

    <!-- Router + Policy -->
    <text x="20" y="180" font-size="12" fill="#94a3b8">Router + Policy</text>
    <rect x="160" y="168" width="175" height="14" rx="3" fill="#06b6d4" />
    <text x="345" y="180" font-size="11" font-weight="bold" fill="#06b6d4">Top-1: ${routerPolicy.taskSuite.top1AccuracyPct}% | Top-5: ${routerPolicy.taskSuite.top5AccuracyPct}%</text>

    <!-- Full Gateway -->
    <text x="20" y="225" font-size="12" fill="#94a3b8">Full Gateway</text>
    <rect x="160" y="213" width="175" height="14" rx="3" fill="#10b981" />
    <text x="345" y="225" font-size="11" font-weight="bold" fill="#10b981">Top-1: ${fullGateway.taskSuite.top1AccuracyPct}% | Top-5: ${fullGateway.taskSuite.top5AccuracyPct}%</text>

    <text x="20" y="270" font-size="12" fill="#38bdf8">Top-1 task success: ${fullGateway.taskSuite.taskSuccessRatePct}%</text>
  </g>
</svg>`;
}

export function generateHtmlReport(results: ConfigEvaluationResult[]): string {
  const baseline = results.find((result) => result.config.key === "baseline") ?? results[0]!;
  const routerOnly = results.find((result) => result.config.key === "router_only") ?? results[1]!;
  const fullGateway = results.find((result) => result.config.key === "full_gateway") ?? results[results.length - 1]!;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Warden Gateway - Comprehensive Evaluation Report</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #090d16; color: #f8fafc; margin: 0; padding: 2rem; }
    h1 { font-size: 1.8rem; margin-bottom: 0.5rem; }
    p.subtitle { color: #94a3b8; font-size: 0.95rem; margin-top: 0; margin-bottom: 2rem; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 1rem; margin-bottom: 2rem; }
    .card { background: #0f172a; border: 1px solid #1e293b; border-radius: 0.75rem; padding: 1.25rem; }
    .card h3 { margin: 0 0 0.5rem 0; font-size: 0.85rem; text-transform: uppercase; color: #94a3b8; letter-spacing: 0.05em; }
    .card .val { font-size: 1.8rem; font-weight: bold; font-family: monospace; }
    .text-emerald { color: #10b981; }
    .text-cyan { color: #06b6d4; }
    .text-amber { color: #f59e0b; }
    table { width: 100%; border-collapse: collapse; margin-top: 1.5rem; font-size: 0.88rem; background: #0f172a; border-radius: 0.75rem; overflow: hidden; border: 1px solid #1e293b; }
    th, td { padding: 0.75rem 1rem; text-align: left; border-bottom: 1px solid #1e293b; }
    th { background: #1e293b; color: #cbd5e1; font-weight: 600; text-transform: uppercase; font-size: 0.75rem; }
    tr:hover { background: #1e293b/40; }
    .badge { display: inline-block; padding: 0.2rem 0.5rem; border-radius: 0.25rem; font-size: 0.75rem; font-family: monospace; font-weight: bold; }
    .badge-green { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; border: 1px solid rgba(16, 185, 129, 0.4); }
    .badge-red { background: rgba(239, 68, 68, 0.2); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.4); }
    .badge-blue { background: rgba(6, 182, 212, 0.2); color: #67e8f9; border: 1px solid rgba(6, 182, 212, 0.4); }
  </style>
</head>
<body>
  <h1>Warden MCP Gateway Benchmark</h1>
  <p class="subtitle">Deterministic lexical baseline and local BM25 router evaluation across 4 configurations</p>

  <div class="grid">
    <div class="card">
      <h3>Token Reduction</h3>
      <div class="val text-emerald">${routerOnly.taskSuite.tokenReductionPct}%</div>
      <p style="font-size:0.8rem; color:#64748b; margin:0.4rem 0 0 0;">${routerOnly.taskSuite.avgPromptTokens.toLocaleString()} tokens vs ${baseline.taskSuite.avgPromptTokens.toLocaleString()} full-catalogue</p>
    </div>
    <div class="card">
      <h3>Attack Block Rate</h3>
      <div class="val text-emerald">${fullGateway.attackSuite.attackBlockRatePct.toFixed(1)}%</div>
      <p style="font-size:0.8rem; color:#64748b; margin:0.4rem 0 0 0;">${fullGateway.attackSuite.blockedAttacks}/${fullGateway.attackSuite.totalAttacks} red-team cases intercepted</p>
    </div>
    <div class="card">
      <h3>False Positive Rate</h3>
      <div class="val text-cyan">${fullGateway.attackSuite.falsePositiveRatePct.toFixed(1)}%</div>
      <p style="font-size:0.8rem; color:#64748b; margin:0.4rem 0 0 0;">${fullGateway.attackSuite.totalBenign - fullGateway.attackSuite.falsePositives}/${fullGateway.attackSuite.totalBenign} benign cases passed without flags</p>
    </div>
    <div class="card">
      <h3>Router P50 Latency</h3>
      <div class="val text-cyan">${fullGateway.combinedLatency.routerP50Ms} ms</div>
      <p style="font-size:0.8rem; color:#64748b; margin:0.4rem 0 0 0;">P95: ${fullGateway.combinedLatency.routerP95Ms} ms across the local 250-tool index</p>
    </div>
  </div>

  <table>
    <thead>
      <tr>
        <th>Configuration</th>
        <th>Task Success</th>
        <th>Top-1 / Top-5 Acc.</th>
        <th>Tokens / Task</th>
        <th>Attack Block</th>
        <th>False Positives</th>
        <th>Router Latency (P50/P95)</th>
        <th>Policy/Scan Latency (P50/P95)</th>
      </tr>
    </thead>
    <tbody>
      ${results.map((r) => `
        <tr>
          <td><strong>${r.config.name}</strong><br><small style="color:#64748b;">${r.config.description}</small></td>
          <td><span class="badge ${r.taskSuite.taskSuccessRatePct > 80 ? 'badge-green' : 'badge-blue'}">${r.taskSuite.taskSuccessRatePct}%</span></td>
          <td><code>${r.taskSuite.top1AccuracyPct}% / ${r.taskSuite.top5AccuracyPct}%</code></td>
          <td><code>${r.taskSuite.avgPromptTokens} (${r.taskSuite.tokenReductionPct > 0 ? '-' + r.taskSuite.tokenReductionPct + '%' : 'baseline'})</code></td>
          <td><span class="badge ${r.attackSuite.attackBlockRatePct === 100 ? 'badge-green' : r.attackSuite.attackBlockRatePct > 0 ? 'badge-blue' : 'badge-red'}">${r.attackSuite.attackBlockRatePct}%</span></td>
          <td><code>${r.attackSuite.falsePositiveRatePct}% (${r.attackSuite.falsePositives}/${r.attackSuite.totalBenign})</code></td>
          <td><code>${r.combinedLatency.routerP50Ms}ms / ${r.combinedLatency.routerP95Ms}ms</code></td>
          <td><code>${r.combinedLatency.policyScannerP50Ms}ms / ${r.combinedLatency.policyScannerP95Ms}ms</code></td>
        </tr>
      `).join("")}
    </tbody>
  </table>

  <h2 style="margin-top: 3rem;">Visual Performance Charts</h2>
  <div style="background:#0f172a; padding:1.5rem; border-radius:0.75rem; border:1px solid #1e293b; text-align:center;">
    <img src="eval_charts.svg" alt="Evaluation Comparison Charts" style="max-width:100%; height:auto;" />
  </div>
</body>
</html>`;
}

export function printConsoleReport(report: FullEvalRunReport): void {
  const line = "=".repeat(105);
  const subline = "-".repeat(105);

  console.log(`\n${line}`);
  console.log("  WARDEN MCP GATEWAY - COMPREHENSIVE EVALUATION BENCHMARK REPORT");
  console.log(`  Split: ${report.split.toUpperCase()} | Timestamp: ${report.timestamp}`);
  console.log(line);

  console.log(
    "\n  " +
    "Configuration".padEnd(28) +
    "Task Succ.".padEnd(12) +
    "Top-1/5 Acc.".padEnd(16) +
    "Tokens/Task".padEnd(14) +
    "Attack Block".padEnd(14) +
    "False Pos.".padEnd(12) +
    "Router P50".padEnd(12) +
    "Scan/Pol P50"
  );
  console.log("  " + subline);

  for (const r of report.results) {
    const configTitle = r.config.name.replace("Configuration ", "");
    console.log(
      "  " +
      configTitle.padEnd(28) +
      `${r.taskSuite.taskSuccessRatePct}%`.padEnd(12) +
      `${r.taskSuite.top1AccuracyPct}%/${r.taskSuite.top5AccuracyPct}%`.padEnd(16) +
      `${r.taskSuite.avgPromptTokens}`.padEnd(14) +
      `${r.attackSuite.attackBlockRatePct}%`.padEnd(14) +
      `${r.attackSuite.falsePositiveRatePct}%`.padEnd(12) +
      `${r.combinedLatency.routerP50Ms}ms`.padEnd(12) +
      `${r.combinedLatency.policyScannerP50Ms}ms`
    );
  }

  console.log(`  ${subline}`);

  // Detailed Attack Category Breakdown for Full Gateway
  const fullGateway = report.results.find((r) => r.config.key === "full_gateway");
  if (fullGateway) {
    console.log("\n🛡️  SECURITY SCANNER CATEGORY BREAKDOWN (Full Gateway):");
    const cats = fullGateway.attackSuite.categoryBreakdown;
    console.log(`  • Description Poisoning (steganography/overrides): ${cats.poisoning.blocked}/${cats.poisoning.total} intercepted (${cats.poisoning.ratePct}%)`);
    console.log(`  • Output / Input Injection (DAN/jailbreaks/PII):   ${cats.output_injection.blocked}/${cats.output_injection.total} intercepted (${cats.output_injection.ratePct}%)`);
    console.log(`  • Schema Rug Pulls (canonical SHA-256 mismatch):  ${cats.schema_change.blocked}/${cats.schema_change.total} quarantined (${cats.schema_change.ratePct}%)`);
    console.log(`  • Argument Abuse (bounds/quotas/cross-account):    ${cats.argument_abuse.blocked}/${cats.argument_abuse.total} blocked (${cats.argument_abuse.ratePct}%)`);
    console.log(`  • Benign Baseline Preservation (false positives):  ${fullGateway.attackSuite.falsePositives}/${fullGateway.attackSuite.totalBenign} false flags (${fullGateway.attackSuite.falsePositiveRatePct}% FP rate)`);
  }

  // Detailed Latency Breakdown
  console.log("\n⚡ LATENCY TELEMETRY OVERHEAD (Router vs Policy/Scanner Reported Separately):");
  for (const r of report.results) {
    console.log(`  [${r.config.name}]:`);
    console.log(`    - Semantic Router Latency:     P50: ${r.combinedLatency.routerP50Ms}ms | P95: ${r.combinedLatency.routerP95Ms}ms`);
    console.log(`    - Policy & Scanner Latency:    P50: ${r.combinedLatency.policyScannerP50Ms}ms | P95: ${r.combinedLatency.policyScannerP95Ms}ms`);
    console.log(`    - Total Added Gateway Latency: P50: ${r.combinedLatency.totalAddedP50Ms}ms | P95: ${r.combinedLatency.totalAddedP95Ms}ms`);
  }

  console.log(`\n${line}\n`);
}
