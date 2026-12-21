import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  ModelCallBudgetError,
  ModelConfigError,
  ModelOutputError,
  ModelTimeoutError,
  extractModelConfig,
  hasLiveModelEnv,
  redactModelError,
  resolveModelProvider,
  wrapProviderWithGuards,
} from "../src/model-provider.mjs";

test("hasLiveModelEnv detects configured gateway and ollama providers without leaking secrets", () => {
  assert.equal(hasLiveModelEnv({}), false);
  assert.equal(hasLiveModelEnv({ OMEGA_MODEL: "gpt-4o-mini" }), false);
  assert.equal(hasLiveModelEnv({ OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "sk-test" }), true);
  assert.equal(hasLiveModelEnv({ OMEGA_MODEL_TYPE: "ollama", OMEGA_MODEL: "qwen3:8b" }), true);
});

test("extractModelConfig validates missing fields, bad URLs, bad types, and bounds", () => {
  assert.throws(() => extractModelConfig({}), (e) => e instanceof ModelConfigError && e.missing.includes("OMEGA_MODEL"));
  assert.throws(
    () => extractModelConfig({ OMEGA_MODEL_TYPE: "unknown", OMEGA_MODEL: "m", OMEGA_MODEL_API_KEY: "k" }),
    ModelConfigError
  );
  assert.throws(
    () => extractModelConfig({ OMEGA_MODEL: "m", OMEGA_MODEL_BASE_URL: "ftp://bad.host", OMEGA_MODEL_API_KEY: "k" }),
    ModelConfigError
  );
  assert.throws(
    () => extractModelConfig({ OMEGA_MODEL: "m", OMEGA_MODEL_BASE_URL: "https://api.example.com/v1", OMEGA_MODEL_API_KEY: "bad key" }),
    ModelConfigError
  );
  assert.throws(
    () => extractModelConfig({ OMEGA_MODEL: "m", OMEGA_MODEL_BASE_URL: "https://api.example.com/v1", OMEGA_MODEL_API_KEY: "k", PROMISEWATCH_MODEL_TIMEOUT_MS: "5" }),
    ModelConfigError
  );
  const cfg = extractModelConfig({
    OMEGA_MODEL_TYPE: "gateway",
    OMEGA_MODEL: "test-model",
    OMEGA_MODEL_BASE_URL: "https://api.example.com/v1/",
    OMEGA_MODEL_API_KEY: "secret_key_value",
  });
  assert.equal(cfg.baseUrl, "https://api.example.com/v1");
  assert.equal(cfg.model, "test-model");
  assert.equal(cfg.type, "gateway");
});

test("resolveModelProvider refuses silent fallback to echo in live or unconfigured auto mode", () => {
  assert.throws(() => resolveModelProvider({ mode: "live", env: {} }), ModelConfigError);
  assert.throws(() => resolveModelProvider({ mode: "auto", env: {} }), ModelConfigError);

  const echo = resolveModelProvider({ mode: "echo", env: {} });
  assert.equal(echo.mode, "echo");
  assert.equal(echo.isLive, false);
  assert.ok(echo.warnings[0].includes("offline echo"));
});

test("wrapProviderWithGuards enforces call budget, timeout, usage tracking, and secret redaction", async () => {
  const secret = "sk-super-secret-value-12345";
  const events = [];
  const mock = {
    id: "mock-llm",
    async generate() {
      return { content: "ok", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
    },
  };
  const guarded = wrapProviderWithGuards(mock, {
    timeoutMs: 200,
    maxCalls: 2,
    env: { OMEGA_MODEL_API_KEY: secret },
    onCall: (e) => events.push(e),
  });
  await guarded.generate({ messages: [{ role: "user", content: "hi" }] });
  await guarded.generate({ messages: [{ role: "user", content: "hi2" }] });
  assert.deepEqual(guarded.getStats().usage, { inputTokens: 20, outputTokens: 10, totalTokens: 30, reasoningTokens: 0 });
  assert.equal(events.length, 2);

  await assert.rejects(() => guarded.generate({}), ModelCallBudgetError);
  guarded.resetCycleStats();
  assert.equal(guarded.getStats().calls, 0);

  // Default maxOutputTokens (1024) is applied when request omits it.
  let seenMaxTokens = null;
  const budgetCheck = wrapProviderWithGuards(
    {
      id: "budget",
      generate: async (req) => {
        seenMaxTokens = req.maxOutputTokens;
        return { content: '{"ok":true}', usage: { inputTokens: 10, outputTokens: 4, totalTokens: 14 } };
      },
    },
    { maxCalls: 2 }
  );
  await budgetCheck.generate({ messages: [{ role: "user", content: "hi" }] });
  assert.equal(seenMaxTokens, DEFAULT_MAX_OUTPUT_TOKENS);

  // finish_reason === "length" (e.g., Groq reasoning tokens exhausting cap) throws MODEL_TRUNCATED.
  const truncated = wrapProviderWithGuards(
    {
      id: "groq-reasoning",
      generate: async () => ({
        content: "",
        raw: { choices: [{ finish_reason: "length" }] },
        usage: { inputTokens: 90, outputTokens: 2, totalTokens: 154, reasoningTokens: 62 },
      }),
    },
    { maxCalls: 2, maxOutputTokens: 64 }
  );
  await assert.rejects(
    () => truncated.generate({ messages: [{ role: "user", content: "hi" }] }),
    (e) => e instanceof ModelOutputError && e.code === "MODEL_TRUNCATED" && e.finishReason === "length"
  );
  assert.equal(truncated.getStats().usage.reasoningTokens, 62);

  // Empty response with no tool calls throws MODEL_EMPTY_RESPONSE.
  const empty = wrapProviderWithGuards(
    { id: "empty", generate: async () => ({ content: "   ", toolCalls: [] }) },
    { maxCalls: 2 }
  );
  await assert.rejects(
    () => empty.generate({ messages: [{ role: "user", content: "hi" }] }),
    (e) => e instanceof ModelOutputError && e.code === "MODEL_EMPTY_RESPONSE"
  );

  // Timeout enforcement.
  const slow = wrapProviderWithGuards(
    { id: "slow", generate: () => new Promise((r) => setTimeout(() => r({ content: "late" }), 500)) },
    { timeoutMs: 30, maxCalls: 2 }
  );
  await assert.rejects(() => slow.generate({}), ModelTimeoutError);

  // Secret redaction on thrown errors.
  const failing = wrapProviderWithGuards(
    { id: "fail", generate: async () => { throw new Error(`Auth failed for ${secret}`); } },
    { env: { OMEGA_MODEL_API_KEY: secret } }
  );
  await assert.rejects(
    () => failing.generate({}),
    (e) => !e.message.includes(secret) && e.message.includes("[REDACTED]")
  );
  assert.equal(redactModelError(new Error(`leak ${secret}`), { OMEGA_MODEL_API_KEY: secret }), "leak [REDACTED]");
});

test("resolveModelProvider constructs real Omega providers for gateway, anthropic, openai-responses, and ollama", () => {
  const gw = resolveModelProvider({
    mode: "live",
    env: { OMEGA_MODEL_TYPE: "gateway", OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_BASE_URL: "https://example.invalid/v1", OMEGA_MODEL_API_KEY: "test_key_1234" },
  });
  assert.equal(gw.isLive, true);
  assert.equal(gw.providerType, "gateway");

  const anth = resolveModelProvider({
    mode: "live",
    env: { OMEGA_MODEL_TYPE: "anthropic", OMEGA_MODEL: "claude-sonnet-4-6", OMEGA_MODEL_API_KEY: "test_key_1234" },
  });
  assert.equal(anth.providerType, "anthropic");

  const oai = resolveModelProvider({
    mode: "live",
    env: { OMEGA_MODEL_TYPE: "openai-responses", OMEGA_MODEL: "gpt-4o-mini", OMEGA_MODEL_API_KEY: "test_key_1234" },
  });
  assert.equal(oai.providerType, "openai-responses");

  const ol = resolveModelProvider({
    mode: "live",
    env: { OMEGA_MODEL_TYPE: "ollama", OMEGA_MODEL: "qwen3:8b" },
  });
  assert.equal(ol.providerType, "ollama");
});

test("extractModelConfig strips trailing slashes linearly on normal and adversarial URLs", () => {
  const baseEnv = { OMEGA_MODEL_TYPE: "gateway", OMEGA_MODEL: "test-model", OMEGA_MODEL_API_KEY: "test_key_1234" };

  assert.equal(
    extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: "https://api.example.com/v1" }).baseUrl,
    "https://api.example.com/v1"
  );
  assert.equal(
    extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: "https://api.example.com/v1///" }).baseUrl,
    "https://api.example.com/v1"
  );
  assert.equal(
    extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: "https://api.example.com" }).baseUrl,
    "https://api.example.com"
  );

  // Adversarial URL with 50k repeated slashes ending in non-slash (would backtrack quadratically with /\/+$/).
  const advNonTrailing = `https://api.example.com/${"/".repeat(50_000)}end`;
  assert.equal(
    extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: advNonTrailing }).baseUrl,
    advNonTrailing
  );

  // Adversarial URL with 50k trailing slashes.
  const advTrailing = `https://api.example.com/v1${"/".repeat(50_000)}`;
  assert.equal(
    extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: advTrailing }).baseUrl,
    "https://api.example.com/v1"
  );

  // Empty / malformed URLs stay rejected.
  assert.throws(() => extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: "" }), ModelConfigError);
  assert.throws(() => extractModelConfig({ ...baseEnv, OMEGA_MODEL_BASE_URL: "not-a-url" }), ModelConfigError);
});
