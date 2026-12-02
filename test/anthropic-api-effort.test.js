"use strict";

// effort (output_config) + stopReason for the anthropic-api adapter, plus
// dispatch-level propagation and policy values. Runs against built dist/.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Module = require("node:module");

const ROOT = path.join(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const ADAPTER_PATH = path.join(DIST, "adapters", "api-key", "anthropic-api.js");

function _clearDist() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(DIST)) delete require.cache[key];
  }
}

// Installs a fake SDK; returns { bodies, restore }.
function _mockSdk(response) {
  const originalRequire = Module.prototype.require;
  const bodies = [];
  class MockAnthropic {
    constructor() {
      this.messages = {
        create: async (body) => {
          bodies.push(body);
          return typeof response === "function" ? response(body) : response;
        },
      };
    }
  }
  Module.prototype.require = function _require(id) {
    if (id === "@anthropic-ai/sdk") return { default: MockAnthropic };
    return originalRequire.apply(this, arguments);
  };
  return {
    bodies,
    restore() {
      Module.prototype.require = originalRequire;
      _clearDist();
    },
  };
}

const OK = {
  stop_reason: "end_turn",
  content: [{ type: "text", text: "hello" }],
  usage: { input_tokens: 1, output_tokens: 2 },
};

async function _run(response, extra) {
  const sdk = _mockSdk(response);
  process.env.TEST_ANTHROPIC_KEY = "k";
  try {
    _clearDist();
    const { AnthropicAPIAdapter } = require(ADAPTER_PATH);
    const r = await new AnthropicAPIAdapter().complete({
      prompt: "hi",
      model: "claude-sonnet-5-5",
      maxOutputTokens: 100,
      apiKeyEnv: "TEST_ANTHROPIC_KEY",
      ...extra,
    });
    return { r, body: sdk.bodies[0] };
  } finally {
    sdk.restore();
    delete process.env.TEST_ANTHROPIC_KEY;
  }
}

test("effort low → output_config { effort: 'low' }, no forbidden params", async () => {
  const { body } = await _run(OK, { effort: "low" });
  assert.deepEqual(body.output_config, { effort: "low" });
  for (const k of ["thinking", "temperature", "top_p", "top_k", "tool_choice"]) {
    assert.equal(k in body, false);
  }
});

test("no effort → no output_config key", async () => {
  const { body } = await _run(OK, {});
  assert.equal("output_config" in body, false);
});

test("invalid effort → no output_config key", async () => {
  const { body } = await _run(OK, { effort: "turbo" });
  assert.equal("output_config" in body, false);
});

test("streaming path also carries output_config", async () => {
  async function* events() {
    yield { type: "message_start", message: { usage: { input_tokens: 3 } } };
    yield { type: "content_block_start", content_block: { type: "text" } };
    yield { type: "content_block_delta", delta: { type: "text_delta", text: "abc" } };
    yield { type: "content_block_stop" };
    yield { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 4 } };
  }
  const { r, body } = await _run(() => events(), { effort: "high", onDelta: () => {} });
  assert.deepEqual(body.output_config, { effort: "high" });
  assert.equal(body.stream, true);
  assert.equal(r.text, "abc");
  assert.equal(r.stopReason, "max_tokens");
});

test("stopReason end_turn on normal response", async () => {
  const { r } = await _run(OK, {});
  assert.equal(r.text, "hello");
  assert.equal(r.stopReason, "end_turn");
});

test("stopReason max_tokens keeps truncated text", async () => {
  const { r } = await _run({
    stop_reason: "max_tokens",
    content: [{ type: "text", text: '{"a": 1, "b' }],
    usage: { input_tokens: 1, output_tokens: 100 },
  }, {});
  assert.equal(r.text, '{"a": 1, "b');
  assert.equal(r.stopReason, "max_tokens");
});

test("stopReason refusal with empty content → text null", async () => {
  const { r } = await _run({
    stop_reason: "refusal",
    content: [],
    usage: { input_tokens: 1, output_tokens: 0 },
  }, {});
  assert.equal(r.text, null);
  assert.equal(r.stopReason, "refusal");
});

test("stopReason tool_use branch", async () => {
  const { r } = await _run({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "t", name: "n", input: {} }],
    usage: { input_tokens: 1, output_tokens: 1 },
  }, {});
  assert.equal(r.needsToolExecution, true);
  assert.equal(r.stopReason, "tool_use");
});

// ---- dispatch level (real adapter, fake SDK) ----

async function _dispatch(req) {
  const sdk = _mockSdk(OK);
  const snap = {};
  for (const k of ["ANTHROPIC_BASE_URL", "ANTHROPIC_BASE_URL_NEXUS", "LOCAL_SERVICE_MODE", "ANTHROPIC_API_KEY", "AI_GATEWAY_AUDIT_LOG_PATH"]) {
    snap[k] = process.env[k];
  }
  delete process.env.ANTHROPIC_BASE_URL;
  delete process.env.ANTHROPIC_BASE_URL_NEXUS;
  delete process.env.LOCAL_SERVICE_MODE;
  process.env.ANTHROPIC_API_KEY = "test-key";
  process.env.AI_GATEWAY_AUDIT_LOG_PATH = path.join(ROOT, "test", ".tmp-audit-effort.log");
  try {
    _clearDist();
    const gw = require(path.join(DIST, "index.js"));
    const r = await gw.dispatchCall(req);
    return { r, body: sdk.bodies[0] };
  } finally {
    sdk.restore();
    for (const k of Object.keys(snap)) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
    try { fs.unlinkSync(process.env.AI_GATEWAY_AUDIT_LOG_PATH || ""); } catch (_e) { /* ignore */ }
  }
}

const SKILL = "invoice-enrich.extract-parties";

test("dispatch: binding effort reaches adapter; stopReason on result", async () => {
  const { r, body } = await _dispatch({ skill: SKILL, tier: "deep", prompt: "x" });
  assert.equal(r.outcome, "allow");
  assert.deepEqual(body.output_config, { effort: "low" });
  assert.equal(r.stopReason, "end_turn");
});

test("dispatch: modelOverride.effort reaches adapter", async () => {
  const { r, body } = await _dispatch({
    skill: SKILL, tier: "deep", prompt: "x",
    modelOverride: { provider: "anthropic-api", model: "claude-haiku-5-5", effort: "max" },
  });
  assert.equal(r.outcome, "allow");
  assert.deepEqual(body.output_config, { effort: "max" });
});

test("dispatch: modelOverride without effort drops the binding's effort", async () => {
  const { r, body } = await _dispatch({
    skill: SKILL, tier: "deep", prompt: "x",
    modelOverride: { provider: "anthropic-api", model: "claude-haiku-5-5" },
  });
  assert.equal(r.outcome, "allow");
  assert.equal("output_config" in body, false);
});

// ---- policies ----

test("policies: invoice-enrich maxOutputTokens 4096; extract-parties deep effort low", () => {
  const policies = JSON.parse(fs.readFileSync(path.join(ROOT, "authz", "policies.json"), "utf8"));
  for (const k of ["summarize", "extract-parties", "classify", "scan"]) {
    assert.equal(policies.skills[`invoice-enrich.${k}`].maxOutputTokens, 4096, k);
  }
  assert.equal(policies.skills[SKILL].tiers.deep.effort, "low");
  const built = JSON.parse(fs.readFileSync(path.join(DIST, "authz", "policies.json"), "utf8"));
  assert.equal(built.skills[SKILL].tiers.deep.effort, "low");
});
