# Warden: Enterprise MCP Gateway & Security Firewall

Warden is an enterprise-grade reverse proxy, security gateway, and governance layer positioned between AI agents (MCP clients) and downstream tool servers (MCP servers).

```
[ AI Agent (LangGraph / Claude / GPT) ]
                   │
                   ▼ (Streamable HTTP / SSE)
         ┌───────────────────┐
         │   Warden Gateway  │ ◄─── Upstash Redis & Neon Postgres
         └─────────┬─────────┘
   ┌───────────────┼───────────────┬──────────────┐
   ▼               ▼               ▼              ▼
[orders]       [refunds]         [kb]          [email]
(HTTP MCP)     (HTTP MCP)     (HTTP MCP)     (HTTP MCP / stdio)
```

---

## Key Capabilities

### 1. Dynamic Semantic Tool Routing
* **Problem:** Loading dozens or hundreds of tool schemas into every prompt causes severe context bloat, escalates token costs, dilutes model attention, and degrades tool selection accuracy.
* **Vector Indexing:** Tools are embedded into Pinecone using managed `llama-text-embed-v2` embeddings based on tool name, description, and parameter keys:
  ```
  Tool: {name}
  Description: {description}
  Arguments: {param1, param2, ...}
  ```
* **Search Execution:** Incoming queries are vectorized and matched in Pinecone. The matched tool IDs are joined against PostgreSQL: any tool that is quarantined (`quarantined = true`) or lacks an approved schema hash (`approved_hash === null` or `approved_hash !== schema_hash`) is filtered out before reaching the agent.
* **Core Tools vs. Dynamic Tools:** A small subset of critical tools is pinned as "core" and always returned, while specialized tools are dynamically resolved on demand.

### 2. Authentication & Key Management
* **SHA-256 Hashing:** Raw API keys are never stored in plaintext. They are hashed using SHA-256 upon creation and stored in `agents.api_key_hash`.
* **Credential Extraction:** Incoming requests provide keys via the `x-api-key` header or `Authorization: Bearer <key>`. Query-string credentials are rejected to prevent leakage through URLs, browser history, and access logs.
* **Middleware Enforcement:** Unauthenticated requests to MCP endpoints (`/sse`, `/message`) are rejected immediately with HTTP 401.
* **Distributed Policy Limits:** An atomic Redis token bucket limits MCP calls per authenticated agent. Refunds reserve against a shared UTC-day amount cap before direct execution or human-approved execution. Calls are denied when Redis policy checks are unavailable.

### 3. Multi-Layer Security Scanner
* **Tool Description Poisoning Detection:** Analyzes registered tool descriptions before publication:
  * Regex heuristics targeting instruction overrides (`ignore previous instructions`), system overrides (`admin override`), and developer jailbreaks (`DAN mode`, `unrestricted mode`).
  * Detection of zero-width and invisible Unicode characters (`\u200B`–`\u200D`, `\uFEFF`, bidirectional override controls).
  * Detection of hidden URLs and markdown exfiltration links.
  * Optional LLM-based secondary classifier for borderline or ambiguous cases.
* **Payload & Output Injection Scanner:** Scans both tool input arguments and downstream tool response payloads:
  * Detects instruction overrides and persona hijacking attempts.
  * Identifies chat template delimiters (`<|im_start|>system`, `<<SYS>>`, `[SYSTEM]`, `[ADMIN]`, `Human: Assistant:`).
  * Flags prompt leak and secret exfiltration attempts.
  * Detects targeted SQL injection, path traversal, shell command injection, cloud metadata SSRF, excessive batch limits, and privileged role assignment patterns.
* **PII & Secret Redaction:** Automatically sanitizes sensitive data from inputs and outputs before payloads reach the LLM:
  * Payment card numbers (validated with Luhn checksum algorithm).
  * Email addresses.
  * API keys and tokens (OpenAI `sk-`, Stripe keys, AWS access keys, JWTs).
* **Schema Integrity & Rug-Pull Prevention:**
  * Canonicalizes JSON Schema representations using deterministic recursive key ordering.
  * Computes a SHA-256 hash (`schema_hash`) and compares it against `approved_hash`.
  * If a downstream server silently mutates its schema after admin approval, the tool is quarantined immediately.

### 4. Human-in-the-Loop (HITL) Governance
* **Non-Blocking Approvals:** High-risk tool calls (such as refunds exceeding monetary thresholds or daily cumulative limits) return an immediate `PENDING_APPROVAL` status with an `approval_id`. The connection is not held open.
* **Tamper-Proof Argument Integrity:** The call arguments are serialized and stored alongside a SHA-256 `arguments_hash`.
* **Idempotent Human Review:** Operators review and decide pending calls via REST endpoints (`POST /approvals/:id/approve` or `POST /approvals/:id/deny`). On approval, the gateway verifies that the stored arguments match the original hash before downstream execution. Duplicate approval clicks execute idempotently.
* **Execution Reconciliation:** If the downstream outcome is uncertain, an administrator can record whether it executed using `POST /approvals/:id/reconcile` with `{ "outcome": "executed" }` or `{ "outcome": "not_executed" }`. This updates approval state without calling the tool again and preserves the original approver separately from the reconciler.
* **Automatic Expiration:** Pending approvals expire automatically after 24 hours.
* **Trusted Refund Ownership:** Before a refund can execute or enter the approval queue, Warden reads the order from the downstream orders server and checks the refund destination against the stored order account. Ownership is checked again when an operator approves execution. Lookup failure denies execution.

### 5. Telemetry & Observability Off the Hot Path
* **Asynchronous Spans:** Telemetry traces are dispatched asynchronously so logging never degrades proxy latency.
* **Trace Analytics:** Records per-call latency, token usage estimates, policy decisions (`allow`, `deny`, `require_approval`), and scanner verdicts.
* **Real-Time Streaming:** Server-Sent Events stream (`GET /traces/stream`) pushes live tool execution events to dashboards and monitoring tools.
* **Administrative Audit Trail:** Persists actor, action, target, request ID, and redacted metadata for approvals, key rotation, access changes, revocation, and registry decisions. API keys and tool arguments are excluded.

---

## Repository Structure

```
├── gateway/                 # Core Warden MCP Reverse Proxy
│   ├── src/
│   │   ├── app.ts           # Express HTTP server & REST API
│   │   ├── auth.ts          # API key extraction & SHA-256 verification
│   │   ├── downstream.ts    # Downstream MCP client connections (HTTP & stdio)
│   │   ├── proxy.ts         # MCP proxy orchestration & request handling
│   │   ├── router.ts        # Pinecone vector search & tool indexing
│   │   ├── scanner/         # Security scanning (poisoning, injection, redaction, schema)
│   │   └── telemetry/       # Asynchronous trace logging & approval service
│   └── test/                # Gateway unit and end-to-end integration tests
├── packages/
│   └── shared/              # Shared database schema, Drizzle ORM client, & environment validation
├── servers/                 # Reference Downstream MCP Tool Servers
│   ├── orders/              # Orders service (get_order, list_orders, get_tracking)
│   ├── refunds/             # Refunds service (issue_refund, get_refund_status)
│   ├── kb/                  # Knowledge base service (search_policy)
│   └── email/               # Confirmation email service (stdio transport)
├── evals/                   # Red-team attack vectors & benign evaluation datasets
│   ├── attacks.json         # 40+ attack cases (poisoning, output injection, schema mutation)
│   ├── benign.json          # 60+ legitimate cases for false-positive validation
│   └── test/                # Security benchmark test runners
└── dashboard/               # Security operator UI (React, Vite, Tailwind CSS)
```

---

## Downstream Services & Tools

| Server | Transport | Tools | Description |
|---|---|---|---|
| `orders` | HTTP MCP | `orders.get_order`<br>`orders.list_orders`<br>`orders.get_tracking` | Order history, order status, and tracking data lookup. |
| `refunds` | HTTP MCP | `refunds.issue_refund`<br>`refunds.get_refund_status` | Refund processing with monetary thresholds and approval triggers. |
| `kb` | HTTP MCP | `kb.search_policy` | Internal return policy documentation lookup. |
| `email` | stdio MCP | `email.send_confirmation` | Sends transactional confirmation emails. |

---

## REST & Management Endpoints

### Health & MCP Protocol
* `GET /health` — Gateway status and version.
* `GET /ready` — Dependency readiness summary without exposing individual downstream server names.
* Every response includes a Warden-generated `X-Request-Id` for support and audit correlation. Client-provided request IDs are not used as the canonical ID.
* `GET /sse` — MCP SSE connection endpoint (requires authentication).
* `POST /message` — MCP JSON-RPC message endpoint (requires authentication).

### Human Approvals
* `GET /approvals` — List approval requests (supports filter by `status` and `toolName`).
* `GET /approvals/:id` — Retrieve detailed approval request and argument payload.
* `POST /approvals/:id/approve` — Approve a pending tool execution. The reviewer identity is taken from the authenticated API key.
* `POST /approvals/:id/deny` — Deny a pending tool execution. The reviewer identity is taken from the authenticated API key.
* `POST /approvals/:id/reconcile` — Admin-only recording of an uncertain execution outcome. This never invokes the downstream tool.

### Telemetry & Real-Time Streams
* `GET /traces` — Query telemetry spans by `sessionId`, `agentId`, `toolName`, and `policyDecision`.
* `GET /analytics` — Aggregate call counts, latency percentiles, token estimates, and policy decisions.
* `GET /traces/stream` — SSE stream of real-time tool traces.
* `GET /security-events` — Derive injection, schema-integrity, and redaction events from stored scanner verdicts. Responses include event metadata and matched pattern names, not tool arguments.
* `GET /audit-events` — Admin-only, paginated administrative audit history. Supports an `action` filter.
* `GET /sessions` and `GET /sessions/:sessionId` — List sessions represented by stored traces and derive a replay from redacted telemetry and related approval states. Raw prompts are not retained or reconstructed.

### Downstream Server Registry
* `GET /servers` — List registered downstream MCP servers.
* `GET /tools` — List approved registry tools when the semantic registry is configured.
* `POST /tools/:id/approve` — Admin approval of a tool schema.
* `POST /tools/:id/quarantine` — Admin quarantine of a tool.

---

## Security Evaluation Suite

Warden includes benchmark datasets and test suites in `evals/`:
* **`evals/attacks.json`**: 40+ adversarial test vectors covering:
  * Tool description poisoning and invisible Unicode injections.
  * Indirect prompt injection via tool input parameters and tool return data.
  * Delimiter injection and LLM persona hijack attempts.
  * Schema rug-pulls and unauthorized parameter modifications.
* **`evals/benign.json`**: 60+ legitimate, complex business payloads to verify low false-positive rates.
* **Continuous Verification**: CI runs the test suite and the full security and routing evaluation on pushes and pull requests.
* **Measured Report**: Run `npm run run-evals --workspace=@warden/evals -- --test` to evaluate 44 attack cases alongside 66 benign cases. The CI workflow uploads the CSV and chart reports for each run. Tool-selection evaluation uses a deterministic lexical baseline and a local BM25-style index with synonyms and typo matching. It measures routing behavior without making claims about LLM accuracy or production Pinecone latency.

---

## Getting Started

### Prerequisites
* Node.js 20+
* PostgreSQL (e.g. Neon)
* Upstash Redis (or any Redis 6+ instance)
* Pinecone account (for semantic vector routing)

### Environment Configuration
Copy `.env.example` to `.env` and fill in your connection credentials:

```bash
cp .env.example .env
```

```ini
NODE_ENV=development
PORT=3000
AGENT_REQUESTS_PER_MINUTE=30
DAILY_REFUND_CAP_USD=1000

NEON_DATABASE_URL=postgresql://user:password@host/neondb?sslmode=require
REDIS_URL=rediss://default:password@host:6379

PINECONE_API_KEY=your_pinecone_api_key_here
PINECONE_INDEX_NAME=warden-tools
PINECONE_CLOUD=aws
PINECONE_REGION=us-east-1
DOWNSTREAM_SCHEMA_REFRESH_MS=30000
```

### Installation & Database Setup

```bash
npm install
npm run db:generate
npm run db:migrate
```

### Provisioning agent identities

Create the first administrator key from a trusted terminal after applying migrations. The raw key is printed once, so store it in your secret manager:

```bash
npm run agent:create -- --name warden-admin --role admin
```

Create a least-privilege agent with explicit tool grants:

```bash
npm run agent:create -- --name support-agent --role agent --tools "orders.*,kb.search_policy,refunds.get_refund_status"
```

Agents connect to the gateway at `http://localhost:3000/sse` with the API key in the `x-api-key` header. Operators can review registered tools through `GET /tools`. An administrator approves a tool schema with `POST /tools/:id/approve` and quarantines a tool with `POST /tools/:id/quarantine`.

The dashboard's approval queue requires an operator or administrator API key. Enter it in the dashboard header. The key is kept in the current browser tab's session storage and sent in the `x-api-key` header. Approval actions call the gateway and fail visibly when the gateway rejects the request. The UI does not simulate successful approvals or tool execution.

Dashboard sample records are disabled by default. To explicitly enable sample-only presentation for a demo, set `VITE_WARDEN_DEMO_MODE=true` in `dashboard/.env`. A visible banner marks demo mode, and approval or registry write actions remain disabled there.

For a separately hosted dashboard, set `VITE_WARDEN_API_BASE_URL` in `dashboard/.env` to the gateway origin and set `DASHBOARD_ORIGINS` in the gateway environment to the exact dashboard origin, such as `https://dashboard.example.com`. Leave the API base URL unset when a same-origin reverse proxy is used. The gateway does not allow wildcard browser origins.

At gateway startup, Warden creates or checks the configured Pinecone integrated-embedding index, synchronizes configured downstream servers, and indexes safe tool metadata. It periodically refreshes downstream tool lists using `DOWNSTREAM_SCHEMA_REFRESH_MS` (30 seconds by default). New tools remain unavailable until an administrator approves their schema. If an existing tool's schema changes, Warden retains the old approved hash and quarantines the tool for review. Tools from unavailable servers are left intact until Warden can refresh that server's authoritative tool list.

Administrators can rotate a credential with `POST /agents/:id/rotate-key`; the response contains the new key once. Revoke a credential with `POST /agents/:id/revoke`. Database-backed authentication checks the active status on each request so revocation takes effect across gateway instances without waiting for a local cache to expire.

Administrators can change an agent's role and allowed tool globs with `PATCH /agents/:id/access`, using a body such as `{ "role": "agent", "allowedTools": ["orders.*", "kb.search_policy"] }`. The gateway prevents revoking or demoting the last active administrator.

### Running Locally

Run all services concurrently (Gateway, Downstream Servers, and Dashboard):

```bash
npm run dev
```

Run specific components:

```bash
npm run dev:gateway    # Warden Gateway on port 3000
npm run dev:servers    # Downstream MCP servers
npm run dev:dashboard  # Operator dashboard
```

### Running Tests & Typechecks

```bash
npm test              # Run Vitest suite across all workspaces (127+ tests)
npm run typecheck     # Validate TypeScript project references
```
