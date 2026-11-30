"use strict";

// commons/ai-gateway/test/route-lane.test.js
// Run: npm test (uses node --test). Build dist/ first (npm run build).
//
// Covers the generalized route + lane resolution added 2026-11-30 (v2.1.0):
//   route = "direct" (vendor endpoint, bare model) | "proxy" (gateway)
//   lane  = named model-id prefix on the proxy ("api" | "subscription" | ...)
//
// Complements test/proxy-override.test.js (v2.0.0 single-prefix behaviour,
// still asserted there unchanged) and test/proxy-config.test.js (config
// loading / fallback). The one intended behaviour change vs v2.0.0 is that
// provider `anthropic-api` now lands on the `api` lane (`anthropic/`) while
// `anthropic-cli` keeps `cc/`.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");

const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");

const PROXY_URL = "https://9router.example.com/v1";

const ENV_KEYS = [
  "AI_GATEWAY_PROXY_CONFIG",
  "ANTHROPIC_BASE_URL_NEXUS",
  "ANTHROPIC_BASE_URL",
  "OPENAI_CODEX_BASE_URL",
  "OPENAI_BASE_URL_NEXUS",
  "GEMINI_BASE_URL_NEXUS",
  "DEEPSEEK_BASE_URL_NEXUS",
  "AI_9ROUTER_RUNTIME_DEEPSEEK_API_ENABLE",
  "AI_9ROUTER_RUNTIME_OPENAI_CLI_ENABLE",
  "AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE",
  "AI_9ROUTER_RUNTIME_GEMINI_API_ENABLE",
  "AI_9ROUTER_BASE_URL",
  "AI_9ROUTER_TOKEN",
  "AI_GATEWAY_ROUTE_ANTHROPIC",
  "AI_GATEWAY_ROUTE_OPENAI",
  "AI_GATEWAY_ROUTE_GEMINI",
  "AI_GATEWAY_LANE_ANTHROPIC",
  "AI_GATEWAY_LANE_OPENAI",
  "AI_GATEWAY_LANE_GEMINI",
  "AI_GATEWAY_LANE_DEEPSEEK",
  "AI_GATEWAY_LANE_CODEX",
  "AI_GATEWAY_LANE_ROUTE_LANE_SKILL",
  "LOCAL_SERVICE_MODE",
];

function _snapshotEnv() {
  const snap = {};
  for (const k of ENV_KEYS) snap[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  return snap;
}

function _restoreEnv(snap) {
  for (const k of ENV_KEYS) {
    if (snap[k] === undefined) delete process.env[k];
    else process.env[k] = snap[k];
  }
  _load()._resetConfigCache();
}

function _load() {
  return require(path.join(DIST, "lib", "proxy-override", "index.js"));
}

function _apply(input) {
  const { applyProxyOverride, _resetConfigCache } = _load();
  _resetConfigCache();
  return applyProxyOverride(input);
}

function _writeFixture(obj) {
  const p = path.join(
    os.tmpdir(),
    `ai-gateway-route-lane-${Date.now()}-${Math.random().toString(36).slice(2)}.json`,
  );
  fs.writeFileSync(p, JSON.stringify(obj), "utf8");
  return p;
}

// ── 1. lane per provider ───────────────────────────────────────────────────

test("1a. anthropic-api via proxy → api lane (anthropic/)", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-api", model: "claude-sonnet-4-6" });
    assert.equal(r.model, "anthropic/claude-sonnet-4-6");
    assert.equal(r.route, "proxy");
    assert.equal(r.family, "anthropic");
    assert.equal(r.lane, "api");
  } finally {
    _restoreEnv(snap);
  }
});

test("1b. anthropic-cli via proxy → subscription lane (cc/)", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-cli", model: "claude-sonnet-4-6" });
    assert.equal(r.model, "cc/claude-sonnet-4-6");
    assert.equal(r.lane, "subscription");
  } finally {
    _restoreEnv(snap);
  }
});

test("1c. modelPrefix-only match (no provider) via proxy → defaultLane (cc/)", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ model: "claude-sonnet-4-6" });
    assert.equal(r.model, "cc/claude-sonnet-4-6");
    assert.equal(r.lane, "subscription", "defaultLane applies when no laneByProvider entry");
  } finally {
    _restoreEnv(snap);
  }
});

// ── 2. direct route ────────────────────────────────────────────────────────

test("2. direct route (no base URL, and api.anthropic.com) → bare model for both adapters", () => {
  const snap = _snapshotEnv();
  try {
    for (const provider of ["anthropic-api", "anthropic-cli"]) {
      const bare = _apply({ provider, model: "claude-sonnet-4-6" });
      assert.equal(bare.model, "claude-sonnet-4-6", `${provider} no-baseUrl`);
      assert.equal(bare.route, "direct");
      assert.equal(bare.lane, null);
      assert.equal(bare.family, "anthropic");

      const vendor = _apply({
        provider,
        model: "claude-sonnet-4-6",
        baseUrl: "https://api.anthropic.com",
      });
      assert.equal(vendor.model, "claude-sonnet-4-6", `${provider} vendor host`);
      assert.equal(vendor.route, "direct");
      assert.equal(vendor.baseUrl, "https://api.anthropic.com");
    }
  } finally {
    _restoreEnv(snap);
  }
});

// ── 3. idempotency + cross-lane rewrite ────────────────────────────────────

test("3a. cross-lane rewrite: cc/claude-x with lane api → anthropic/claude-x (never nested)", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-cli", model: "cc/claude-x", lane: "api" });
    assert.equal(r.model, "anthropic/claude-x");
  } finally {
    _restoreEnv(snap);
  }
});

test("3b. idempotent: anthropic/claude-x re-applied on the api lane is unchanged", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r1 = _apply({ provider: "anthropic-api", model: "claude-x" });
    const r2 = _apply({
      provider: "anthropic-api",
      model: r1.model,
      baseUrl: r1.baseUrl,
      apiKeyEnv: r1.apiKeyEnv,
    });
    assert.equal(r2.model, "anthropic/claude-x");
    assert.equal((r2.model.match(/anthropic\//g) || []).length, 1, `double-prefixed: ${r2.model}`);
  } finally {
    _restoreEnv(snap);
  }
});

test("3c. explicit cc/ prefix on an anthropic-api call beats laneByProvider", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-api", model: "cc/claude-x" });
    assert.equal(r.model, "cc/claude-x");
    assert.equal(r.lane, "subscription");
  } finally {
    _restoreEnv(snap);
  }
});

// ── 4. lane precedence chain ───────────────────────────────────────────────

test("4a. AI_GATEWAY_LANE_<SKILL> wins over every other source", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_LANE_ROUTE_LANE_SKILL = "api";
  process.env.AI_GATEWAY_LANE_ANTHROPIC = "subscription";
  try {
    const r = _apply({
      provider: "anthropic-cli",
      model: "cc/claude-x",
      skill: "route-lane.skill",
      lane: "subscription",
    });
    assert.equal(r.lane, "api");
    assert.equal(r.model, "anthropic/claude-x");
  } finally {
    _restoreEnv(snap);
  }
});

test("4b. input.lane wins over explicit prefix / family env / laneByProvider", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_LANE_ANTHROPIC = "subscription";
  try {
    const r = _apply({ provider: "anthropic-cli", model: "cc/claude-x", lane: "api" });
    assert.equal(r.lane, "api");
  } finally {
    _restoreEnv(snap);
  }
});

test("4c. explicit model prefix wins over AI_GATEWAY_LANE_<FAMILY>", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_LANE_ANTHROPIC = "api";
  try {
    const r = _apply({ provider: "anthropic-api", model: "cc/claude-x" });
    assert.equal(r.lane, "subscription");
  } finally {
    _restoreEnv(snap);
  }
});

test("4d. AI_GATEWAY_LANE_<FAMILY> wins over laneByProvider", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_LANE_ANTHROPIC = "api";
  try {
    const r = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.equal(r.lane, "api", "family lane env overrides laneByProvider subscription");
  } finally {
    _restoreEnv(snap);
  }
});

test("4e. laneByProvider wins over defaultLane", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-api", model: "claude-x" });
    assert.equal(r.lane, "api", "defaultLane is 'subscription' — laneByProvider must win");
  } finally {
    _restoreEnv(snap);
  }
});

test("4f. defaultLane applies when nothing else names a lane", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-other", model: "claude-x" });
    assert.equal(r.lane, "subscription");
  } finally {
    _restoreEnv(snap);
  }
});

test("4g. first lane applies when the family declares no defaultLane", () => {
  const snap = _snapshotEnv();
  process.env.DEEPSEEK_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "deepseek-api", model: "deepseek-v4-pro" });
    assert.equal(r.lane, "api");
    assert.equal(r.model, "ds/deepseek-v4-pro");
  } finally {
    _restoreEnv(snap);
  }
});

test("4h. unknown lane name is ignored (falls through to the next source)", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_LANE_ANTHROPIC = "does-not-exist";
  try {
    const viaEnv = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.equal(viaEnv.lane, "subscription", "unknown family lane env ignored");
    const viaInput = _apply({ provider: "anthropic-api", model: "claude-x", lane: "nope" });
    assert.equal(viaInput.lane, "api", "unknown input lane ignored");
  } finally {
    _restoreEnv(snap);
  }
});

// ── 5. forced route via AI_GATEWAY_ROUTE_<FAMILY> ──────────────────────────

test("5a. AI_GATEWAY_ROUTE_ANTHROPIC=direct beats a proxy base URL env", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_ROUTE_ANTHROPIC = "direct";
  try {
    const r = _apply({ provider: "anthropic-cli", model: "claude-x", apiKeyEnv: "ANTHROPIC_API_KEY_NEXUS" });
    assert.equal(r.model, "claude-x");
    assert.equal(r.route, "direct");
    assert.equal(r.baseUrl, undefined, "proxy URL must be dropped, vendor default used");
    assert.equal(r.apiKeyEnv, "ANTHROPIC_API_KEY_NEXUS", "caller apiKeyEnv kept");
  } finally {
    _restoreEnv(snap);
  }
});

test("5b. AI_GATEWAY_ROUTE_ANTHROPIC=direct keeps an original-host input baseUrl", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  process.env.AI_GATEWAY_ROUTE_ANTHROPIC = "direct";
  try {
    const r = _apply({ provider: "anthropic-cli", model: "claude-x", baseUrl: "https://api.anthropic.com" });
    assert.equal(r.baseUrl, "https://api.anthropic.com");
    assert.equal(r.model, "claude-x");
  } finally {
    _restoreEnv(snap);
  }
});

test("5c. AI_GATEWAY_ROUTE_ANTHROPIC=proxy with only AI_9ROUTER_BASE_URL set → proxied", () => {
  const snap = _snapshotEnv();
  process.env.AI_GATEWAY_ROUTE_ANTHROPIC = "proxy";
  process.env.AI_9ROUTER_BASE_URL = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.equal(r.route, "proxy");
    assert.equal(r.baseUrl, PROXY_URL);
    assert.equal(r.model, "cc/claude-x");
  } finally {
    _restoreEnv(snap);
  }
});

test("5d. AI_GATEWAY_ROUTE_ANTHROPIC=proxy with no proxy URL anywhere: no throw, behaves as non-forced", () => {
  const snap = _snapshotEnv();
  process.env.AI_GATEWAY_ROUTE_ANTHROPIC = "proxy";
  try {
    let r;
    assert.doesNotThrow(() => {
      r = _apply({ provider: "anthropic-cli", model: "claude-x" });
    });
    assert.equal(r.route, "direct");
    assert.equal(r.model, "claude-x");
    assert.equal(r.baseUrl, undefined);
  } finally {
    _restoreEnv(snap);
  }
});

// ── 6. v1 config backward compatibility ───────────────────────────────────

const V1_FIXTURE = {
  proxy: { baseUrlEnv: "AI_9ROUTER_BASE_URL", tokenEnv: "AI_9ROUTER_TOKEN", hostPattern: "9router" },
  families: {
    anthropic: {
      prefix: "cc/",
      originalHosts: ["api.anthropic.com"],
      match: { providerPrefix: "anthropic", modelPrefix: "claude" },
      baseUrlEnv: ["ANTHROPIC_BASE_URL_NEXUS", "ANTHROPIC_BASE_URL"],
      proxyEnableEnv: null,
      switchTokenOnProxyHost: false,
    },
  },
  localDetect: { baseUrlEnv: "ANTHROPIC_BASE_URL", forceLocalEnv: "LOCAL_SERVICE_MODE" },
};

test("6. v1 config (prefix only) behaves exactly as v2.0.0 — single 'default' lane for both adapters", () => {
  const snap = _snapshotEnv();
  const fixturePath = _writeFixture(V1_FIXTURE);
  process.env.AI_GATEWAY_PROXY_CONFIG = fixturePath;
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const api = _apply({ provider: "anthropic-api", model: "claude-x" });
    const cli = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.equal(api.model, "cc/claude-x", "v1 prefix applies to anthropic-api too (pre-2.1.0 behaviour)");
    assert.equal(cli.model, "cc/claude-x");
    assert.equal(api.lane, "default");
    // Idempotent, and no lane to switch to.
    const again = _apply({ provider: "anthropic-api", model: api.model, baseUrl: api.baseUrl, lane: "api" });
    assert.equal(again.model, "cc/claude-x");
  } finally {
    fs.unlinkSync(fixturePath);
    _restoreEnv(snap);
  }
});

// ── 7. pass-ordered family matching ───────────────────────────────────────

test("7. pass-ordered matching: provider codex-cli + model gpt-5.5 → family codex, either config order", () => {
  const snap = _snapshotEnv();
  const base = {
    proxy: { baseUrlEnv: "AI_9ROUTER_BASE_URL", tokenEnv: "AI_9ROUTER_TOKEN", hostPattern: "9router" },
    localDetect: { baseUrlEnv: "ANTHROPIC_BASE_URL", forceLocalEnv: "LOCAL_SERVICE_MODE" },
  };
  const codex = {
    originalHosts: ["api.openai.com"],
    match: { provider: "codex-cli" },
    baseUrlEnv: ["OPENAI_CODEX_BASE_URL"],
    proxyEnableEnv: "AI_9ROUTER_RUNTIME_OPENAI_CLI_ENABLE",
    switchTokenOnProxyHost: false,
    lanes: { subscription: { prefix: "cx/" } },
  };
  const openai = {
    originalHosts: ["api.openai.com"],
    match: { modelPrefix: "gpt-", providers: ["openai-compat", "codex-cli"] },
    baseUrlEnv: ["OPENAI_BASE_URL_NEXUS"],
    proxyEnableEnv: "AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE",
    switchTokenOnProxyHost: true,
    lanes: { api: { prefix: "openai/" } },
    defaultLane: "api",
  };
  const orders = [
    { codex, openai },
    { openai, codex },
  ];
  for (const families of orders) {
    const fixturePath = _writeFixture({ ...base, families });
    process.env.AI_GATEWAY_PROXY_CONFIG = fixturePath;
    process.env.OPENAI_CODEX_BASE_URL = PROXY_URL;
    try {
      const r = _apply({ provider: "codex-cli", model: "gpt-5.5" });
      assert.equal(r.family, "codex", `order ${Object.keys(families).join(",")}`);
      assert.equal(r.model, "cx/gpt-5.5");
    } finally {
      fs.unlinkSync(fixturePath);
      delete process.env.AI_GATEWAY_PROXY_CONFIG;
      delete process.env.OPENAI_CODEX_BASE_URL;
    }
  }
  _restoreEnv(snap);
});

// ── 8. new openai / gemini families: off by default ───────────────────────

test("8a. new families OFF by default: openai-compat gpt + gemini rows untouched", () => {
  const snap = _snapshotEnv();
  try {
    // Mirrors the registry rows codex_api / gemini_api (own baseUrl, no flag).
    const gpt = _apply({
      provider: "openai-compat",
      model: "gpt-5.5",
      baseUrl: "https://proxy.example.com/v1",
      apiKeyEnv: "TEST_CODEX_API_KEY",
    });
    assert.equal(gpt.model, "gpt-5.5", "must stay bare — v2.0.0 left this row alone");
    assert.equal(gpt.route, "none");
    assert.equal(gpt.family, null);
    assert.equal(gpt.baseUrl, "https://proxy.example.com/v1");
    assert.equal(gpt.apiKeyEnv, "TEST_CODEX_API_KEY");

    const gem = _apply({
      provider: "openai-compat",
      model: "gemini-2.5-flash",
      baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
      apiKeyEnv: "TEST_GEMINI_API_KEY",
    });
    assert.equal(gem.model, "gemini-2.5-flash");
    assert.equal(gem.route, "none");
    assert.equal(gem.apiKeyEnv, "TEST_GEMINI_API_KEY");

    // An openai-compat row whose model matches neither prefix.
    const other = _apply({ provider: "openai-compat", model: "mixtral-8x22b", baseUrl: "https://x.example.com" });
    assert.equal(other.route, "none");
    assert.equal(other.model, "mixtral-8x22b");
  } finally {
    _restoreEnv(snap);
  }
});

test("8b. openai family ON via enable flag → openai/ + proxy baseUrl + proxy token", () => {
  const snap = _snapshotEnv();
  process.env.AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE = "1";
  process.env.AI_9ROUTER_BASE_URL = PROXY_URL;
  process.env.AI_9ROUTER_TOKEN = "test-token";
  try {
    const r = _apply({
      provider: "openai-compat",
      model: "gpt-5.5",
      baseUrl: "https://api.openai.com/v1",
      apiKeyEnv: "OPENAI_API_KEY_NEXUS",
    });
    assert.equal(r.model, "openai/gpt-5.5");
    assert.equal(r.family, "openai");
    assert.equal(r.lane, "api");
    assert.equal(r.baseUrl, PROXY_URL);
    assert.equal(r.apiKeyEnv, "AI_9ROUTER_TOKEN");
  } finally {
    _restoreEnv(snap);
  }
});

test("8c. gemini family ON via enable flag → gemini/, lane env subscription → ag/", () => {
  const snap = _snapshotEnv();
  process.env.AI_9ROUTER_RUNTIME_GEMINI_API_ENABLE = "1";
  process.env.AI_9ROUTER_BASE_URL = PROXY_URL;
  process.env.AI_9ROUTER_TOKEN = "test-token";
  try {
    const api = _apply({ provider: "openai-compat", model: "gemini-2.5-flash" });
    assert.equal(api.model, "gemini/gemini-2.5-flash");
    assert.equal(api.apiKeyEnv, "AI_9ROUTER_TOKEN");

    process.env.AI_GATEWAY_LANE_GEMINI = "subscription";
    const sub = _apply({ provider: "openai-compat", model: "gemini-2.5-flash" });
    assert.equal(sub.model, "ag/gemini-2.5-flash");
    assert.equal(sub.lane, "subscription");
  } finally {
    _restoreEnv(snap);
  }
});

test("8d. openai lane env subscription → cx/", () => {
  const snap = _snapshotEnv();
  process.env.AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE = "1";
  process.env.AI_9ROUTER_BASE_URL = PROXY_URL;
  process.env.AI_GATEWAY_LANE_OPENAI = "subscription";
  try {
    const r = _apply({ provider: "openai-compat", model: "gpt-5.5" });
    assert.equal(r.model, "cx/gpt-5.5");
  } finally {
    _restoreEnv(snap);
  }
});

test("8e. provider gemini-cli / openai-embeddings / antigravity-cli stay untouched with the flags on", () => {
  const snap = _snapshotEnv();
  process.env.AI_9ROUTER_RUNTIME_GEMINI_API_ENABLE = "1";
  process.env.AI_9ROUTER_RUNTIME_OPENAI_API_ENABLE = "1";
  process.env.AI_9ROUTER_BASE_URL = PROXY_URL;
  try {
    const cli = _apply({ provider: "gemini-cli", model: "gemini-2.5-flash" });
    assert.equal(cli.route, "none", "gemini-cli is not in gemini.match.providers");
    assert.equal(cli.model, "gemini-2.5-flash");

    const embed = _apply({
      provider: "openai-embeddings",
      model: "gpt-text-embedding-3-small",
      baseUrl: "https://api.openai.com/v1",
    });
    assert.equal(embed.route, "none");
    assert.equal(embed.model, "gpt-text-embedding-3-small");

    const ag = _apply({ provider: "antigravity-cli", model: "antigravity/gemini-3.1-pro-low" });
    assert.equal(ag.route, "none");
    assert.equal(ag.model, "antigravity/gemini-3.1-pro-low");
  } finally {
    _restoreEnv(snap);
  }
});

test("8f. AI_GATEWAY_ROUTE_OPENAI alone activates the family (direct → bare model)", () => {
  const snap = _snapshotEnv();
  process.env.AI_GATEWAY_ROUTE_OPENAI = "direct";
  try {
    const r = _apply({ provider: "openai-compat", model: "gpt-5.5", baseUrl: "https://proxy.example.com/v1" });
    assert.equal(r.family, "openai");
    assert.equal(r.route, "direct");
    assert.equal(r.model, "gpt-5.5");
    assert.equal(r.baseUrl, undefined);
  } finally {
    _restoreEnv(snap);
  }
});

// ── 9. invariant: proxy route always carries the lane prefix ──────────────

test("9. invariant: every family × lane on the proxy route returns the lane prefix", () => {
  const snap = _snapshotEnv();
  process.env.AI_9ROUTER_BASE_URL = PROXY_URL;
  try {
    const { _loadProxyConfig, _resetConfigCache } = _load();
    _resetConfigCache();
    const config = _loadProxyConfig();
    for (const familyKey of Object.keys(config.families)) {
      const family = config.families[familyKey];
      const match = family.match || {};
      const provider =
        match.provider ||
        match.providerPrefix ||
        (Array.isArray(match.providers) && match.providers[0]) ||
        "x";
      const model = (match.modelPrefix || "") + "test-model";
      const familyEnv = familyKey.toUpperCase().replace(/[^A-Z0-9]/g, "_");
      process.env["AI_GATEWAY_ROUTE_" + familyEnv] = "proxy";
      try {
        const lanes = family.lanes || { default: { prefix: family.prefix } };
        for (const laneName of Object.keys(lanes)) {
          const r = _apply({ provider, model, lane: laneName });
          assert.equal(r.family, familyKey, `${familyKey}: family match`);
          assert.equal(r.route, "proxy", `${familyKey}/${laneName}: forced proxy`);
          assert.equal(r.lane, laneName, `${familyKey}/${laneName}: lane picked`);
          assert.ok(
            r.model.startsWith(lanes[laneName].prefix),
            `${familyKey}/${laneName}: expected prefix ${lanes[laneName].prefix}, got ${r.model}`,
          );
          assert.notEqual(r.model, model, `${familyKey}/${laneName}: must not be bare`);
        }
      } finally {
        delete process.env["AI_GATEWAY_ROUTE_" + familyEnv];
      }
    }
  } finally {
    _restoreEnv(snap);
  }
});

// ── 10. childEnv ──────────────────────────────────────────────────────────

const CLI_ALIAS_FIXTURE = {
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
      cliAlias: {
        env: {
          haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
          sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
          opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
        },
        models: {
          haiku: "claude-haiku-4-5",
          sonnet: "claude-sonnet-4-6",
          opus: "claude-opus-4-7",
        },
      },
    },
  },
  localDetect: { baseUrlEnv: "ANTHROPIC_BASE_URL", forceLocalEnv: "LOCAL_SERVICE_MODE" },
};

test("10a. childEnv absent with the default config (cliAlias is opt-in)", () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const r = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.equal(r.childEnv, undefined);
  } finally {
    _restoreEnv(snap);
  }
});

test("10b. childEnv present + prefixed with the chosen lane (cliAlias fixture)", () => {
  const snap = _snapshotEnv();
  const fixturePath = _writeFixture(CLI_ALIAS_FIXTURE);
  process.env.AI_GATEWAY_PROXY_CONFIG = fixturePath;
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  try {
    const sub = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.deepEqual(sub.childEnv, {
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "cc/claude-haiku-4-5",
      ANTHROPIC_DEFAULT_SONNET_MODEL: "cc/claude-sonnet-4-6",
      ANTHROPIC_DEFAULT_OPUS_MODEL: "cc/claude-opus-4-7",
    });

    const api = _apply({ provider: "anthropic-cli", model: "claude-x", lane: "api" });
    assert.equal(api.childEnv.ANTHROPIC_DEFAULT_OPUS_MODEL, "anthropic/claude-opus-4-7");

    // Direct route → no childEnv at all.
    delete process.env.ANTHROPIC_BASE_URL_NEXUS;
    const direct = _apply({ provider: "anthropic-cli", model: "claude-x" });
    assert.equal(direct.childEnv, undefined);
  } finally {
    fs.unlinkSync(fixturePath);
    _restoreEnv(snap);
  }
});

test("10c. CLI adapter merge helper never overrides a name already set in process.env", () => {
  const { _mergeChildEnv } = require(path.join(DIST, "adapters", "subscription", "anthropic-cli.js"));
  const parent = { ANTHROPIC_DEFAULT_OPUS_MODEL: "cc/pinned-by-operator", ANTHROPIC_DEFAULT_HAIKU_MODEL: "   " };
  const child = {
    ANTHROPIC_DEFAULT_OPUS_MODEL: "anthropic/claude-opus-4-7",
    ANTHROPIC_DEFAULT_HAIKU_MODEL: "anthropic/claude-haiku-4-5",
    ANTHROPIC_DEFAULT_SONNET_MODEL: "anthropic/claude-sonnet-4-6",
  };
  const merged = _mergeChildEnv(parent, child);
  assert.equal(merged.ANTHROPIC_DEFAULT_OPUS_MODEL, undefined, "non-empty parent value wins");
  assert.equal(merged.ANTHROPIC_DEFAULT_HAIKU_MODEL, "anthropic/claude-haiku-4-5", "whitespace-only parent is overridable");
  assert.equal(merged.ANTHROPIC_DEFAULT_SONNET_MODEL, "anthropic/claude-sonnet-4-6");
  assert.deepEqual(_mergeChildEnv(parent, undefined), {}, "no childEnv → nothing added");
});

// ── 11. dispatch-level: lane from tier binding + modelOverride ────────────

function _loadGateway() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(DIST + path.sep)) delete require.cache[key];
  }
  const tmpLog = path.join(ROOT, "test", ".tmp-audit-route-lane.log");
  try { fs.unlinkSync(tmpLog); } catch (_e) { /* ignore */ }
  process.env.AI_GATEWAY_AUDIT_LOG_PATH = tmpLog;
  return { gw: require(path.join(DIST, "index.js")), tmpLog };
}

// Stub the CLI spawn so no real `claude` subprocess runs; the resolved model
// is visible on the response regardless of the adapter outcome.
function _stubSpawn() {
  const cpModule = require("child_process");
  const orig = cpModule.spawn;
  cpModule.spawn = function _spawnStub() {
    const { EventEmitter } = require("node:events");
    const child = new EventEmitter();
    child.pid = process.pid;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from("ok"));
      child.emit("close", 0, null);
    });
    return child;
  };
  return function restore() { cpModule.spawn = orig; };
}

test("11a. tier-binding `lane` reaches the resolver (policies.json binding carries a lane)", async () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  const restoreSpawn = _stubSpawn();
  const { gw } = _loadGateway();
  const policiesPath = path.join(DIST, "authz", "policies.json");
  const policies = require(policiesPath);
  const testSkill = "__test.route-lane-binding";
  policies.skills[testSkill] = {
    tiers: { balanced: { provider: "anthropic-cli", model: "claude-sonnet-4-6", lane: "api" } },
    maxOutputTokens: 1024,
    dailyTokenQuota: 2000000,
  };
  const authz = require(path.join(DIST, "authz", "engine.js"));
  authz._reset();
  try {
    const r = await gw.dispatchCall({ skill: testSkill, tier: "balanced", prompt: "x" });
    assert.equal(r.model, "anthropic/claude-sonnet-4-6", "binding lane 'api' overrides laneByProvider cc/");
    assert.equal(r.provider, "anthropic-cli");
  } finally {
    delete policies.skills[testSkill];
    authz._reset();
    restoreSpawn();
    _restoreEnv(snap);
  }
});

test("11b. modelOverride `lane` reaches the resolver", async () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  const restoreSpawn = _stubSpawn();
  const { gw } = _loadGateway();
  try {
    const r = await gw.dispatchCall({
      skill: "crawler.extract",
      tier: "balanced",
      prompt: "x",
      modelOverride: { provider: "anthropic-cli", model: "claude-opus-4-7", lane: "api" },
    });
    assert.equal(r.model, "anthropic/claude-opus-4-7");

    const subscription = await gw.dispatchCall({
      skill: "crawler.extract",
      tier: "balanced",
      prompt: "x",
      modelOverride: { provider: "anthropic-cli", model: "claude-opus-4-7" },
    });
    assert.equal(subscription.model, "cc/claude-opus-4-7", "no lane → laneByProvider subscription");
  } finally {
    restoreSpawn();
    _restoreEnv(snap);
  }
});

test("11c. audit entry carries route + lane", async () => {
  const snap = _snapshotEnv();
  process.env.ANTHROPIC_BASE_URL_NEXUS = PROXY_URL;
  const restoreSpawn = _stubSpawn();
  const { gw, tmpLog } = _loadGateway();
  try {
    await gw.dispatchCall({
      skill: "crawler.extract",
      tier: "balanced",
      prompt: "x",
      modelOverride: { provider: "anthropic-cli", model: "claude-opus-4-7", lane: "api" },
    });
    await new Promise((r) => setTimeout(r, 30));
    const lines = fs.readFileSync(tmpLog, "utf8").trim().split("\n").filter(Boolean);
    const rec = JSON.parse(lines[lines.length - 1]);
    assert.equal(rec.route, "proxy");
    assert.equal(rec.lane, "api");
  } finally {
    restoreSpawn();
    _restoreEnv(snap);
  }
});
