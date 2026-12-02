"use strict";

// ai-gateway/index.ts
// Entry — dispatchCall(): 5-layer default-deny pipeline. Never throws.
// Mirrors ott-gateway/index.ts::dispatchInbound(). See README + .claude/rules/system-ai-gateway.md.

// Adapters split by billing Type: api-key/ (REST) vs subscription/ (CLI).
const { AnthropicAPIAdapter } = require("./adapters/api-key/anthropic-api");
const { OpenAICompatAdapter } = require("./adapters/api-key/openai-compat");
const { DeepSeekAdapter } = require("./adapters/api-key/deepseek");
const { OpenAIEmbeddingsAdapter } = require("./adapters/api-key/openai-embeddings");
const { AnthropicCLIAdapter } = require("./adapters/subscription/anthropic-cli");
const { GeminiCLIAdapter } = require("./adapters/subscription/gemini-cli");
const { CodexCLIAdapter } = require("./adapters/subscription/codex-cli");
const authz = require("./authz/engine");
const budget = require("./rate-limit/budget");
const breaker = require("./rate-limit/circuit-breaker");
const audit = require("./audit/logger");
const { ClaudeCliLimitError } = require("./lib/claude-limit/error");
const { isLocalEndpoint, resolveEnv } = require("./lib/env");
const { applyProxyOverride, _envNameSuffix } = require("./lib/proxy-override");

type Tier = "fast" | "balanced" | "deep";
type DenyReason =
  | "L1_provider_unavailable"
  | "L2_authz"
  | "L2_remap_invalid"
  | "L3_budget_exhausted"
  | "L4_circuit_open"
  | "L5_audit_fatal";

interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string | Array<Record<string, unknown>>;
}

interface ToolSpec {
  name: string;
  description?: string;
  input_schema?: Record<string, unknown>;
}

interface ModelOverride {
  provider: "anthropic-api" | "openai-compat" | string;
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  // Proxy lane to use when this call routes through the gateway
  // ("api" | "subscription" | any lane declared in config/proxy.json).
  // Ignored on the direct route, or when the family has no such lane.
  lane?: string;
  // Output effort for anthropic-api. REPLACES the tier binding's effort.
  effort?: string;
}

interface AICallRequest {
  skill: string;
  tier: Tier;
  // Prompt-mode (Phase 1-3): single user prompt.
  prompt?: string;
  // Chat-mode (Phase 4): multi-turn conversation + optional tools + streaming.
  messages?: ChatMessage[];
  systemPrompt?: string;
  tools?: ToolSpec[];
  onDelta?: (text: string) => void;
  // Phase 4 — runtime model override. When set, replaces the policy tier
  // binding for provider/model/baseUrl/apiKeyEnv (skill quota + budget guard
  // still apply). Used by src/app/llm/client.ts where model is picked dynamically
  // per-query via selectModel() + Notion-loaded MODELS registry.
  modelOverride?: ModelOverride;

  schema?: Record<string, unknown> | null;
  maxOutputTokens?: number;
  timeoutMs?: number;              // per-call override of policy binding timeout (caller knows its task size)
  metadata?: Record<string, unknown>;
  // Optional runtime MCP config path — used by anthropic-cli adapter to load
  // MCP servers (e.g. CloakBrowser for crawler). Can also be declared per-skill
  // in policies.json under a tier's `mcpConfigPath` field; this field is a
  // per-call override for cases where the path is dynamic (crawler sub-git).
  mcpConfigPath?: string;
  // Anthropic-only hint: wrap systemPrompt with cache_control ephemeral.
  systemPromptCacheable?: boolean;

  // gemini-cli browse options (2026-09-28) — gateway now owns gemini CLI
  // spawns for consumers doing browser/MCP tasks. All optional, gemini-only
  // (other adapters ignore them). See adapters/subscription/gemini-cli.ts.
  cwd?: string;
  yolo?: boolean;
  outputJson?: boolean;
  allowedMcpServerNames?: string[];
  coreTools?: string[];
}

interface AICallResponse {
  outcome: "allow" | "deny";
  denyReason: DenyReason | null;
  text: string | null;
  schemaJson: unknown | null;
  provider: string | null;
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  // Chat-mode tool-use extras (null otherwise):
  needsToolExecution?: boolean;
  response?: Record<string, unknown> | null;
  // Adapter's stop reason (e.g. "max_tokens" = truncated, "refusal"); undefined if adapter gives none.
  stopReason?: string | null;
  // Set when AI_GATEWAY_REMAP_<PROVIDER> redirected this call — holds the
  // ORIGINAL provider (pre-remap). See _applyProviderRemap().
  remappedFrom?: string;
}

interface OutcomeRecord {
  ts: string;
  skill: string;
  tier: Tier;
  provider: string | null;
  model: string | null;
  tokensIn: number;
  tokensOut: number;
  outcome: "allow" | "deny";
  denyReason: DenyReason | null;
  latencyMs: number;
  // Anthropic prompt cache stats (null if no cache used)
  cachedTokensIn?: number;
  cacheCreationIn?: number;
  // Set when AI_GATEWAY_REMAP_<PROVIDER> redirected this call.
  remappedFrom?: string;
  // Proxy-override resolution (v2.1.0): "direct" (vendor endpoint) |
  // "proxy" (gateway) | "none" (no family matched); lane = gateway lane.
  route?: "direct" | "proxy" | "none" | null;
  lane?: string | null;
}

const _adapters: Map<string, any> = new Map();

function _getAdapter(provider: string): any {
  if (_adapters.has(provider)) return _adapters.get(provider);
  let adapter: any;
  switch (provider) {
    case "anthropic-api":
      adapter = new AnthropicAPIAdapter();
      break;
    case "openai-compat":
      adapter = new OpenAICompatAdapter();
      break;
    case "deepseek-api":
      adapter = new DeepSeekAdapter();
      break;
    case "anthropic-cli":
      adapter = new AnthropicCLIAdapter();
      break;
    case "antigravity-cli":
      adapter = new AnthropicCLIAdapter({ provider: "antigravity-cli" });
      break;
    case "gemini-cli":
      adapter = new GeminiCLIAdapter();
      break;
    case "codex-cli":
      adapter = new CodexCLIAdapter();
      break;
    case "openai-embeddings":
      adapter = new OpenAIEmbeddingsAdapter();
      break;
    default:
      return null;
  }
  _adapters.set(provider, adapter);
  return adapter;
}

function _nowIso(): string {
  return new Date().toISOString();
}

/**
 * Resolve runtime model override from env vars.
 *
 * Priority (high → low):
 *   1. AI_GATEWAY_MODEL_<SKILL_UPPER> (dots + dashes → underscores)
 *   2. AI_GATEWAY_MODEL_DEFAULT
 *
 * Only applies to Anthropic providers (`anthropic-api`, `anthropic-cli`) —
 * cross-provider swap needs baseUrl/apiKeyEnv, which env vars cannot carry
 * safely. Skills bound to `openai-compat` (DeepSeek/Gemini) are left alone.
 *
 * Returns null if no override or provider not Anthropic.
 *
 * Example — bind Haiku to crawler.extract for one run:
 *   AI_GATEWAY_MODEL_CRAWLER_EXTRACT=claude-haiku-5-5 npm run start
 *
 * Bind Haiku to all Anthropic skills:
 *   AI_GATEWAY_MODEL_DEFAULT=claude-haiku-5-5
 */
/**
 * Resolve a provider-wide remap target from env.
 *
 * `AI_GATEWAY_REMAP_<PROVIDER>` (PROVIDER = provider string uppercased,
 * `-` → `_`, e.g. `anthropic-api` → `AI_GATEWAY_REMAP_ANTHROPIC_API`) names a
 * llmModels registry modelKey. When set, EVERY call that resolves to that
 * provider (tier binding, modelOverride, env-model-override, policy `*`
 * default — applied after all of those) is redirected to the registry row's
 * provider+model+baseUrl+apiKeyEnv instead. Generic across any provider so a
 * consumer can swap e.g. anthropic-api → a DeepSeek/Gemini/proxy row without
 * a lib code change. Unset/empty → unchanged behavior.
 *
 * Single hop only — the remap target's own provider is never looked up again
 * against another AI_GATEWAY_REMAP_* var (no chains/loops).
 */
function _resolveRemapEnv(provider: string | null | undefined): string | null {
  if (!provider) return null;
  const envName = "AI_GATEWAY_REMAP_" + String(provider).toUpperCase().replace(/-/g, "_");
  const v = (process.env[envName] || "").trim();
  return v || null;
}

function _resolveEnvModelOverride(skill: string, provider: string): string | null {
  if (provider !== "anthropic-api" && provider !== "anthropic-cli") return null;
  // Skill → env suffix normalization shared with AI_GATEWAY_LANE_<SKILL>
  // (lib/proxy-override) so the two env families can never drift.
  const skillEnvKey = "AI_GATEWAY_MODEL_" + _envNameSuffix(skill);
  const skillModel = (process.env[skillEnvKey] || "").trim();
  if (skillModel) return skillModel;
  const defaultModel = (process.env.AI_GATEWAY_MODEL_DEFAULT || "").trim();
  return defaultModel || null;
}

async function dispatchCall(req: AICallRequest): Promise<AICallResponse> {
  const started = Date.now();

  const outcome: OutcomeRecord = {
    ts: _nowIso(),
    skill: req.skill || "",
    tier: req.tier || "balanced",
    provider: null,
    model: null,
    tokensIn: 0,
    tokensOut: 0,
    outcome: "deny",
    denyReason: null,
    latencyMs: 0,
  };

  const resp: AICallResponse = {
    outcome: "deny",
    denyReason: null,
    text: null,
    schemaJson: null,
    provider: null,
    model: null,
    tokensIn: 0,
    tokensOut: 0,
    latencyMs: 0,
    needsToolExecution: false,
    response: null,
  };

  let reservationId: string | null = null;
  let provider: string | null = null;

  try {
    // L2 — Authz (skill+tier → provider+model). Run before adapter so we know which provider to load.
    let authzResult: any;
    try {
      authzResult = await authz.check(req.skill, req.tier);
    } catch (_e) {
      authzResult = { allow: false, reason: "authz error" };
    }
    if (!authzResult.allow) {
      outcome.denyReason = "L2_authz";
      resp.denyReason = "L2_authz";
      return await _finalize(resp, outcome, started);
    }
    // Apply runtime model override (Phase 4) — caller picks model dynamically.
    // Quota/budget still enforced under the skill, but provider+model swap is allowed.
    if (req.modelOverride && req.modelOverride.provider && req.modelOverride.model) {
      authzResult.provider = req.modelOverride.provider;
      authzResult.model = req.modelOverride.model;
      if (req.modelOverride.baseUrl) authzResult.baseUrl = req.modelOverride.baseUrl;
      if (req.modelOverride.apiKeyEnv) authzResult.apiKeyEnv = req.modelOverride.apiKeyEnv;
      if (req.modelOverride.lane) authzResult.lane = req.modelOverride.lane;
      // Override's effort replaces the binding's (even when undefined) so a
      // binding written for another provider cannot leak its effort.
      authzResult.effort = req.modelOverride.effort;
    } else {
      // Env-based model override (Anthropic providers only — swapping across
      // providers requires baseUrl/apiKeyEnv which env vars can't reliably
      // carry). Priority: skill-specific > default. Provider/baseUrl/quota
      // stay per-policy. Set AI_GATEWAY_MODEL_<SKILL_UPPER_UNDERSCORE>
      // for one skill (e.g. AI_GATEWAY_MODEL_CRAWLER_EXTRACT) or
      // AI_GATEWAY_MODEL_DEFAULT for all Anthropic skills.
      const envModel = _resolveEnvModelOverride(req.skill, authzResult.provider);
      if (envModel) authzResult.model = envModel;
    }

    // Provider remap via env (AI_GATEWAY_REMAP_<PROVIDER>) — runs AFTER
    // modelOverride/env-model-override so it catches the FINAL pre-proxy
    // provider regardless of which path produced it, and BEFORE
    // applyProxyOverride so the remap target's own family (e.g. deepseek)
    // still gets proxy-routed normally.
    const remapModelKey = _resolveRemapEnv(authzResult.provider);
    if (remapModelKey) {
      const remapped = authz.resolveModelKey(remapModelKey);
      const invalid = !remapped || (!remapped.active && authz._isCostMetered(remapped.provider));
      if (invalid) {
        // eslint-disable-next-line no-console
        console.warn(
          `[ai-gateway] remap target modelKey '${remapModelKey}' (from AI_GATEWAY_REMAP_${String(authzResult.provider).toUpperCase().replace(/-/g, "_")}) is ${remapped ? "inactive" : "not in"} the llmModels registry — denying instead of silently keeping the original provider.`,
        );
        outcome.denyReason = "L2_remap_invalid";
        resp.denyReason = "L2_remap_invalid";
        return await _finalize(resp, outcome, started);
      }
      outcome.remappedFrom = authzResult.provider;
      resp.remappedFrom = authzResult.provider;
      authzResult.provider = remapped.provider;
      authzResult.model = remapped.model;
      authzResult.baseUrl = remapped.baseUrl;
      authzResult.apiKeyEnv = remapped.apiKeyEnv;
    }

    // Single proxy-override layer — resolve original-vs-proxy endpoint + model
    // prefix for ALL paths (tier-binding, modelOverride, env-override) uniformly.
    // Replaces the per-vendor endpoint/prefix logic previously in authz/engine.ts.
    // `skill` + `lane` feed the lane resolution (AI_GATEWAY_LANE_<SKILL>,
    // tier-binding / modelOverride `lane`).
    const _po = applyProxyOverride({
      provider: authzResult.provider,
      model: authzResult.model,
      baseUrl: authzResult.baseUrl,
      apiKeyEnv: authzResult.apiKeyEnv,
      skill: req.skill,
      lane: authzResult.lane,
    });
    authzResult.model = _po.model;
    authzResult.baseUrl = _po.baseUrl;
    authzResult.apiKeyEnv = _po.apiKeyEnv;
    authzResult.route = _po.route;
    authzResult.lane = _po.lane;
    authzResult.childEnv = _po.childEnv;
    outcome.route = _po.route;
    outcome.lane = _po.lane;

    provider = authzResult.provider;
    outcome.provider = provider;
    outcome.model = authzResult.model;
    resp.provider = provider;
    resp.model = authzResult.model;

    // L1 — Adapter availability (we have a binding, but does the adapter exist + is it usable?).
    const adapter = _getAdapter(provider as string);
    if (!adapter) {
      outcome.denyReason = "L1_provider_unavailable";
      resp.denyReason = "L1_provider_unavailable";
      return await _finalize(resp, outcome, started);
    }

    // L4 — Circuit breaker (check BEFORE reserving budget so blocked providers don't burn quota).
    const breakerResult = await breaker.guard(provider);
    if (!breakerResult.ok) {
      outcome.denyReason = "L4_circuit_open";
      resp.denyReason = "L4_circuit_open";
      return await _finalize(resp, outcome, started);
    }

    // L3 — Budget reserve (estimate from prompt/messages length + maxOutputTokens cap).
    const maxOut = Math.min(
      req.maxOutputTokens || authzResult.maxOutputTokens,
      authzResult.maxOutputTokens
    );
    // For chat-mode, concat all message content to estimate input tokens.
    let estIn = 0;
    if (Array.isArray(req.messages) && req.messages.length > 0) {
      let buf = req.systemPrompt || "";
      for (const m of req.messages) {
        if (typeof m.content === "string") buf += "\n" + m.content;
        else if (Array.isArray(m.content)) {
          for (const b of m.content) {
            const text = (b as any).text || (b as any).content || "";
            if (typeof text === "string") buf += "\n" + text;
          }
        }
      }
      estIn = adapter.estimateTokens(buf);
    } else {
      estIn = adapter.estimateTokens(req.prompt || "");
    }
    const estimatedTotal = estIn + maxOut;
    const reserveResult = await budget.reserve(req.skill, estimatedTotal, authzResult.dailyTokenQuota);
    if (!reserveResult.ok) {
      outcome.denyReason = "L3_budget_exhausted";
      resp.denyReason = "L3_budget_exhausted";
      return await _finalize(resp, outcome, started);
    }
    reservationId = reserveResult.reservationId;

    // All gates passed → invoke adapter.
    let adapterResp;
    try {
      adapterResp = await adapter.complete({
    skill: req.skill,
        prompt: req.prompt,
        messages: req.messages,
        systemPrompt: req.systemPrompt,
        systemPromptCacheable: req.systemPromptCacheable,
        tools: req.tools,
        onDelta: req.onDelta,
        model: authzResult.model,
        maxOutputTokens: maxOut,
        schema: req.schema || null,
        baseUrl: authzResult.baseUrl,
        apiKeyEnv: authzResult.apiKeyEnv,
        effort: authzResult.effort,
        // Proxy-override resolution (v2.1.0) — CLI adapters use `childEnv`
        // to pin their own model aliases to the resolved lane.
        route: authzResult.route,
        lane: authzResult.lane,
        childEnv: authzResult.childEnv,
        timeoutMs: Number.isFinite(req.timeoutMs) && (req.timeoutMs as number) > 0 ? req.timeoutMs : authzResult.timeoutMs,
        allowedTools: authzResult.allowedTools,
        // MCP config — prefer per-call override, else fall back to policy binding
        mcpConfigPath: req.mcpConfigPath || authzResult.mcpConfigPath,
        // gemini-cli browse options — per-call only, ignored by other adapters.
        cwd: req.cwd,
        yolo: req.yolo,
        outputJson: req.outputJson,
        allowedMcpServerNames: req.allowedMcpServerNames,
        coreTools: req.coreTools,
      });
      breaker.recordSuccess(provider);
    } catch (err: unknown) {
      // Check for limit error first (don't treat as circuit failure)
      if (err instanceof ClaudeCliLimitError) {
        breaker.recordSuccess(provider);  // Limit is transient, not provider failure
        if (reservationId) await budget.refund(reservationId);
        reservationId = null;
        outcome.denyReason = "L4_circuit_open";  // Semantic: rate-limited
        resp.denyReason = "L4_circuit_open";
        // eslint-disable-next-line no-console
        console.error("[ai-gateway][claude-cli-limit]", err && (err as Error).message);
        return await _finalize(resp, outcome, started);
      }
      // Generic adapter error — treat as provider failure
      breaker.recordFailure(provider as string);
      // Refund reservation since call never billed.
      if (reservationId) await budget.refund(reservationId);
      reservationId = null;
      // eslint-disable-next-line no-console
      console.error("[ai-gateway] adapter.complete failed:", err && (err as Error).message);
      outcome.denyReason = "L1_provider_unavailable";
      resp.denyReason = "L1_provider_unavailable";
      return await _finalize(resp, outcome, started);
    }

    // Commit actual tokens.
    const actualTotal = (adapterResp.tokensIn || 0) + (adapterResp.tokensOut || 0);
    if (reservationId) {
      await budget.commit(reservationId, actualTotal);
      reservationId = null;
    }

    // Extract cache stats if adapter provided them (Anthropic prompt cache)
    if ((adapterResp as any).cachedTokensIn != null) {
      outcome.cachedTokensIn = (adapterResp as any).cachedTokensIn;
    }
    if ((adapterResp as any).cacheCreationIn != null) {
      outcome.cacheCreationIn = (adapterResp as any).cacheCreationIn;
    }

    outcome.outcome = "allow";
    outcome.denyReason = null;
    outcome.tokensIn = adapterResp.tokensIn || 0;
    outcome.tokensOut = adapterResp.tokensOut || 0;

    resp.outcome = "allow";
    resp.denyReason = null;
    resp.text = adapterResp.text;
    resp.schemaJson = adapterResp.schemaJson;
    resp.tokensIn = adapterResp.tokensIn || 0;
    resp.tokensOut = adapterResp.tokensOut || 0;
    resp.stopReason = (adapterResp as any).stopReason;
    // Chat-mode passthrough.
    if (adapterResp.needsToolExecution !== undefined) {
      resp.needsToolExecution = adapterResp.needsToolExecution;
    }
    if (adapterResp.response !== undefined) {
      resp.response = adapterResp.response;
    }

    return await _finalize(resp, outcome, started);
  } catch (err: unknown) {
    // Top-level safety net.
    // eslint-disable-next-line no-console
    console.error("[ai-gateway] dispatchCall fatal:", err && (err as Error).message);
    if (reservationId) {
      try { await budget.refund(reservationId); } catch (_e) { /* swallow */ }
    }
    outcome.denyReason = outcome.denyReason || "L1_provider_unavailable";
    resp.denyReason = resp.denyReason || "L1_provider_unavailable";
    return await _finalize(resp, outcome, started);
  }
}

async function _finalize(
  resp: AICallResponse,
  outcome: OutcomeRecord,
  started: number
): Promise<AICallResponse> {
  outcome.latencyMs = Date.now() - started;
  resp.latencyMs = outcome.latencyMs;
  try {
    await audit.record(outcome);
  } catch (_e) {
    // audit.record already swallows; double-guard.
  }
  return resp;
}

// ══════════════════════════════════════════════════════════════════════
// dispatchEmbed — parallel pipeline for embedding adapters.
// Same 5-layer skeleton as dispatchCall; only differs in adapter method.
// ══════════════════════════════════════════════════════════════════════

interface AIEmbedRequest {
  skill: string;
  tier: Tier;
  inputs: string[];
  metadata?: Record<string, unknown>;
}

interface AIEmbedResponse {
  outcome: "allow" | "deny";
  denyReason: DenyReason | null;
  vectors: number[][] | null;
  provider: string | null;
  model: string | null;
  tokensIn: number;
  latencyMs: number;
}

async function dispatchEmbed(req: AIEmbedRequest): Promise<AIEmbedResponse> {
  const started = Date.now();

  const outcome: OutcomeRecord = {
    ts: _nowIso(),
    skill: req.skill || "",
    tier: req.tier || "balanced",
    provider: null,
    model: null,
    tokensIn: 0,
    tokensOut: 0,
    outcome: "deny",
    denyReason: null,
    latencyMs: 0,
  };

  const resp: AIEmbedResponse = {
    outcome: "deny",
    denyReason: null,
    vectors: null,
    provider: null,
    model: null,
    tokensIn: 0,
    latencyMs: 0,
  };

  let reservationId: string | null = null;
  let provider: string | null = null;

  try {
    // L2 — Authz
    let authzResult: any;
    try {
      authzResult = await authz.check(req.skill, req.tier);
    } catch (_e) {
      authzResult = { allow: false, reason: "authz error" };
    }
    if (!authzResult.allow) {
      outcome.denyReason = "L2_authz";
      resp.denyReason = "L2_authz";
      return await _finalizeEmbed(resp, outcome, started);
    }
    provider = authzResult.provider;
    outcome.provider = provider;
    outcome.model = authzResult.model;
    resp.provider = provider;
    resp.model = authzResult.model;

    // L1 — Adapter
    const adapter = _getAdapter(provider as string);
    if (!adapter || typeof adapter.embed !== "function") {
      outcome.denyReason = "L1_provider_unavailable";
      resp.denyReason = "L1_provider_unavailable";
      return await _finalizeEmbed(resp, outcome, started);
    }

    // L4 — Circuit breaker
    const breakerResult = await breaker.guard(provider);
    if (!breakerResult.ok) {
      outcome.denyReason = "L4_circuit_open";
      resp.denyReason = "L4_circuit_open";
      return await _finalizeEmbed(resp, outcome, started);
    }

    // L3 — Budget reserve (embed has no output tokens; estimate input only).
    const estIn = adapter.estimateTokens(req.inputs || []);
    const reserveResult = await budget.reserve(req.skill, estIn, authzResult.dailyTokenQuota);
    if (!reserveResult.ok) {
      outcome.denyReason = "L3_budget_exhausted";
      resp.denyReason = "L3_budget_exhausted";
      return await _finalizeEmbed(resp, outcome, started);
    }
    reservationId = reserveResult.reservationId;

    let adapterResp;
    try {
      adapterResp = await adapter.embed({
        inputs: req.inputs,
        model: authzResult.model,
        baseUrl: authzResult.baseUrl,
        apiKeyEnv: authzResult.apiKeyEnv,
      });
      breaker.recordSuccess(provider);
    } catch (err: unknown) {
      breaker.recordFailure(provider as string);
      if (reservationId) await budget.refund(reservationId);
      reservationId = null;
      // eslint-disable-next-line no-console
      console.error("[ai-gateway] adapter.embed failed:", err && (err as Error).message);
      outcome.denyReason = "L1_provider_unavailable";
      resp.denyReason = "L1_provider_unavailable";
      return await _finalizeEmbed(resp, outcome, started);
    }

    if (reservationId) {
      await budget.commit(reservationId, adapterResp.tokensIn || 0);
      reservationId = null;
    }

    // Extract cache stats if adapter provided them (Anthropic prompt cache)
    if ((adapterResp as any).cachedTokensIn != null) {
      outcome.cachedTokensIn = (adapterResp as any).cachedTokensIn;
    }
    if ((adapterResp as any).cacheCreationIn != null) {
      outcome.cacheCreationIn = (adapterResp as any).cacheCreationIn;
    }

    outcome.outcome = "allow";
    outcome.denyReason = null;
    outcome.tokensIn = adapterResp.tokensIn || 0;
    outcome.tokensOut = 0;

    resp.outcome = "allow";
    resp.denyReason = null;
    resp.vectors = adapterResp.vectors || null;
    resp.tokensIn = adapterResp.tokensIn || 0;

    return await _finalizeEmbed(resp, outcome, started);
  } catch (err: unknown) {
    // eslint-disable-next-line no-console
    console.error("[ai-gateway] dispatchEmbed fatal:", err && (err as Error).message);
    if (reservationId) {
      try { await budget.refund(reservationId); } catch (_e) { /* swallow */ }
    }
    outcome.denyReason = outcome.denyReason || "L1_provider_unavailable";
    resp.denyReason = resp.denyReason || "L1_provider_unavailable";
    return await _finalizeEmbed(resp, outcome, started);
  }
}

async function _finalizeEmbed(
  resp: AIEmbedResponse,
  outcome: OutcomeRecord,
  started: number
): Promise<AIEmbedResponse> {
  outcome.latencyMs = Date.now() - started;
  resp.latencyMs = outcome.latencyMs;
  try { await audit.record(outcome); } catch (_e) { /* swallow */ }
  return resp;
}

export = { dispatchCall, dispatchEmbed, isLocalEndpoint, resolveEnv };
