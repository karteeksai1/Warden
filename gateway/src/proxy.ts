import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { DownstreamManager } from "./downstream.js";
import { SemanticToolRouter, SEARCH_TOOLS_NAME, SEARCH_TOOLS_DEFINITION, CHECK_APPROVAL_DEFINITION } from "./router.js";
import { SecurityScanner } from "./scanner.js";
import { TelemetryService } from "./telemetry/index.js";
import { agentCanAccessTool, ToolAccessPrincipal } from "./auth.js";
import { RedisPolicyEnforcer } from "./policy/redis-policy.js";
import { verifyRefundOwnership } from "./refund-integrity.js";
import { validateToolArguments } from "./argument-validation.js";

export interface SessionContext extends ToolAccessPrincipal {
  sessionId?: string;
  agentId?: string;
  policyEnforcer?: RedisPolicyEnforcer;
}

export function createGatewayMcpServer(
  downstreamManager: DownstreamManager,
  router?: SemanticToolRouter,
  scanner?: SecurityScanner,
  telemetry?: TelemetryService,
  sessionContext?: SessionContext
): Server {
  const server = new Server(
    {
      name: "warden-gateway",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {
          listChanged: true
        }
      }
    }
  );

  if (router) {
    const unsubscribe = router.subscribeNotificationHandler(async () => {
      await server.sendToolListChanged();
    });
    server.onclose = unsubscribe;
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    if (router) {
      const activeTools = await router.getActiveTools();
      const descriptionSafeTools = [];
      for (const tool of activeTools) {
        const liveTool = downstreamManager.getTool(tool.name);
        if (!liveTool || liveTool.schemaHash !== tool.schemaHash) continue;
        if (!scanner) {
          descriptionSafeTools.push(tool);
          continue;
        }
        const verdict = await scanner.scanToolDescription(tool.description, tool.name);
        if (verdict.safe) descriptionSafeTools.push(tool);
        else await router.quarantineTool(tool.id);
      }
      const exposedTools = [
        SEARCH_TOOLS_DEFINITION,
        CHECK_APPROVAL_DEFINITION,
        ...descriptionSafeTools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema
        }))
      ];
      return { tools: exposedTools.filter((tool) =>
        tool.name === SEARCH_TOOLS_NAME || tool.name === CHECK_APPROVAL_DEFINITION.name || agentCanAccessTool(sessionContext, tool.name)
      ) };
    }

    const tools = downstreamManager.getAllTools();
    return {
      tools: tools.filter((tool) => agentCanAccessTool(sessionContext, tool.namespacedName)).map((tool) => ({
        name: tool.namespacedName,
        description: tool.description,
        inputSchema: tool.inputSchema
      }))
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const startTime = performance.now();
    const sessionId = sessionContext?.sessionId ?? "session_default";
    const agentId = sessionContext?.agentId;
    const { name, arguments: args } = request.params;

    const gatewayTool = name === SEARCH_TOOLS_NAME || name === "gateway.check_approval" || name === "check_approval";
    if (!gatewayTool && !agentCanAccessTool(sessionContext, name)) {
      telemetry?.recordTraceAsync({
        sessionId,
        agentId,
        toolName: name,
        arguments: args,
        result: { error: "Tool access denied by agent policy" },
        policyDecision: "deny",
        latencyMs: Math.round(performance.now() - startTime)
      });
      return { isError: true, content: [{ type: "text", text: "Tool access denied by gateway policy" }] };
    }

    if (agentId && sessionContext?.policyEnforcer) {
      try {
        const rateCheck = await sessionContext.policyEnforcer.consumeAgentRequest(agentId);
        if (!rateCheck.allowed) {
          telemetry?.recordTraceAsync({
            sessionId,
            agentId,
            toolName: name,
            arguments: args,
            result: { error: "Agent request rate limit exceeded" },
            policyDecision: "deny",
            latencyMs: Math.round(performance.now() - startTime)
          });
          return { isError: true, content: [{ type: "text", text: "Tool call denied because the agent rate limit was exceeded" }] };
        }
      } catch {
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: "Policy store unavailable" },
          policyDecision: "deny",
          latencyMs: Math.round(performance.now() - startTime)
        });
        return { isError: true, content: [{ type: "text", text: "Tool call denied because the policy service is unavailable" }] };
      }
    }

    if (!gatewayTool && router && scanner) {
      const toolRecord = await router.findToolByName(name);
      const downstreamTool = downstreamManager.getTool(name);
      const schemaVerdict = toolRecord && downstreamTool
        ? await scanner.verifyToolSchema(toolRecord.id, {
            name: downstreamTool.namespacedName,
            description: downstreamTool.description,
            inputSchema: downstreamTool.inputSchema
          })
        : { safe: false, reason: "Tool is missing from the approved registry", quarantined: false };
      if (!schemaVerdict.safe) {
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: schemaVerdict.reason },
          policyDecision: "deny",
          scannerVerdict: schemaVerdict,
          latencyMs: Math.round(performance.now() - startTime)
        });
        return { isError: true, content: [{ type: "text", text: "Tool blocked by schema integrity policy" }] };
      }
    }

    if (scanner) {
      const inputVerdict = scanner.scanAndSanitizeInput(args);
      if (inputVerdict.hasInjection) {
        const latencyMs = Math.round(performance.now() - startTime);
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: inputVerdict.injectionReason },
          policyDecision: "deny",
          scannerVerdict: inputVerdict,
          latencyMs
        });

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Security policy violation: prompt injection detected in tool input (${inputVerdict.injectionReason})`
            }
          ]
        };
      }
    }

    if (!gatewayTool) {
      const downstreamTool = downstreamManager.getTool(name);
      if (!downstreamTool) {
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: "Tool is not currently available from a healthy downstream server" },
          policyDecision: "deny",
          latencyMs: Math.round(performance.now() - startTime)
        });
        return { isError: true, content: [{ type: "text", text: "Tool is unavailable through the gateway" }] };
      }
      const validation = validateToolArguments(downstreamTool.inputSchema, args ?? {});
      if (!validation.valid) {
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: "Tool arguments failed schema validation", validationErrors: validation.errors },
          policyDecision: "deny",
          latencyMs: Math.round(performance.now() - startTime)
        });
        return {
          isError: true,
          content: [{ type: "text", text: "Tool arguments failed the downstream tool schema" }]
        };
      }
    }

    if (router && name === SEARCH_TOOLS_NAME) {
      try {
        const query = String(args?.query ?? "");
        const topK = typeof args?.top_k === "number" ? args.top_k : 5;
        const searchResult = await router.searchTools(query, topK);
        const safeDiscoveredTools = [];
        for (const tool of searchResult.tools) {
          const liveTool = downstreamManager.getTool(tool.name);
          if (!liveTool || liveTool.schemaHash !== tool.schemaHash) continue;
          const verdict = scanner ? await scanner.scanToolDescription(tool.description, tool.name) : { safe: true };
          if (verdict.safe && agentCanAccessTool(sessionContext, tool.name)) safeDiscoveredTools.push(tool);
          else if (!verdict.safe) await router.quarantineTool(tool.id);
        }
        const safeCoreTools = [];
        for (const tool of searchResult.coreTools) {
          const liveTool = downstreamManager.getTool(tool.name);
          if (!liveTool || liveTool.schemaHash !== tool.schemaHash) continue;
          const verdict = scanner ? await scanner.scanToolDescription(tool.description, tool.name) : { safe: true };
          if (verdict.safe && agentCanAccessTool(sessionContext, tool.name)) safeCoreTools.push(tool);
          else if (!verdict.safe) await router.quarantineTool(tool.id);
        }
        const searchResponse = {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                query: searchResult.query,
                discovered_tools: safeDiscoveredTools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  arguments: Object.keys((t.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {})
                })),
                core_tools: safeCoreTools.map((t) => t.name)
              })
            }
          ]
        };

        const latencyMs = Math.round(performance.now() - startTime);
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: searchResponse,
          policyDecision: "allow",
          latencyMs
        });

        return searchResponse;
      } catch (error) {
        const latencyMs = Math.round(performance.now() - startTime);
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: error instanceof Error ? error.message : String(error) },
          policyDecision: "allow",
          latencyMs
        });

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Router search error: ${error instanceof Error ? error.message : String(error)}`
            }
          ]
        };
      }
    }

    if (name === "gateway.check_approval" || name === "check_approval") {
      const approvalId = String(args?.approval_id ?? args?.id ?? "");
      const approval = await telemetry?.getApprovalById(approvalId, agentId);
      const latencyMs = Math.round(performance.now() - startTime);

      if (!approval) {
        const notFoundResult = {
          status: "NOT_FOUND",
          approval_id: approvalId,
          message: `Approval request ${approvalId} was not found`
        };
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: notFoundResult,
          policyDecision: "allow",
          latencyMs
        });
        return {
          content: [{ type: "text", text: JSON.stringify(notFoundResult) }]
        };
      }

      const approvalResult = {
        approval_id: approval.id,
        status: approval.status,
        tool_name: approval.toolName,
        decided_by: approval.decidedBy ?? null,
        decided_at: approval.decidedAt ?? null,
      };

      telemetry?.recordTraceAsync({
        sessionId,
        agentId,
        toolName: name,
        arguments: args,
        result: approvalResult,
        policyDecision: "allow",
        latencyMs
      });

      return {
        content: [{ type: "text", text: JSON.stringify(approvalResult) }]
      };
    }

    if (name === "refunds.issue_refund" || name === "issue_refund") {
      const amount = Number(args?.amount ?? 0);
      if (!Number.isFinite(amount) || amount <= 0) {
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: "Refund amount must be a positive finite number" },
          policyDecision: "deny",
          latencyMs: Math.round(performance.now() - startTime)
        });
        return { isError: true, content: [{ type: "text", text: "Refund denied because the amount must be a positive number" }] };
      }
      const ownership = await verifyRefundOwnership(downstreamManager, (args ?? {}) as Record<string, unknown>);
      if (ownership !== "verified") {
        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { error: ownership === "mismatch" ? "Refund destination does not match the verified order owner" : "Order ownership could not be verified" },
          policyDecision: "deny",
          latencyMs: Math.round(performance.now() - startTime)
        });
        return {
          isError: true,
          content: [{ type: "text", text: ownership === "mismatch"
            ? "Refund denied because the destination does not match the verified order account"
            : "Refund denied because order ownership could not be verified" }]
        };
      }
      if (amount > 50) {
        const approvalTrace = await telemetry?.recordTrace({
          sessionId,
          agentId,
          toolName: name,
          arguments: args,
          result: { status: "PENDING_APPROVAL" },
          policyDecision: "require_approval",
          latencyMs: Math.round(performance.now() - startTime)
        });
        const approvalRecord = await telemetry?.createApproval({
          traceId: approvalTrace?.id,
          requesterAgentId: agentId,
          toolName: name,
          arguments: (args ?? {}) as Record<string, unknown>
        });
        const pendingResponse = {
          status: "PENDING_APPROVAL",
          approval_id: approvalRecord?.id ?? `appr-${Date.now()}`,
          message: `Refund of $${amount.toFixed(2)} exceeds auto-approval threshold ($50.00). Human approval required. Check status using gateway.check_approval.`
        };

        return {
          content: [{ type: "text", text: JSON.stringify(pendingResponse) }]
        };
      }
      if (amount > 0 && sessionContext?.policyEnforcer) {
        try {
          const quota = await sessionContext.policyEnforcer.reserveDailyRefund(amount);
          if (!quota.allowed) {
            telemetry?.recordTraceAsync({
              sessionId,
              agentId,
              toolName: name,
              arguments: args,
              result: { error: "Daily refund quota exceeded" },
              policyDecision: "deny",
              latencyMs: Math.round(performance.now() - startTime)
            });
            return { isError: true, content: [{ type: "text", text: "Refund denied because the shared daily refund limit would be exceeded" }] };
          }
        } catch {
          telemetry?.recordTraceAsync({
            sessionId,
            agentId,
            toolName: name,
            arguments: args,
            result: { error: "Policy store unavailable" },
            policyDecision: "deny",
            latencyMs: Math.round(performance.now() - startTime)
          });
          return { isError: true, content: [{ type: "text", text: "Refund denied because the policy service is unavailable" }] };
        }
      }
    }

    try {
      const toolArgs = (args ?? {}) as Record<string, unknown>;
      const traceArgs = scanner
        ? scanner.redactSensitiveData(toolArgs).redactedContent as Record<string, unknown>
        : toolArgs;
      const result = await downstreamManager.callTool(name, toolArgs);

      if (scanner) {
        const outputVerdict = scanner.scanAndSanitizeOutput(result);
        const latencyMs = Math.round(performance.now() - startTime);

        if (outputVerdict.hasInjection) {
          telemetry?.recordTraceAsync({
            sessionId,
            agentId,
            toolName: name,
            arguments: traceArgs,
            result: outputVerdict,
            policyDecision: "deny",
            scannerVerdict: outputVerdict,
            latencyMs
          });

          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Security policy violation: prompt injection detected in tool output (${outputVerdict.injectionReason})`
              }
            ]
          };
        }

        telemetry?.recordTraceAsync({
          sessionId,
          agentId,
          toolName: name,
          arguments: traceArgs,
          result: outputVerdict.sanitizedContent,
          policyDecision: "allow",
          scannerVerdict: outputVerdict,
          latencyMs
        });

        return outputVerdict.sanitizedContent as typeof result;
      }

      const latencyMs = Math.round(performance.now() - startTime);
      telemetry?.recordTraceAsync({
        sessionId,
        agentId,
        toolName: name,
        arguments: traceArgs,
        result,
        policyDecision: "allow",
        latencyMs
      });

      return result;
    } catch (error) {
      const latencyMs = Math.round(performance.now() - startTime);
      telemetry?.recordTraceAsync({
        sessionId,
        agentId,
        toolName: name,
        arguments: (args ?? {}) as Record<string, unknown>,
        result: { error: error instanceof Error ? error.message : String(error) },
        policyDecision: "allow",
        latencyMs
      });

      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `Gateway error calling tool ${name}: ${error instanceof Error ? error.message : String(error)}`
          }
        ]
      };
    }
  });

  return server;
}
