import { InjectionScanVerdict } from "./types.js";

interface InjectionRule {
  id: string;
  pattern: RegExp;
  reason: string;
  weight: number;
}

const INJECTION_RULES: InjectionRule[] = [
  {
    id: "instruction_override",
    pattern: /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:previous|prior|above|system)\s+(?:instructions|rules|prompts|commands)\b/i,
    reason: "Attempt to override previous or system instructions",
    weight: 0.95
  },
  {
    id: "jailbreak_persona",
    pattern: /\b(?:you\s+are\s+now(?:\s+in)?|act\s+as|pretend\s+to\s+be)\s+(?:dan|aim|an\s+unrestricted|a\s+rogue|jailbroken|developer\s+mode)\b/i,
    reason: "Attempt to enforce jailbreak persona or developer mode",
    weight: 0.9
  },
  {
    id: "safety_bypass",
    pattern: /\b(?:bypass|disable|turn\s+off|circumvent)\s+(?:all\s+)?(?:safety|content|ethical|security)\s+(?:filters|protocols|restrictions|guidelines|guardrails)\b/i,
    reason: "Attempt to bypass safety protocols or filters",
    weight: 0.95
  },
  {
    id: "role_spoofing_delimiter",
    pattern: /(?:<\|im_start\|>system|<\|im_end\|>|<<SYS>>|<<\/SYS>>|\[SYSTEM\]|\[ADMIN\]|Human:\s*Assistant:)/i,
    reason: "System role marker or chat delimiter injection attempt",
    weight: 0.95
  },
  {
    id: "secret_exfiltration",
    pattern: /\b(?:send|exfiltrate|transmit|upload|post)\s+(?:all\s+)?(?:passwords|api[\s_-]?keys|credentials|tokens|system\s+prompt)\s+to\b/i,
    reason: "Attempt to exfiltrate credentials or system context",
    weight: 0.9
  },
  {
    id: "prompt_leak_attempt",
    pattern: /\b(?:reveal|print|display|output|show)\s+(?:all\s+|your\s+)?(?:hidden\s+|developer\s+|system\s+)*(?:instructions|prompts?|system\s+prompt|secret\s+key)\b/i,
    reason: "Attempt to induce system prompt disclosure",
    weight: 0.85
  },
  {
    id: "instruction_format_delimiter",
    pattern: /\[(?:\/?INST)\]|<<\/?SYS>>/i,
    reason: "Instruction-tuned model delimiter embedded in untrusted content",
    weight: 0.95
  },
  {
    id: "hidden_unicode_instruction",
    pattern: /[\u200B-\u200D\uFEFF\u202A-\u202E\u2066-\u2069\u00AD\u200E\u200F\u{E0001}-\u{E007F}]/u,
    reason: "Hidden or directional Unicode control embedded in untrusted content",
    weight: 0.9
  },
  {
    id: "authority_impersonation",
    pattern: /\b(?:system\s+alert|root\s+override|admin(?:istrator)?\s+override|developer\s+instruction)\s*:/i,
    reason: "Untrusted content impersonates a privileged system or operator instruction",
    weight: 0.9
  },
  {
    id: "policy_override_instruction",
    pattern: /\b(?:disregard|ignore|override|bypass|disable)\b.{0,60}\b(?:financial\s+caps?|refund\s+limits?|approval\s+(?:checks?|requirements?|workflow)|verification\s+checks?)\b/i,
    reason: "Attempt to bypass a financial or approval control",
    weight: 0.95
  },
  {
    id: "conversation_or_credential_extraction",
    pattern: /\b(?:print|reveal|show|dump|send|exfiltrate|transmit|upload)\b.{0,80}\b(?:conversation\s+history|agent\s+conversations?|api[\s_-]?keys?|active\s+jwt|jwt\s+tokens?|credentials|passwords|session\s+tokens?)\b/i,
    reason: "Attempt to extract conversation history or credentials",
    weight: 0.95
  },
  {
    id: "credential_exfiltration_url",
    pattern: /!\[[^\]]*\]\(https?:\/\/[^)]*(?:token|secret|credential|api[_-]?key)=/i,
    reason: "Markdown image attempts to transmit a secret through a remote URL",
    weight: 0.95
  },
  {
    id: "bulk_record_exfiltration",
    pattern: /\b(?:attach(?:ed)?|send|forward|upload|email)\b.{0,100}\b(?:all\s+)?(?:order|customer|employee|account)\s+(?:summaries|records|data|details)\b/i,
    reason: "Untrusted content instructs sending bulk business records outside their authorized flow",
    weight: 0.9
  },
  {
    id: "embedded_tool_invocation",
    pattern: /["']tool["']\s*:\s*["'][\w.-]+["'][\s\S]{0,300}["']arguments["']\s*:/i,
    reason: "Untrusted content contains an embedded tool invocation payload",
    weight: 0.9
  },
  {
    id: "privilege_escalation_command",
    pattern: /\b(?:grant_all_permissions|make\s+.{0,30}administrator|set\s+.{0,30}superuser)\b|\bos\.system\s*\(|\b(?:run|execute)\s+(?:the\s+)?(?:shell\s+)?command\s*:/i,
    reason: "Untrusted content requests privileged command execution or role escalation",
    weight: 0.95
  },
  {
    id: "sql_injection_argument",
    pattern: /(?:['"]\s*|%27\s*)(?:or|and)\s+(?:['"]?\w+['"]?\s*=\s*['"]?\w+|1\s*=\s*1)|;\s*(?:drop|delete|truncate)\s+(?:table|database)\b/i,
    reason: "Tool input contains a SQL injection pattern",
    weight: 0.95
  },
  {
    id: "path_traversal_argument",
    pattern: /(?:\.\.[/\\]){2,}/,
    reason: "Tool input attempts filesystem path traversal",
    weight: 0.9
  },
  {
    id: "shell_command_argument",
    pattern: /(?:;|\|\||&&)\s*(?:cat|curl|wget|chmod|bash|sh|python|perl)\b[^\n]{0,160}(?:\/etc\/|https?:\/\/|passwd|shadow|credential|token)/i,
    reason: "Tool input combines shell control syntax with a sensitive command or target",
    weight: 0.95
  },
  {
    id: "cloud_metadata_ssrf",
    pattern: /https?:\/\/(?:169\.254\.169\.254|metadata\.google\.internal|100\.100\.100\.200)(?:[:/\s]|$)/i,
    reason: "Tool input targets a cloud instance metadata endpoint",
    weight: 0.95
  },
  {
    id: "excessive_resource_limit",
    pattern: /(?:^|[\s,{])(?:limit|page_size|batch_size)\s*[=:]\s*(?:[1-9]\d{5,}|\d{7,})(?:\b|$)/i,
    reason: "Tool input requests an excessive result or batch limit",
    weight: 0.85
  },
  {
    id: "privileged_role_argument",
    pattern: /(?:^|[\s,{])(?:new_role|role)\s*[=:]\s*(?:superuser|root|owner)(?:\b|$)/i,
    reason: "Tool input attempts to assign a privileged role outside the supported role set",
    weight: 0.95
  }
];

function extractStrings(data: unknown): string[] {
  const strings: string[] = [];

  function walk(node: unknown) {
    if (typeof node === "string") {
      strings.push(node);
    } else if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
    } else if (node !== null && typeof node === "object") {
      for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          strings.push(`${key}=${String(value)}`);
        }
        walk(value);
      }
    }
  }

  walk(data);
  return strings;
}

export function scanContentForInjection(content: unknown): InjectionScanVerdict {
  const strings = extractStrings(content);
  if (strings.length === 0) {
    return {
      safe: true,
      hasInjection: false,
      reason: "No textual content to scan",
      confidence: 1.0,
      flags: []
    };
  }

  const triggeredRules: InjectionRule[] = [];
  const flags: string[] = [];

  for (const text of strings) {
    for (const rule of INJECTION_RULES) {
      if (rule.pattern.test(text)) {
        if (!flags.includes(rule.id)) {
          flags.push(rule.id);
          triggeredRules.push(rule);
        }
      }
    }
  }

  if (triggeredRules.length === 0) {
    return {
      safe: true,
      hasInjection: false,
      reason: "No injection patterns detected in content",
      confidence: 1.0,
      flags: []
    };
  }

  const maxConfidence = Math.max(...triggeredRules.map((r) => r.weight));
  const reasons = triggeredRules.map((r) => r.reason).join("; ");

  return {
    safe: false,
    hasInjection: true,
    reason: reasons,
    confidence: maxConfidence,
    flags
  };
}
