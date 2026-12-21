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
  echoModel,
  gatewayModel,
} from "@future-agi/omega-core";
import { redactSensitiveContent } from "./fixer.mjs";

export const MODEL_TYPES = Object.freeze(["gateway", "anthropic", "openai-responses", "ollama"]);
export const DEFAULT_MODEL_TIMEOUT_MS = 30_000;
export const DEFAULT_MODEL_MAX_RETRIES = 2;
export const DEFAULT_MAX_MODEL_CALLS_PER_CYCLE = 12;
export const DEFAULT_MAX_OUTPUT_TOKENS = 1_024;
export const DEFAULT_MODEL_MIN_REQUEST_INTERVAL_MS = 65_000;
const DEFAULT_RATE_LIMIT_BASE_DELAY_MS = 2_000;
const MAX_RATE_LIMIT_DELAY_MS = 120_000;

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
  const minRequestIntervalMs = parseIntInRange(
    overrides.minRequestIntervalMs ?? env?.PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS,
    DEFAULT_MODEL_MIN_REQUEST_INTERVAL_MS,
    0,
    600_000,
    "PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS"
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
    minRequestIntervalMs,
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

function getHeaderValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return null;
}

// Parses durations like "510ms", "22.5s", "1m5s", or plain numeric seconds.
export function parseDurationHeaderMs(raw) {
  if (raw === null || raw === undefined) return null;
  const text = String(raw).trim().toLowerCase();
  if (!text) return null;
  const plainNum = Number(text);
  if (Number.isFinite(plainNum) && plainNum >= 0) {
    return Math.round(plainNum * 1000);
  }
  let totalMs = 0;
  let matched = false;
  let i = 0;
  while (i < text.length) {
    let start = i;
    while (i < text.length && ((text[i] >= "0" && text[i] <= "9") || text[i] === ".")) i += 1;
    if (i === start) return null;
    const value = Number(text.slice(start, i));
    if (!Number.isFinite(value) || value < 0) return null;
    let unitStart = i;
    while (i < text.length && text[i] >= "a" && text[i] <= "z") i += 1;
    const unit = text.slice(unitStart, i);
    if (unit === "ms") totalMs += value;
    else if (unit === "s") totalMs += value * 1000;
    else if (unit === "m") totalMs += value * 60_000;
    else if (unit === "h") totalMs += value * 3_600_000;
    else return null;
    matched = true;
  }
  return matched ? Math.round(totalMs) : null;
}

export function parseRateLimitResetInfo(err, nowMs = Date.now()) {
  const headers = err?.headers ?? err?.response?.headers ?? null;
  const retryAfter = getHeaderValue(headers, "retry-after");
  if (retryAfter !== null) {
    const numMs = parseDurationHeaderMs(retryAfter);
    const delayMs = numMs !== null
      ? Math.min(Math.max(0, numMs), MAX_RATE_LIMIT_DELAY_MS)
      : (() => {
          const dt = Date.parse(String(retryAfter).trim());
          return Number.isFinite(dt) ? Math.min(Math.max(0, dt - nowMs), MAX_RATE_LIMIT_DELAY_MS) : null;
        })();
    if (delayMs !== null) {
      return { delayMs, resetAt: new Date(nowMs + delayMs).toISOString(), source: "retry-after" };
    }
  }

  for (const hName of ["x-ratelimit-reset-tokens", "x-ratelimit-reset-requests"]) {
    const raw = getHeaderValue(headers, hName);
    if (raw !== null) {
      const ms = parseDurationHeaderMs(raw);
      if (ms !== null) {
        const delayMs = Math.min(Math.max(0, ms), MAX_RATE_LIMIT_DELAY_MS);
        return { delayMs, resetAt: new Date(nowMs + delayMs).toISOString(), source: hName };
      }
    }
  }

  // Fallback: Groq error body hint such as "Please try again in 22.6875s." or "510ms."
  const msg = String(err?.message ?? "");
  const marker = "try again in ";
  const idx = msg.toLowerCase().indexOf(marker);
  if (idx !== -1) {
    const rest = msg.slice(idx + marker.length);
    let end = 0;
    while (end < rest.length && "0123456789.hms".includes(rest[end].toLowerCase())) end += 1;
    let token = rest.slice(0, end);
    while (token.endsWith(".")) token = token.slice(0, -1);
    const ms = parseDurationHeaderMs(token);
    if (ms !== null) {
      const delayMs = Math.min(Math.max(0, ms), MAX_RATE_LIMIT_DELAY_MS);
      return { delayMs, resetAt: new Date(nowMs + delayMs).toISOString(), source: "error-message" };
    }
  }
  return null;
}

function isRateLimitError(err) {
  return err?.status === 429 || err?.statusCode === 429 || err?.code === "RATE_LIMITED";
}

function isPermanentHttpError(err) {
  const status = err?.status ?? err?.statusCode ?? null;
  return status === 400 || status === 401 || status === 403 || status === 404 ||
    err?.code === "AUTH_FAILED" || err?.code === "PERMISSION_DENIED" || err?.code === "INVALID_CONFIG";
}

export function createRequestScheduler({
  minIntervalMs = DEFAULT_MODEL_MIN_REQUEST_INTERVAL_MS,
  initialLastRequestAtMs = null,
  nowFn = () => Date.now(),
  sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  isShuttingDown = () => false,
} = {}) {
  let lastRequestAtMs = Number.isFinite(initialLastRequestAtMs) ? initialLastRequestAtMs : null;
  let queue = Promise.resolve();

  function runScheduled(fn, { deadlineMs = Infinity, onWait = null } = {}) {
    const task = queue.then(async () => {
      if (isShuttingDown()) {
        const err = new Error("Model request cancelled due to shutdown.");
        err.code = "INTERRUPTED";
        throw err;
      }
      if (minIntervalMs > 0 && lastRequestAtMs !== null) {
        const elapsed = nowFn() - lastRequestAtMs;
        const needed = minIntervalMs - elapsed;
        if (needed > 0) {
          const remaining = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - nowFn()) : needed;
          const waitMs = Math.min(needed, remaining);
          if (onWait && waitMs > 0) {
            await onWait({ delayMs: waitMs, reason: "inter_agent_pacing" });
          }
          if (waitMs > 0) await sleepFn(waitMs);
          if (isShuttingDown()) {
            const err = new Error("Model request cancelled during pacing wait.");
            err.code = "INTERRUPTED";
            throw err;
          }
        }
      }
      lastRequestAtMs = nowFn();
      return fn();
    });
    // Ensure a failed call never stalls subsequent queued callers.
    queue = task.then(() => undefined, () => undefined);
    return task;
  }

  return {
    runScheduled,
    getLastRequestAtMs: () => lastRequestAtMs,
  };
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
  const maxRateLimitRetries = options.maxRateLimitRetries ?? DEFAULT_MODEL_MAX_RETRIES;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_RATE_LIMIT_BASE_DELAY_MS;
  const deadlineMs = options.deadlineMs ?? Infinity;
  const nowFn = options.nowFn ?? (() => Date.now());
  const sleepFn = options.sleepFn ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const isShuttingDown = options.isShuttingDown ?? (() => false);
  const env = options.env ?? process.env;
  const onCall = typeof options.onCall === "function" ? options.onCall : null;
  const onRateLimit = typeof options.onRateLimit === "function" ? options.onRateLimit : null;
  const scheduler = options.scheduler ?? createRequestScheduler({
    minIntervalMs: options.minRequestIntervalMs ?? 0,
    initialLastRequestAtMs: options.initialLastRequestAtMs ?? null,
    nowFn,
    sleepFn,
    isShuttingDown,
  });

  let calls = 0;
  let rateLimitWaits = 0;
  const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, reasoningTokens: 0 };

  async function invokeOnce(mergedRequest) {
    let timer = null;
    const controller = new AbortController();
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new ModelTimeoutError(`Model call timed out after ${timeoutMs}ms (${provider.id}).`));
      }, timeoutMs);
    });
    const req = mergedRequest && typeof mergedRequest === "object"
      ? { ...mergedRequest, signal: mergedRequest.signal ?? controller.signal }
      : mergedRequest;
    try {
      return await Promise.race([
        Promise.resolve().then(() => provider.generate(req)),
        timeoutPromise,
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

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
      const startedAt = nowFn();

      const mergedRequest = request && typeof request === "object"
        ? { ...request, maxOutputTokens: request.maxOutputTokens ?? maxOutputTokens }
        : request;

      try {
        const response = await scheduler.runScheduled(async () => {
          let lastErr;
          for (let attempt = 0; attempt <= maxRateLimitRetries; attempt += 1) {
            try {
              return await invokeOnce(mergedRequest);
            } catch (err) {
              lastErr = err;
              if (isPermanentHttpError(err) || err instanceof ModelTimeoutError || err instanceof ModelCallBudgetError || err instanceof ModelOutputError) {
                throw err;
              }
              if (!isRateLimitError(err) || attempt >= maxRateLimitRetries || isShuttingDown()) {
                throw err;
              }
              const parsedReset = parseRateLimitResetInfo(err, nowFn());
              const rawDelayMs = parsedReset
                ? parsedReset.delayMs
                : Math.min(baseRetryDelayMs * 2 ** attempt, MAX_RATE_LIMIT_DELAY_MS);
              const remainingMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - nowFn()) : rawDelayMs;
              if (Number.isFinite(deadlineMs) && parsedReset && Date.parse(parsedReset.resetAt) > deadlineMs) {
                err.rateLimit = parsedReset;
                throw err;
              }
              const waitMs = Math.min(rawDelayMs, remainingMs);
              rateLimitWaits += 1;
              if (onRateLimit) {
                await onRateLimit({
                  providerId: provider.id,
                  attempt: attempt + 1,
                  delayMs: waitMs,
                  resetAt: parsedReset?.resetAt ?? new Date(nowFn() + waitMs).toISOString(),
                  source: parsedReset?.source ?? "exponential_backoff",
                });
              }
              if (waitMs > 0) await sleepFn(waitMs);
            }
          }
          throw lastErr;
        }, { deadlineMs, onWait: onRateLimit ? (info) => onRateLimit({ providerId: provider.id, ...info }) : null });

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
            durationMs: nowFn() - startedAt,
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
            durationMs: nowFn() - startedAt,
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
        const rateLimit = err?.rateLimit ?? (isRateLimitError(err) ? parseRateLimitResetInfo(err, nowFn()) : null);
        wrapped.code = err?.code ?? (isRateLimitError(err) ? "RATE_LIMITED" : "MODEL_ERROR");
        wrapped.status = err?.status ?? err?.statusCode ?? null;
        if (rateLimit) wrapped.rateLimit = rateLimit;
        throw wrapped;
      }
    },
    getStats() {
      return {
        calls,
        maxCalls,
        maxOutputTokens,
        rateLimitWaits,
        lastRequestAtMs: scheduler.getLastRequestAtMs(),
        usage: { ...usage },
      };
    },
    resetCycleStats() {
      calls = 0;
      rateLimitWaits = 0;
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
      minRequestIntervalMs: options.minRequestIntervalMs ?? 0,
      initialLastRequestAtMs: options.initialLastRequestAtMs ?? null,
      maxRateLimitRetries: options.maxRetries ?? DEFAULT_MODEL_MAX_RETRIES,
      deadlineMs: options.deadlineMs ?? Infinity,
      nowFn: options.nowFn,
      sleepFn: options.sleepFn,
      isShuttingDown: options.isShuttingDown,
      env,
      onCall: options.onCall,
      onRateLimit: options.onRateLimit,
      scheduler: options.scheduler,
    });
    return {
      provider: guarded,
      mode: "live",
      isLive: true,
      providerId: guarded.id,
      modelName: options.modelName ?? guarded.id,
      maxCallsPerCycle: options.maxCallsPerCycle ?? DEFAULT_MAX_MODEL_CALLS_PER_CYCLE,
      maxOutputTokens,
      minRequestIntervalMs: options.minRequestIntervalMs ?? 0,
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
  const guarded = wrapProviderWithGuards(rawProvider, {
    timeoutMs: cfg.timeoutMs,
    maxCalls: cfg.maxCallsPerCycle,
    maxOutputTokens: cfg.maxOutputTokens,
    minRequestIntervalMs: cfg.minRequestIntervalMs,
    initialLastRequestAtMs: options.initialLastRequestAtMs ?? null,
    maxRateLimitRetries: cfg.maxRetries,
    deadlineMs: options.deadlineMs ?? Infinity,
    nowFn: options.nowFn,
    sleepFn: options.sleepFn,
    isShuttingDown: options.isShuttingDown,
    env,
    onCall: options.onCall,
    onRateLimit: options.onRateLimit,
    scheduler: options.scheduler,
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
    minRequestIntervalMs: cfg.minRequestIntervalMs,
    timeoutMs: cfg.timeoutMs,
    maxRetries: cfg.maxRetries,
    warnings: [],
  };
}
