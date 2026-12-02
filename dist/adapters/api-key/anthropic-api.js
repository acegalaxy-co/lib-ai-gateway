"use strict";
// ai-gateway/adapters/anthropic-api.ts
// Anthropic Messages API via @anthropic-ai/sdk.
//
// Phase 4: supports both prompt-mode (single prompt → text) and chat-mode
// (messages + system + tools + optional streaming). Chat-mode mirrors
// src/app/llm/client.ts:chatAnthropic shape verbatim — that's the legacy
// callsite this adapter replaces.
const { IAIAdapter } = require("../adapter-interface");
const REQUEST_TIMEOUT_MS = 60_000;
const _EFFORT_VALUES = ["low", "medium", "high", "xhigh", "max"];
const _clients = new Map();
function _getClient(apiKeyEnv, baseUrl) {
    const keyPart = typeof apiKeyEnv === "string" && apiKeyEnv.trim() ? apiKeyEnv.trim() : "__default__";
    // Cache key includes baseUrl (2026-07-10) — a client cached under a bare
    // apiKeyEnv key must not be reused once the vendor endpoint override
    // changes, or calls would silently keep hitting a stale endpoint.
    const cacheKey = `${keyPart}|${baseUrl || ""}`;
    const cached = _clients.get(cacheKey);
    if (cached)
        return cached;
    let apiKey;
    if (keyPart !== "__default__") {
        apiKey = process.env[keyPart];
        if (!apiKey) {
            throw new Error(`Anthropic API key not set. Expected environment variable: ${keyPart}`);
        }
    }
    else {
        apiKey = process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY_NEXUS;
        if (!apiKey) {
            throw new Error("Anthropic API key not set. Expected environment variable: ANTHROPIC_API_KEY or ANTHROPIC_API_KEY_NEXUS");
        }
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const Anthropic = require("@anthropic-ai/sdk");
    const opts = { apiKey };
    if (baseUrl)
        opts.baseURL = baseUrl;
    const client = new Anthropic.default(opts);
    _clients.set(cacheKey, client);
    return client;
}
class AnthropicAPIAdapter extends IAIAdapter {
    get provider() {
        return "anthropic-api";
    }
    async complete(req) {
        const client = _getClient(req.apiKeyEnv, req.baseUrl);
        const isChatMode = Array.isArray(req.messages);
        // Build messages: prompt-mode wraps single prompt; chat-mode passes through.
        const messages = isChatMode
            ? req.messages
            : [{ role: "user", content: String(req.prompt || "") }];
        const baseBody = {
            model: req.model,
            max_tokens: req.maxOutputTokens,
            messages,
        };
        if (req.systemPrompt) {
            if (req.systemPromptCacheable) {
                baseBody.system = [{
                        type: 'text',
                        text: req.systemPrompt,
                        cache_control: { type: 'ephemeral' },
                    }];
            }
            else {
                baseBody.system = req.systemPrompt;
            }
        }
        if (req.tools && req.tools.length > 0)
            baseBody.tools = req.tools;
        if (typeof req.effort === "string" && _EFFORT_VALUES.includes(req.effort)) {
            baseBody.output_config = { effort: req.effort };
        }
        // Non-streaming path (both prompt-mode and chat-mode without onDelta).
        if (!req.onDelta) {
            const resp = await client.messages.create(baseBody, {
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            return _shapeNonStreaming(resp, req);
        }
        // Streaming path (chat-mode only).
        const stream = await client.messages.create({ ...baseBody, stream: true }, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        const content = [];
        let current = null;
        const usage = { input_tokens: 0, output_tokens: 0 };
        let stopReason = null;
        for await (const event of stream) {
            if (event.type === "message_start") {
                usage.input_tokens = event.message?.usage?.input_tokens || 0;
            }
            else if (event.type === "content_block_start") {
                const blk = { ...event.content_block };
                if (blk.type === "text")
                    blk.text = "";
                else if (blk.type === "tool_use")
                    blk.input = "";
                current = blk;
            }
            else if (event.type === "content_block_delta") {
                if (event.delta.type === "text_delta" && current?.type === "text") {
                    current.text += event.delta.text;
                    try {
                        req.onDelta(event.delta.text);
                    }
                    catch (_e) { /* swallow */ }
                }
                else if (event.delta.type === "input_json_delta" && current?.type === "tool_use") {
                    current.input += event.delta.partial_json || "";
                }
            }
            else if (event.type === "content_block_stop") {
                if (current?.type === "tool_use") {
                    try {
                        current.input = JSON.parse(current.input || "{}");
                    }
                    catch (_e) {
                        current.input = {};
                    }
                }
                if (current)
                    content.push(current);
                current = null;
            }
            else if (event.type === "message_delta") {
                if (event.usage?.output_tokens != null)
                    usage.output_tokens = event.usage.output_tokens;
                if (event.delta?.stop_reason)
                    stopReason = event.delta.stop_reason;
            }
        }
        if (stopReason === "tool_use") {
            return {
                text: null,
                schemaJson: null,
                tokensIn: usage.input_tokens,
                tokensOut: usage.output_tokens,
                needsToolExecution: true,
                response: { content, stop_reason: "tool_use" },
                stopReason,
            };
        }
        const text = content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
        return {
            text,
            schemaJson: null,
            tokensIn: usage.input_tokens,
            tokensOut: usage.output_tokens,
            needsToolExecution: false,
            response: null,
            stopReason,
        };
    }
    estimateTokens(prompt) {
        return Math.ceil((prompt || "").length / 3);
    }
}
function _shapeNonStreaming(resp, req) {
    const usage = resp.usage || { input_tokens: 0, output_tokens: 0 };
    const tokensIn = usage.input_tokens || 0;
    const tokensOut = usage.output_tokens || 0;
    const cachedTokensIn = usage.cache_read_input_tokens || 0;
    const cacheCreationIn = usage.cache_creation_input_tokens || 0;
    // Tool-use stop: hand the whole turn back so caller (handler.ts) can execute tools.
    if (resp.stop_reason === "tool_use") {
        return {
            text: null,
            schemaJson: null,
            tokensIn,
            tokensOut,
            cachedTokensIn,
            cacheCreationIn,
            needsToolExecution: true,
            response: { content: resp.content, stop_reason: "tool_use" },
            stopReason: resp.stop_reason,
        };
    }
    let text = null;
    if (Array.isArray(resp.content)) {
        const textBlock = resp.content.find((b) => b && b.type === "text");
        text = textBlock ? textBlock.text : null;
    }
    let schemaJson = null;
    if (req.schema && text) {
        try {
            schemaJson = JSON.parse(text);
        }
        catch (_e) {
            schemaJson = null;
        }
    }
    return { text, schemaJson, tokensIn, tokensOut, cachedTokensIn, cacheCreationIn, needsToolExecution: false, response: null, stopReason: resp.stop_reason ?? null };
}
module.exports = { AnthropicAPIAdapter };
//# sourceMappingURL=anthropic-api.js.map