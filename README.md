# @acegalaxy/lib-ai-gateway

Shared runtime LLM call gateway. 5-layer default-deny. Extracted from ACE Nexus
so multiple projects consume one gateway and updates land in one place.

**Private** — `authz/policies.json` (skill names + quotas) and `config/proxy.json`
(internal proxy/env wiring) are internal architecture. Do NOT publish to a public
registry. Consume via git-dependency only.

## Consume (git-dependency)

Ships prebuilt `dist/` — no build step in the consumer.

```jsonc
// consumer package.json
"dependencies": {
  "@acegalaxy/lib-ai-gateway": "github:acegalaxy-co/lib-ai-gateway#v1.1.0"
}
```

Pin a tag (`#v1.1.0`), not a branch. Bump the tag to upgrade. Private repo → the
install host needs SSH/deploy-key access to `acegalaxy-co/lib-ai-gateway`.

```ts
const { dispatchCall } = require("@acegalaxy/lib-ai-gateway");
// subpath exports:
const claudeLimit = require("@acegalaxy/lib-ai-gateway/lib/claude-limit");
const auditLogger = require("@acegalaxy/lib-ai-gateway/audit/logger");
```

## Consumer contract — required env

| Env | Purpose | Default if unset |
|---|---|---|
| `AI_GATEWAY_CONFIG_ROOT` | Dir containing `config/llm-config.json` + `data/llm-models-cache.json` (the shared model registry, Notion-synced by the consumer). Point at the consumer repo root. | walk-up from package location — unreliable inside `node_modules`, so set it explicitly |
| `AI_GATEWAY_AUDIT_LOG_PATH` | Absolute path for the append-only audit log. **Set this OUTSIDE `node_modules`** (e.g. `<repo>/data/ai-gateway-audit.log`) — `npm install` wipes `node_modules`, taking any log inside it. | `<package>/audit/audit.log` (lost on reinstall) |
| `AI_GATEWAY_PROXY_CONFIG` | Explicit path to a `proxy.json` override. | `AI_GATEWAY_CONFIG_ROOT/config/proxy.json`, then package's own `config/proxy.json` |

The gateway resolves the model registry (provider, model id, baseUrl, apiKeyEnv)
from `config/llm-config.json` + `data/llm-models-cache.json` under `AI_GATEWAY_CONFIG_ROOT`.
Provider API keys are read at call time from `process.env` (names declared per model
in the registry) — never passed through the gateway API.

## 5 layers (default-deny, in order)

```text
dispatchCall({ skill, tier, prompt, schema? })
  ▶ L1 Adapter (provider verify + payload normalize)
  ▶ L2 Authz   (skill → allowed providers/models matrix)
  ▶ L3 Budget  (token quota per skill/day — reserve pre-call, commit post-call)
  ▶ L4 Circuit (per-provider failure trip — open after N consecutive 5xx)
  ▶ L5 Audit   (append-only JSONL: skill, provider, model, tokensIn/Out, latencyMs, outcome)
```

Deny reasons: `L1_provider_unavailable | L2_authz | L3_budget_exhausted | L4_circuit_open | L5_audit_fatal`.

## Contract

Every provider adapter MUST extend `IAIAdapter` (`adapters/adapter-interface.ts`):

```ts
class IAIAdapter {
  get provider(): string;          // "anthropic-api" | "anthropic-cli" | "openai-api" | ...
  async complete(req: AICallRequest): Promise<AICallResponse>;
  estimateTokens(prompt: string): number;
}
```

## Entry point

```ts
const { dispatchCall } = require("@acegalaxy/lib-ai-gateway");

const result = await dispatchCall({
  skill: "invoice-enrich.summarize",
  tier: "fast",                    // "fast" | "balanced" | "deep"
  prompt: "Summarize: ...",
  schema: null,
});

// result.outcome === "allow" → result.text + result.tokensOut + result.latencyMs
// result.outcome === "deny"  → result.denyReason + result.latencyMs
```

`dispatchCall` NEVER throws. Always returns `{outcome, denyReason?, text?, tokensIn?, tokensOut?, latencyMs}`.

## Claude CLI limit alerts — inject transport

`lib/claude-limit/` detects Session-5h / Weekly-7d / rate limits from CLI stderr.
`alertClaudeCliLimit(scheduler, skill, kind, resetAt, sendAlert)` takes an injected
`sendAlert(message, channelId)` — the gateway does NOT reach into the consumer to
resolve a notify/telegram module. The consumer passes its own transport.

## Model selection

Priority (high → low):

1. `req.modelOverride` param — caller code picks provider + model
2. `AI_GATEWAY_MODEL_<SKILL>` env var — skill-specific runtime (Anthropic only)
3. `AI_GATEWAY_MODEL_DEFAULT` env var — all Anthropic skills fallback
4. Policy tier binding in `authz/policies.json`

`effort` (`low|medium|high|xhigh|max`, anthropic-api only → `output_config.effort`) can be set on a tier binding or `modelOverride`; `modelOverride.effort` replaces the binding's (unset = none). `dispatchCall` results carry `stopReason` (e.g. `max_tokens`, `refusal`) when the adapter provides it.

Skill name → env var: uppercase, `.` and `-` → `_`. Example `crawler.extract` → `AI_GATEWAY_MODEL_CRAWLER_EXTRACT`.

Env override applies ONLY to Anthropic providers (`anthropic-api`, `anthropic-cli`). Skills bound `openai-compat` (DeepSeek/Gemini) are untouched — cross-provider swap needs `baseUrl` + `apiKeyEnv` which env vars can't carry.

## Provider remap via env

`AI_GATEWAY_REMAP_<PROVIDER>` (PROVIDER = provider string uppercased, `-` → `_`,
e.g. `anthropic-api` → `AI_GATEWAY_REMAP_ANTHROPIC_API`) redirects EVERY call
that resolves to that provider — tier binding, `modelOverride`, env-model-override,
or the policy `*` default — to a different `llmModels` registry row. Value =
a registry modelKey (same registry `authz/engine.ts` already resolves `modelKey`
bindings from). Lets a consumer swap a provider to another registry row purely
via env — no hardcoded model/url/key, no code change, no policy edit.

```bash
# PROD Anthropic API credit exhausted → reroute anthropic-api calls to the
# codex_api registry row (provider/model/baseUrl/apiKeyEnv all come from
# config/llm-config.json / data/llm-models-cache.json under that key).
AI_GATEWAY_REMAP_ANTHROPIC_API=codex_api npm run start
```

- Applied AFTER `modelOverride`/env-model-override resolve the provider, BEFORE
  the proxy-override layer — the remap target's own family (anthropic/deepseek/
  codex) still gets `cc/`/`ds/`/`cx/` proxy routing normally.
- Single hop only — the remap target's provider is never looked up again
  against another `AI_GATEWAY_REMAP_*` var (no chains, no loops).
- Unknown modelKey, or a row marked `active: false` for a cost-metered provider
  (`openai-compat` / `openai-embeddings` / `deepseek-api` — same rule as tier-binding
  `modelKey` resolution), denies with `L2_remap_invalid` — it does NOT silently
  fall back to the original provider.
- `result.remappedFrom` (and the audit `OutcomeRecord`) is set to the ORIGINAL
  provider whenever a remap applied; unset otherwise.
- Unset/empty env → identical behavior to no remap.

## Provider `antigravity-cli`

Runs Gemini models through the Claude Code CLI: the CLI is pointed at a proxy
(9router) by its own settings and `--model antigravity/<model>` makes the proxy
route to Gemini. It shares `AnthropicCLIAdapter` with `anthropic-cli` but has
its own circuit breaker and its own limit-cooldown key (`antigravity-cli:<skill>`),
so it works as a fallback while Claude is failing. The model id is passed to the
CLI verbatim. Select it per call with
`modelOverride: { provider: "antigravity-cli", model: "antigravity/<model>" }`.
Env model override does not apply to it.

## Files

```text
index.ts                    # dispatchCall() — 5-layer entry
types.ts                    # AICallRequest, AICallResponse, OutcomeRecord
adapters/
  adapter-interface.ts      # IAIAdapter / IEmbedAdapter abstract contracts
  anthropic-api.ts          # Anthropic Messages API, API-key flow
  anthropic-cli.ts          # Claude CLI subscription flow (also serves antigravity-cli)
  gemini-cli.ts             # Gemini CLI subscription flow
  codex-cli.ts              # Codex CLI subscription flow
  openai-compat.ts          # OpenAI-compatible chat completions API flow
  openai-embeddings.ts      # OpenAI-compatible embeddings API flow
authz/
  engine.ts                 # skill+provider+model → allow/deny
  policies.json             # matrix config (skill names + quotas — internal)
rate-limit/
  budget.ts                 # per-skill daily token quota
  circuit-breaker.ts        # per-provider failure trip
audit/
  logger.ts                 # append-only JSONL (audit.log path via env)
lib/
  claude-limit/             # CLI usage-limit detect/state/error/alert (barrel)
  proxy-override/           # original-API vs 9router proxy endpoint resolve
  env/                      # LOCAL vs PROD detection
  audit-log/                # shared sliding append
  rate-limit/               # shared sliding window
config/
  proxy.json                # per-family proxy/env wiring (internal)
```

## Route &amp; lane (proxy config)

`lib/proxy-override/` is the single layer that decides, for every `dispatchCall`
path (tier binding, `modelOverride`, env-override), **where** a model call goes
and **which model-id prefix** it carries. Two routes per family:

- **`direct`** — the vendor's own endpoint, bare model id.
- **`proxy`** — our gateway (9router). On the proxy a family exposes one or more
  named **lanes**, each with its own prefix: `api` = pay-per-token API key on the
  gateway, `subscription` = OAuth/subscription account on the gateway.

| Family | Match | `api` lane | `subscription` lane | Default lane | Enable |
|---|---|---|---|---|---|
| `anthropic` | provider `anthropic*`, model `claude*` | `anthropic/` | `cc/` | `subscription` (per provider: `anthropic-api`→`api`, `anthropic-cli`→`subscription`) | `ANTHROPIC_BASE_URL_NEXUS` / `ANTHROPIC_BASE_URL` |
| `deepseek` | provider `deepseek-api`, model `deepseek*` | `ds/` | — | `api` | `AI_9ROUTER_RUNTIME_DEEPSEEK_API_ENABLE`, `DEEPSEEK_BASE_URL_NEXUS` |
| `codex` | provider `codex-cli` | — | `cx/` | `subscription` | `AI_9ROUTER_RUNTIME_OPENAI_CLI_ENABLE`, `OPENAI_CODEX_BASE_URL` |
| `openai` | model `gpt-` + provider `openai-compat` | `openai/` | `cx/` | `api` | `AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE`, `OPENAI_BASE_URL_NEXUS` (**off until set**) |
| `gemini` | model `gemini-` + provider `openai-compat` | `gemini/` | `ag/` | `api` | `AI_9ROUTER_RUNTIME_GEMINI_API_ENABLE`, `GEMINI_BASE_URL_NEXUS` (**off until set**) |

`openai` + `gemini` carry `requireProxyEnable: true`: they take part in matching
only once their enable flag, `AI_GATEWAY_ROUTE_<FAMILY>` or one of their
`baseUrlEnv` vars is set — so an `openai-compat` registry row with its own
vendor baseUrl stays untouched by default.

**Route precedence:** `AI_GATEWAY_ROUTE_<FAMILY>` (`direct` | `proxy`) wins;
otherwise the proxy-enable flag, then the first non-empty `baseUrlEnv` value,
with "base URL empty or an `originalHosts` host" meaning `direct`. Forcing
`proxy` with no proxy URL available anywhere falls back to that normal logic
(never throws).

**Lane precedence** (first valid wins; an unknown lane name is ignored):

1. `AI_GATEWAY_LANE_<SKILL>` env
2. `lane` on the tier binding / `req.modelOverride`
3. an explicit lane prefix already on the incoming model id (same family only)
4. `AI_GATEWAY_LANE_<FAMILY>` env
5. `laneByProvider[provider]`
6. `defaultLane`
7. the family's first lane

`<FAMILY>` = family key upper-cased, non-alphanumerics → `_`. `<SKILL>` uses the
same normalization as `AI_GATEWAY_MODEL_<SKILL>` (uppercase, `.`/`-` → `_`).
Prefixing is idempotent and lane-switching never nests (`cc/x` on lane `api`
becomes `anthropic/x`).

Family knobs (lanes + per-lane `tokenEnv`, original hosts, match rule incl. the
optional `match.providers` allowlist, `baseUrlEnv` list, proxy-enable flag env,
token-switch behavior, optional `cliAlias`) live in `config/proxy.json`. A v1
file carrying a single `prefix` instead of `lanes` is read as one lane named
`default` — old config files behave exactly as before. `.env` controls behavior
at runtime; `config/proxy.json` only declares which env vars matter per family
and how they combine.

Load priority: `AI_GATEWAY_PROXY_CONFIG` > `AI_GATEWAY_CONFIG_ROOT/config/proxy.json`
> co-located `config/proxy.json` (dist tree after `copy-assets`, or source tree).
Missing/malformed file falls back to an in-code default (same values) — the gateway
never throws on this path. `lib/env/index.ts` reads the same config's `localDetect`
block for LOCAL vs PROD detection.

## Audit log

- Path: `AI_GATEWAY_AUDIT_LOG_PATH` (set outside `node_modules` — see contract above)
- Fallback: `<package>/audit/audit.log` (gitignored; lost on reinstall)
- Format: JSON lines, one `OutcomeRecord` per call
- Retention: never delete (archive OK)

## Build / test (maintainers)

```bash
npm install
npm run build      # tsc + copy authz/config assets into dist/
npm test           # node --test, 192 tests
```

`dist/` is committed so consumers pull a ready-to-run tree. Rebuild + recommit
`dist/` before tagging a release.

## Changelog

- 1.1.0 — renamed from @acegalaxy/ai-gateway; private git-dep; npm package deprecated.
