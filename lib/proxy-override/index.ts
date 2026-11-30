"use strict";

// commons/ai-gateway/lib/proxy-override/index.ts
// ai-gateway: proxy-override single layer (replaces engine.ts vendor-endpoint + prefix blocks)
//
// Single place to resolve "original API vs proxy (9router)" endpoint +
// model-id prefix for ALL dispatchCall paths (tier binding, modelOverride,
// env-override) uniformly. Previously this logic was duplicated across
// authz/engine.ts (vendor endpoint resolution + 3 separate model-prefix
// blocks) and NEVER applied to the modelOverride path used by
// src/app/llm/client.ts — that gap caused PROD `L1_provider_unavailable`
// (DeepSeek modelOverride bypassed 9router routing entirely).
//
// Detection is whitelist-original-host based (not "does baseUrl contain
// 9router"), so it also covers alternate proxy hosts (9router2, ...).
//
// Config-driven (2026-07-19): family/prefix/host/env-name knobs moved to
// config/proxy.json (values = original hardcode) with .env override,
// mirroring authz/engine.ts _load()/_repoRoot()/AI_GATEWAY_CONFIG_ROOT
// pattern. Any load/parse failure falls back to DEFAULT_CONFIG so the
// gateway never throws.
//
// ROUTE + LANE (2026-11-30, v2.1.0): every family now has two ROUTES —
// `direct` (vendor endpoint, bare model id) and `proxy` (gateway). On the
// proxy a family can expose several LANES, each with its own model-id
// prefix (conventionally `api` = pay-per-token key on the gateway,
// `subscription` = OAuth/subscription account on the gateway). A v1 config
// carrying a single `prefix` is read as one lane named "default", so old
// config files behave exactly as before.

import path = require("path");
import fs = require("fs");

interface ProxyOverrideInput {
  provider?: string;
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  // Skill name — enables the per-skill lane env `AI_GATEWAY_LANE_<SKILL>`
  // (same name normalization as `AI_GATEWAY_MODEL_<SKILL>`).
  skill?: string;
  // Caller-requested lane (tier binding / modelOverride `lane` field).
  lane?: string;
}

interface ProxyOverrideResult {
  model: string;
  baseUrl?: string;
  apiKeyEnv?: string;
  // "none" = no family matched, input returned untouched.
  route: "direct" | "proxy" | "none";
  family: string | null;
  lane: string | null;
  // Env vars a CLI child process should inherit so its own model aliases
  // resolve to the chosen lane (only set for `cliAlias` families on proxy).
  childEnv?: Record<string, string>;
}

interface LaneConfig {
  prefix: string;
  // Env NAME of the credential to use on this lane when routed via proxy.
  // Absent/null → keep the existing token logic.
  tokenEnv?: string | null;
}

interface FamilyMatch {
  provider?: string;
  providerPrefix?: string;
  modelPrefix?: string;
  // When set, `modelPrefix` only matches if the provider is in this list.
  providers?: string[];
}

interface CliAliasConfig {
  // alias → env var NAME (e.g. { haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL" })
  env: Record<string, string>;
  // alias → bare model id
  models: Record<string, string>;
}

interface FamilyConfig {
  match: FamilyMatch;
  originalHosts: string[];
  baseUrlEnv: string[];
  proxyEnableEnv: string | null;
  switchTokenOnProxyHost: boolean;
  // v1 legacy — a single lane named "default".
  prefix?: string;
  // v2 — named lanes.
  lanes?: Record<string, LaneConfig>;
  laneByProvider?: Record<string, string>;
  defaultLane?: string;
  // Opt-in: CLI children get per-alias model env vars for the chosen lane.
  cliAlias?: CliAliasConfig;
  // Opt-in OFF switch: family participates in matching only once it is
  // explicitly configured (enable flag on, `AI_GATEWAY_ROUTE_<FAMILY>` set,
  // or one of its `baseUrlEnv` vars non-empty). Used by the families added
  // in v2.1.0 (openai, gemini) so they cannot hijack rows that v2.0.0 left
  // completely untouched (e.g. an `openai-compat` gpt row carrying its own
  // registry baseUrl).
  requireProxyEnable?: boolean;
}

interface ProxyConfig {
  proxy: { baseUrlEnv: string; tokenEnv: string; hostPattern: string };
  families: Record<string, FamilyConfig>;
  localDetect: { baseUrlEnv: string; forceLocalEnv: string };
}

// Defaults mirror the config/proxy.json committed alongside this file —
// used only when the file is missing/unreadable/malformed at runtime.
const DEFAULT_CONFIG: ProxyConfig = {
  proxy: { baseUrlEnv: "AI_9ROUTER_BASE_URL", tokenEnv: "AI_9ROUTER_TOKEN", hostPattern: "9router" },
  families: {
    anthropic: {
      originalHosts: ["api.anthropic.com"],
      match: { providerPrefix: "anthropic", modelPrefix: "claude" },
      baseUrlEnv: ["ANTHROPIC_BASE_URL_NEXUS", "ANTHROPIC_BASE_URL"],
      proxyEnableEnv: null,
      switchTokenOnProxyHost: false,
      lanes: { api: { prefix: "anthropic/" }, subscription: { prefix: "cc/" } },
      laneByProvider: { "anthropic-api": "api", "anthropic-cli": "subscription" },
      defaultLane: "subscription",
    },
    deepseek: {
      originalHosts: ["api.deepseek.com"],
      match: { provider: "deepseek-api", modelPrefix: "deepseek" },
      baseUrlEnv: ["DEEPSEEK_BASE_URL_NEXUS"],
      proxyEnableEnv: "AI_9ROUTER_RUNTIME_DEEPSEEK_API_ENABLE",
      switchTokenOnProxyHost: true,
      lanes: { api: { prefix: "ds/" } },
    },
    codex: {
      originalHosts: ["api.openai.com"],
      match: { provider: "codex-cli" },
      baseUrlEnv: ["OPENAI_CODEX_BASE_URL"],
      proxyEnableEnv: "AI_9ROUTER_RUNTIME_OPENAI_CLI_ENABLE",
      switchTokenOnProxyHost: false,
      lanes: { subscription: { prefix: "cx/" } },
    },
    openai: {
      originalHosts: ["api.openai.com"],
      match: { modelPrefix: "gpt-", providers: ["openai-compat"] },
      baseUrlEnv: ["OPENAI_BASE_URL_NEXUS"],
      proxyEnableEnv: "AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE",
      switchTokenOnProxyHost: true,
      lanes: { api: { prefix: "openai/" }, subscription: { prefix: "cx/" } },
      defaultLane: "api",
      requireProxyEnable: true,
    },
    gemini: {
      originalHosts: ["generativelanguage.googleapis.com"],
      match: { modelPrefix: "gemini-", providers: ["openai-compat"] },
      baseUrlEnv: ["GEMINI_BASE_URL_NEXUS"],
      proxyEnableEnv: "AI_9ROUTER_RUNTIME_GEMINI_API_ENABLE",
      switchTokenOnProxyHost: true,
      lanes: { api: { prefix: "gemini/" }, subscription: { prefix: "ag/" } },
      defaultLane: "api",
      requireProxyEnable: true,
    },
  },
  localDetect: { baseUrlEnv: "ANTHROPIC_BASE_URL", forceLocalEnv: "LOCAL_SERVICE_MODE" },
};

let _config: ProxyConfig | null = null;

function _packageRoot(): string {
  let dir = __dirname;
  for (let i = 0; i < 6; i += 1) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(__dirname, "..", "..");
}

// Test helper — force reload after mutating env / fixture file.
function _resetConfigCache(): void {
  _config = null;
}

function _loadProxyConfig(): ProxyConfig {
  if (_config) return _config;

  const candidates: string[] = [];
  const explicit = process.env.AI_GATEWAY_PROXY_CONFIG;
  if (explicit) candidates.push(explicit);
  const configRoot = process.env.AI_GATEWAY_CONFIG_ROOT;
  if (configRoot) candidates.push(path.join(configRoot, "config", "proxy.json"));
  // Co-located (works in dist tree after copy-assets, and in source tree).
  candidates.push(path.join(__dirname, "..", "..", "config", "proxy.json"));
  candidates.push(path.join(_packageRoot(), "config", "proxy.json"));

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) {
        const raw = JSON.parse(fs.readFileSync(candidate, "utf8")) as ProxyConfig;
        if (raw && raw.families) {
          _config = raw;
          return _config;
        }
      }
    } catch (_e) {
      // try next candidate
    }
  }

  _config = DEFAULT_CONFIG;
  return _config;
}

function _bool(v: string | undefined): boolean {
  const t = (v || "").trim().toLowerCase();
  return t === "1" || t === "true";
}

function _env(name: string | undefined | null): string {
  if (!name) return "";
  return (process.env[name] || "").trim();
}

/**
 * Skill/alias name → env var suffix: uppercase, `.` and `-` → `_`.
 * Single definition shared by `AI_GATEWAY_MODEL_<SKILL>` (index.ts) and
 * `AI_GATEWAY_LANE_<SKILL>` (below) so the two can never drift.
 */
function _envNameSuffix(name: string): string {
  return String(name || "").toUpperCase().replace(/[.\-]/g, "_");
}

/** Family key → env var suffix: uppercase, non-alphanumerics → `_`. */
function _familyEnvSuffix(familyKey: string): string {
  return String(familyKey || "").toUpperCase().replace(/[^A-Z0-9]/g, "_");
}

/** Lanes of a family, with v1 `prefix` read as a single lane "default". */
function _lanes(family: FamilyConfig): Record<string, LaneConfig> {
  if (family.lanes && Object.keys(family.lanes).length > 0) return family.lanes;
  if (family.prefix) return { default: { prefix: family.prefix } };
  return {};
}

function _routeEnv(familyKey: string): "direct" | "proxy" | null {
  const v = _env("AI_GATEWAY_ROUTE_" + _familyEnvSuffix(familyKey)).toLowerCase();
  if (v === "direct" || v === "proxy") return v;
  return null;
}

/**
 * A `requireProxyEnable` family only participates in matching once it is
 * explicitly configured. Keeps v2.1.0's new openai/gemini families invisible
 * (byte-identical v2.0.0 behaviour) until a consumer opts in.
 */
function _familyActive(familyKey: string, family: FamilyConfig): boolean {
  if (!family.requireProxyEnable) return true;
  if (_routeEnv(familyKey)) return true;
  if (family.proxyEnableEnv && _bool(process.env[family.proxyEnableEnv])) return true;
  for (const envName of family.baseUrlEnv || []) {
    if (_env(envName)) return true;
  }
  return false;
}

interface PrefixHit {
  prefix: string;
  owners: Array<{ family: string; lane: string }>;
}

/**
 * Strip ONE leading lane prefix (of any lane of any family) off the model.
 * Longest prefix wins so overlapping prefixes stay unambiguous. Stripping a
 * single prefix is what makes the whole layer idempotent AND lets a model
 * move across lanes (`cc/x` → `anthropic/x`, never `anthropic/cc/x`).
 */
function _strip(config: ProxyConfig, model: string): { bareModel: string; hit: PrefixHit | null } {
  const byPrefix: Record<string, Array<{ family: string; lane: string }>> = {};
  for (const familyKey of Object.keys(config.families)) {
    const lanes = _lanes(config.families[familyKey]);
    for (const laneName of Object.keys(lanes)) {
      const prefix = lanes[laneName].prefix;
      if (!prefix) continue;
      if (!byPrefix[prefix]) byPrefix[prefix] = [];
      byPrefix[prefix].push({ family: familyKey, lane: laneName });
    }
  }
  const prefixes = Object.keys(byPrefix).sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    if (model.startsWith(prefix)) {
      return { bareModel: model.slice(prefix.length), hit: { prefix, owners: byPrefix[prefix] } };
    }
  }
  return { bareModel: model, hit: null };
}

/**
 * Family match in PASSES across all families (v2.1.0): exact `provider`
 * first, then `providerPrefix`, then `modelPrefix` (honouring the optional
 * `providers` allowlist). v2.0.0 took the first family where ANY condition
 * matched, which made the result depend on config key order — e.g. provider
 * `codex-cli` + model `gpt-5.5` would resolve to whichever of `codex`
 * (exact provider) / `openai` (modelPrefix) happened to be declared first.
 */
function _family(config: ProxyConfig, provider: string | undefined, bareModel: string): string | null {
  const p = provider || "";
  const keys = Object.keys(config.families).filter((k) => _familyActive(k, config.families[k]));

  for (const key of keys) {
    const m = config.families[key].match;
    if (m.provider && p === m.provider) return key;
  }
  for (const key of keys) {
    const m = config.families[key].match;
    if (m.providerPrefix && p.indexOf(m.providerPrefix) === 0) return key;
  }
  for (const key of keys) {
    const m = config.families[key].match;
    if (!m.modelPrefix || !bareModel.startsWith(m.modelPrefix)) continue;
    if (Array.isArray(m.providers) && m.providers.indexOf(p) === -1) continue;
    return key;
  }
  return null;
}

function _isOriginalHost(family: FamilyConfig, url: string | undefined): boolean {
  const resolved = (url || "").trim();
  if (!resolved) return false;
  return (family.originalHosts || []).some((h) => resolved.includes(h));
}

/** Lane pick — first candidate that names a lane the family actually has. */
function _lane(
  family: FamilyConfig,
  lanes: Record<string, LaneConfig>,
  familyKey: string,
  input: ProxyOverrideInput,
  explicitLane: string | null,
): string | null {
  const names = Object.keys(lanes);
  if (names.length === 0) return null;
  const candidates: Array<string | undefined | null> = [
    input.skill ? _env("AI_GATEWAY_LANE_" + _envNameSuffix(input.skill)) : null,
    input.lane,
    explicitLane,
    _env("AI_GATEWAY_LANE_" + _familyEnvSuffix(familyKey)),
    family.laneByProvider ? family.laneByProvider[input.provider || ""] : null,
    family.defaultLane,
    names[0],
  ];
  for (const candidate of candidates) {
    const name = String(candidate || "").trim();
    if (name && lanes[name]) return name;
  }
  return null;
}

function applyProxyOverride(input: ProxyOverrideInput): ProxyOverrideResult {
  const config = _loadProxyConfig();
  const originalModel = input.model;
  const { bareModel, hit } = _strip(config, originalModel);

  const familyKey = _family(config, input.provider, bareModel);
  if (!familyKey) {
    // Non-family provider (gemini-cli, openai-embeddings, ...) — untouched,
    // including the ORIGINAL (unstripped) model string.
    return {
      model: originalModel,
      baseUrl: input.baseUrl,
      apiKeyEnv: input.apiKeyEnv,
      route: "none",
      family: null,
      lane: null,
    };
  }
  const family = config.families[familyKey];
  const lanes = _lanes(family);

  // An explicit prefix on the incoming model only names a lane when that
  // prefix belongs to the MATCHED family (prefixes can be shared, e.g. cx/).
  let explicitLane: string | null = null;
  if (hit) {
    const owner = hit.owners.find((o) => o.family === familyKey);
    if (owner) explicitLane = owner.lane;
  }

  let baseUrl = input.baseUrl;
  let apiKeyEnv = input.apiKeyEnv;
  let route: "direct" | "proxy" = "direct";

  // Unforced resolution — v2.0.0 logic verbatim.
  const resolveNatural = (): void => {
    let endpoint = "";
    for (const envName of family.baseUrlEnv || []) {
      const v = _env(envName);
      if (v) {
        endpoint = v;
        break;
      }
    }
    if (family.proxyEnableEnv && _bool(process.env[family.proxyEnableEnv])) {
      baseUrl = process.env[config.proxy.baseUrlEnv];
      apiKeyEnv = config.proxy.tokenEnv;
    } else if (endpoint) {
      baseUrl = endpoint;
      if (family.switchTokenOnProxyHost && baseUrl.indexOf(config.proxy.hostPattern) !== -1) {
        apiKeyEnv = config.proxy.tokenEnv;
      }
    }
    const resolved = (baseUrl || "").trim();
    route = !resolved || _isOriginalHost(family, resolved) ? "direct" : "proxy";
  };

  const forced = _routeEnv(familyKey);
  if (forced === "direct") {
    // Keep an original-host base URL; anything else (a proxy URL) is dropped
    // so the vendor SDK falls back to its own default endpoint.
    baseUrl = _isOriginalHost(family, input.baseUrl) ? input.baseUrl : undefined;
    apiKeyEnv = input.apiKeyEnv;
    route = "direct";
  } else if (forced === "proxy") {
    let proxyUrl = "";
    for (const envName of family.baseUrlEnv || []) {
      const v = _env(envName);
      if (v && !_isOriginalHost(family, v)) {
        proxyUrl = v;
        break;
      }
    }
    if (!proxyUrl) proxyUrl = _env(config.proxy.baseUrlEnv);
    if (proxyUrl) {
      baseUrl = proxyUrl;
      route = "proxy";
      if (family.proxyEnableEnv && _bool(process.env[family.proxyEnableEnv])) {
        apiKeyEnv = config.proxy.tokenEnv;
      } else if (family.switchTokenOnProxyHost && proxyUrl.indexOf(config.proxy.hostPattern) !== -1) {
        apiKeyEnv = config.proxy.tokenEnv;
      }
    } else {
      // No proxy URL anywhere — never throw, behave as unforced.
      resolveNatural();
    }
  } else {
    resolveNatural();
  }

  if (route === "direct") {
    return { model: bareModel, baseUrl, apiKeyEnv, route, family: familyKey, lane: null };
  }

  const laneName = _lane(family, lanes, familyKey, input, explicitLane);
  const lane = laneName ? lanes[laneName] : null;
  const prefix = (lane && lane.prefix) || "";
  if (lane && lane.tokenEnv) apiKeyEnv = lane.tokenEnv;

  const result: ProxyOverrideResult = {
    model: prefix + bareModel,
    baseUrl,
    apiKeyEnv,
    route,
    family: familyKey,
    lane: laneName,
  };

  // CLI child env — opt-in per family. Lets a CLI that resolves its own
  // aliases (claude -p --model haiku) land on the chosen lane.
  if (family.cliAlias && family.cliAlias.env && family.cliAlias.models) {
    const childEnv: Record<string, string> = {};
    for (const alias of Object.keys(family.cliAlias.env)) {
      const envName = family.cliAlias.env[alias];
      const aliasModel = family.cliAlias.models[alias];
      if (!envName || !aliasModel) continue;
      childEnv[envName] = prefix + aliasModel;
    }
    if (Object.keys(childEnv).length > 0) result.childEnv = childEnv;
  }

  return result;
}

export = { applyProxyOverride, _resetConfigCache, _loadProxyConfig, _envNameSuffix };
