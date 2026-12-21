// Model provider factory for PromiseWatch's Omega agents.
//
// Supports real Omega ModelProvider implementations (gateway/OpenAI-compatible,
// Anthropic Messages, OpenAI Responses, and Ollama) with explicit timeouts,
// bounded retries, and per-cycle call caps.
//
// Honesty guarantee: live mode never silently falls back to echoModel().
// Echo mode is used ONLY when explicitly requested ("echo") for offline/demo
// runs or deterministic tests, and is always labeled non-autonomous.
import {
  AnthropicMessagesProvider,
  OllamaChatProvider,
  OpenAIResponsesAdaptiveProvider,
  createRetryingModelProvider,
  echoModel,
  gatewayModel,
} from "@future-agi/omega-core";
import { redactSensitiveContent } from "./fixer.mjs";

export const MODEL_TYPES = Object.freeze(["gateway", "anthropic", "openai-responses", "ollama"]);
export const DEFAULT_MODEL_TIMEOUT_MS = 30_000;
export const DEFAULT_MODEL_MAX_RETRIES = 2;
export const DEFAULT_MAX_MODEL_CALLS_PER_CYCLE = 12;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1_024;

const WHITESPACE_OR_CTRL_RE = /[\s\x00-\x1f\x7f]/;

export class ModelConfigError extends Error {
  constructor(message, { code = "INVALID_CONFIG", missing = [] } = {}) {
    super(message);
    this.name = "ModelConfigError";
    this.code = code;
    this.missing = missing;
  }
}

export class ModelCallBudgetError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelCallBudgetError";
    this.code = "MODEL_BUDGET_EXCEEDED";
  }
}

export class ModelTimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "ModelTimeoutError";
    this.code = "MODEL_TIMEOUT";
  }
}

export class ModelOutputError extends Error {
  constructor(message, { code = "MODEL_EMPTY_RESPONSE", finishReason = null, usage = null } = {}) {
    super(message);
    this.name = "ModelOutputError";
    this.code = code;
    this.finishReason = finishReason;
    this.usage = usage;
  }
}

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

function validateUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new ModelConfigError(`Invalid ${label}: expected an http:// or https:// URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new ModelConfigError(`Invalid ${label}: only http:// and https:// URLs are allowed.`);
  }
  return stripTrailingSlashes(parsed.toString());
}

function parseIntInRange(raw, fallback, min, max, label) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const num = Number(raw);
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new ModelConfigError(`Invalid ${label} "${raw}": expected integer in [${min}, ${max}].`);
  }
  return num;
}

export function hasLiveModelEnv(env = process.env) {
  const type = String(env?.OMEGA_MODEL_TYPE ?? "gateway").trim().toLowerCase();
  const hasModel = Boolean(String(env?.OMEGA_MODEL ?? "").trim());
  if (type === "ollama") return hasModel;
  return hasModel && Boolean(String(env?.OMEGA_MODEL_API_KEY ?? "").trim());
}

export function extractModelConfig(env = process.env, overrides = {}) {
  const type = String(overrides.modelType ?? env?.OMEGA_MODEL_TYPE ?? "gateway").trim().toLowerCase();
  if (!MODEL_TYPES.includes(type)) {
    throw new ModelConfigError(
      `Invalid OMEGA_MODEL_TYPE "${type}". Expected one of: ${MODEL_TYPES.join(", ")}.`
    );
  }

  const providerId = String(overrides.providerId ?? env?.OMEGA_MODEL_PROVIDER_ID ?? type).trim() || type;
  const model = String(overrides.model ?? env?.OMEGA_MODEL ?? "").trim();
  const rawBaseUrl = String(overrides.baseUrl ?? env?.OMEGA_MODEL_BASE_URL ?? "").trim();
  const apiKey = String(env?.OMEGA_MODEL_API_KEY ?? "").trim();
  const contextWindow = parseIntInRange(
    overrides.contextWindow ?? env?.OMEGA_MODEL_CONTEXT_WINDOW,
    undefined,
    512,
    2_000_000,
    "OMEGA_MODEL_CONTEXT_WINDOW"
  );
  const timeoutMs = parseIntInRange(
    overrides.timeoutMs ?? env?.PROMISEWATCH_MODEL_TIMEOUT_MS,
    DEFAULT_MODEL_TIMEOUT_MS,
    1_000,
    180_000,
    "PROMISEWATCH_MODEL_TIMEOUT_MS"
  );
  const maxRetries = parseIntInRange(
    overrides.maxRetries ?? env?.PROMISEWATCH_MODEL_MAX_RETRIES,
    DEFAULT_MODEL_MAX_RETRIES,
    0,
    5,
    "PROMISEWATCH_MODEL_MAX_RETRIES"
  );
  const maxCallsPerCycle = parseIntInRange(
    overrides.maxCallsPerCycle ?? env?.PROMISEWATCH_MAX_MODEL_CALLS_PER_CYCLE,
    DEFAULT_MAX_MODEL_CALLS_PER_CYCLE,
    1,
    100,
    "PROMISEWATCH_MAX_MODEL_CALLS_PER_CYCLE"
  );
  const maxOutputTokens = parseIntInRange(
    overrides.maxOutputTokens ?? env?.PROMISEWATCH_MODEL_MAX_OUTPUT_TOKENS,
    DEFAULT_MAX_OUTPUT_TOKENS,
    64,
    16_384,
    "PROMISEWATCH_MODEL_MAX_OUTPUT_TOKENS"
  );

  const missing = [];
  if (!model) missing.push("OMEGA_MODEL");
  if (type === "gateway" && !rawBaseUrl) missing.push("OMEGA_MODEL_BASE_URL");
  if (type !== "ollama" && !apiKey) missing.push("OMEGA_MODEL_API_KEY");
  if (missing.length > 0) {
    throw new ModelConfigError(
      `Missing required model configuration for live agent mode (${type}): ${missing.join(", ")}. ` +
      `Set them in your environment (or pass --model-mode echo for explicit offline/test mode).`,
      { missing }
    );
  }

  if (apiKey && WHITESPACE_OR_CTRL_RE.test(apiKey)) {
    throw new ModelConfigError("Invalid OMEGA_MODEL_API_KEY: contains whitespace or control characters.");
  }

  const defaultBaseUrls = {
    anthropic: "https://api.anthropic.com",
    "openai-responses": "https://api.openai.com/v1",
    ollama: "http://localhost:11434",
  };
  const baseUrl = rawBaseUrl
    ? validateUrl(rawBaseUrl, "OMEGA_MODEL_BASE_URL")
    : defaultBaseUrls[type];

  return {
    type,
    providerId,
    model,
    baseUrl,
    apiKey: apiKey || undefined,
    contextWindow,
    timeoutMs,
    maxRetries,
    maxCallsPerCycle,
    maxOutputTokens,
  };
}

function buildUnderlyingProvider(cfg) {
  if (cfg.type === "anthropic") {
    return new AnthropicMessagesProvider({
      id: cfg.providerId,
      model: cfg.model,
      apiKey: cfg.apiKey,
      baseUrl: cfg.baseUrl,
      timeoutMs: cfg.timeoutMs,
    });
  }
  if (cfg.type === "openai-responses") {
    return new OpenAIResponsesAdaptiveProvider({
      id: cfg.providerId,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
    });
  }
  if (cfg.type === "ollama") {
    return new OllamaChatProvider({
      id: cfg.providerId,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      apiKey: cfg.apiKey,
      timeoutMs: cfg.timeoutMs,
    });
  }
  return gatewayModel({
    id: cfg.providerId,
    model: cfg.model,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey,
    timeoutMs: cfg.timeoutMs,
    retry: false, // wrapped explicitly below so retry policy is uniform
  });
}

function accumulateUsage(totals, usage) {
  if (!usage || typeof usage !== "object") return;
  const input = Number(usage.inputTokens ?? usage.promptTokens ?? 0);
  const output = Number(usage.outputTokens ?? usage.completionTokens ?? 0);
  const total = Number(usage.totalTokens ?? input + output);
  const reasoning = Number(usage.reasoningTokens ?? 0);
  if (Number.isFinite(input) && input > 0) totals.inputTokens += input;
  if (Number.isFinite(output) && output > 0) totals.outputTokens += output;
  if (Number.isFinite(total) && total > 0) totals.totalTokens += total;
  if (Number.isFinite(reasoning) && reasoning > 0) totals.reasoningTokens += reasoning;
}

function getFinishReason(response) {
  return (
    response?.finishReason ??
    response?.raw?.choices?.[0]?.finish_reason ??
    response?.raw?.stop_reason ??
    null
  );
}

export function redactModelError(err, env = process.env) {
  const raw = err?.message ?? String(err ?? "model error");
  let safe = redactSensitiveContent(raw, env);
  const key = env?.OMEGA_MODEL_API_KEY;
  if (typeof key === "string" && key.length >= 4) {
    safe = safe.split(key).join("[REDACTED]").split(encodeURIComponent(key)).join("[REDACTED]");
  }
  return safe;
}

export function wrapProviderWithGuards(provider, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS;
  const maxCalls = options.maxCalls ?? DEFAULT_MAX_MODEL_CALLS_PER_CYCLE;
  const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const env = options.env ?? process.env;
  const onCall = typeof options.onCall === "function" ? options.onCall : null;

  let calls = 0;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0 };

  const guarded = {
    id: provider.id,
    supports: provider.supports ?? ["text"],
    billingSource: provider.billingSource ?? "caller",
    billing: provider.billing ?? "paid",
    honorsMaxOutputTokens: provider.honorsMaxOutputTokens ?? false,
    ...(provider.hardBudget ? { hardBudget: provider.hardBudget } : {}),
    async generate(request) {
      if (calls >= maxCalls) {
        throw new ModelCallBudgetError(
          `Per-cycle model call limit (${maxCalls}) exceeded for provider "${provider.id}".`
        );
      }
      calls += 1;
      const startedAt = Date.now();
      let timer = null;
      const controller = new AbortController();
      const timeoutPromise = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new ModelTimeoutError(`Model call timed out after ${timeoutMs}ms (${provider.id}).`));
        }, timeoutMs);
      });

      const mergedRequest = request && typeof request === "object"
        ? {
            ...request,
            maxOutputTokens: request.maxOutputTokens ?? maxOutputTokens,
            signal: request.signal ?? controller.signal,
          }
        : request;

      try {
        const response = await Promise.race([
          Promise.resolve().then(() => provider.generate(mergedRequest)),
          timeoutPromise,
        ]);
        accumulateUsage(usage, response?.usage);
        const finishReason = getFinishReason(response);
        const contentText = typeof response?.content === "string" ? response.content.trim() : "";
        const hasToolCalls = Array.isArray(response?.toolCalls) && response.toolCalls.length > 0;

        if (finishReason === "length") {
          throw new ModelOutputError(
            `Model "${provider.id}" truncated response (finish_reason=length, maxOutputTokens=${mergedRequest?.maxOutputTokens ?? maxOutputTokens}).`,
            { code: "MODEL_TRUNCATED", finishReason, usage: response?.usage ?? null }
          );
        }
        if (!contentText && !hasToolCalls) {
          throw new ModelOutputError(
            `Model "${provider.id}" returned an empty response.`,
            { code: "MODEL_EMPTY_RESPONSE", finishReason, usage: response?.usage ?? null }
          );
        }

        if (onCall) {
          onCall({
            providerId: provider.id,
            callNumber: calls,
            durationMs: Date.now() - startedAt,
            ok: true,
            usage: response?.usage ?? null,
          });
        }
        return response;
      } catch (err) {
        const safeMsg = redactModelError(err, env);
        if (onCall) {
          onCall({
            providerId: provider.id,
            callNumber: calls,
            durationMs: Date.now() - startedAt,
            ok: false,
            error: safeMsg,
          });
        }
        if (
          err instanceof ModelTimeoutError ||
          err instanceof ModelCallBudgetError ||
          err instanceof ModelOutputError
        ) {
          throw err;
        }
        const wrapped = new Error(`Model provider "${provider.id}" failed: ${safeMsg}`);
        wrapped.code = err?.code ?? (err?.status === 429 ? "RATE_LIMITED" : "MODEL_ERROR");
        wrapped.status = err?.status ?? null;
        throw wrapped;
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    getStats() {
      return { calls, maxCalls, maxOutputTokens, usage: { ...usage } };
    },
    resetCycleStats() {
      calls = 0;
      usage.inputTokens = 0;
      usage.outputTokens = 0;
      usage.totalTokens = 0;
      usage.reasoningTokens = 0;
    },
  };

  return guarded;
}

export function resolveModelProvider(options = {}) {
  const env = options.env ?? process.env;
  const requestedMode = String(options.mode ?? "auto").trim().toLowerCase();

  // Injected custom provider (used by unit/integration tests with mocked responses).
  if (options.customProvider) {
    const maxOutputTokens = options.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const guarded = wrapProviderWithGuards(options.customProvider, {
      timeoutMs: options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS,
      maxCalls: options.maxCallsPerCycle ?? DEFAULT_MAX_MODEL_CALLS_PER_CYCLE,
      maxOutputTokens,
      env,
      onCall: options.onCall,
    });
    return {
      provider: guarded,
      mode: "live",
      isLive: true,
      providerId: guarded.id,
      modelName: options.modelName ?? guarded.id,
      maxCallsPerCycle: options.maxCallsPerCycle ?? DEFAULT_MAX_MODEL_CALLS_PER_CYCLE,
      maxOutputTokens,
      timeoutMs: options.timeoutMs ?? DEFAULT_MODEL_TIMEOUT_MS,
      warnings: [],
    };
  }

  if (requestedMode === "echo") {
    const provider = echoModel("echo");
    return {
      provider,
      mode: "echo",
      isLive: false,
      providerId: "echo",
      modelName: "echo",
      maxCallsPerCycle: 0,
      maxOutputTokens: 0,
      timeoutMs: 0,
      warnings: ["Running in explicit offline echo mode (no LLM reasoning)."],
    };
  }

  if (requestedMode === "auto" && !hasLiveModelEnv(env)) {
    throw new ModelConfigError(
      "Live model mode requires OMEGA_MODEL, OMEGA_MODEL_BASE_URL (for gateway), and OMEGA_MODEL_API_KEY " +
      "(except ollama). Configure them in your environment, or pass --model-mode echo for explicit offline/test mode.",
      { missing: ["OMEGA_MODEL", "OMEGA_MODEL_API_KEY"] }
    );
  }

  const cfg = extractModelConfig(env, options);
  const rawProvider = buildUnderlyingProvider(cfg);
  const retriedProvider = cfg.maxRetries > 0
    ? createRetryingModelProvider(rawProvider, {
        maxRetries: cfg.maxRetries,
        baseDelayMs: options.baseDelayMs ?? 500,
        maxDelayMs: options.maxDelayMs ?? 8_000,
      })
    : rawProvider;

  const guarded = wrapProviderWithGuards(retriedProvider, {
    timeoutMs: cfg.timeoutMs,
    maxCalls: cfg.maxCallsPerCycle,
    maxOutputTokens: cfg.maxOutputTokens,
    env,
    onCall: options.onCall,
  });

  return {
    provider: guarded,
    mode: "live",
    isLive: true,
    providerId: cfg.providerId,
    modelName: cfg.model,
    providerType: cfg.type,
    maxCallsPerCycle: cfg.maxCallsPerCycle,
    maxOutputTokens: cfg.maxOutputTokens,
    timeoutMs: cfg.timeoutMs,
    maxRetries: cfg.maxRetries,
    warnings: [],
  };
}
