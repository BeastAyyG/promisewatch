// SonarQube Cloud API client (decoupled from Omega workflow orchestration).
// Reads config from environment variables, validates before any HTTP call,
// uses Bearer auth, bounded retries with Retry-After, strict timeouts, and
// redacts SONAR_TOKEN from every error message and returned payload.

export const DEFAULT_SONAR_HOST_URL = "https://sonarcloud.io";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 500;
const SONAR_MAX_RESULTS = 10_000;

export class SonarApiError extends Error {
  constructor(message, { code = "API_ERROR", status = null, endpoint = null, retryable = false } = {}) {
    super(message);
    this.name = "SonarApiError";
    this.code = code;
    this.status = status;
    this.endpoint = endpoint;
    this.retryable = retryable;
  }
}

export function redactSecret(text, secret) {
  const value = String(text ?? "");
  if (!secret) return value;
  const encoded = encodeURIComponent(secret);
  return value.split(secret).join("[REDACTED]").split(encoded).join("[REDACTED]");
}

function serializeError(err, token) {
  return {
    code: err?.code ?? "API_ERROR",
    status: err?.status ?? null,
    endpoint: err?.endpoint ?? null,
    message: redactSecret(err?.message ?? "SonarQube request failed", token),
  };
}

function stripTrailingSlashes(value) {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function readSonarConfig(env = process.env) {
  const token = (env?.SONAR_TOKEN ?? "").trim();
  const organization = (env?.SONAR_ORG ?? "").trim();
  const projectKey = (env?.SONAR_PROJECT_KEY ?? "").trim();
  const rawHost = (env?.SONAR_HOST_URL ?? "").trim() || DEFAULT_SONAR_HOST_URL;

  const missing = [];
  // SONAR_TOKEN is optional: public projects are readable unauthenticated.
  if (!organization) missing.push("SONAR_ORG");
  if (!projectKey) missing.push("SONAR_PROJECT_KEY");

  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: "MISSING_CONFIG",
        missing,
        message: `Missing required SonarQube configuration: ${missing.join(", ")}. Set them in your environment or .env before running sonar_status.`,
      },
    };
  }

  let hostUrl;
  try {
    const parsed = new URL(rawHost);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("unsupported protocol");
    }
    hostUrl = stripTrailingSlashes(parsed.toString());
  } catch {
    return {
      ok: false,
      error: {
        code: "INVALID_CONFIG",
        missing: [],
        message: `Invalid SONAR_HOST_URL: expected an http:// or https:// URL (default ${DEFAULT_SONAR_HOST_URL}).`,
      },
    };
  }

  return {
    ok: true,
    config: { token, organization, projectKey, hostUrl },
  };
}

function parseRetryAfterMs(headerValue, fallbackMs) {
  if (!headerValue) return Math.min(fallbackMs, MAX_RETRY_DELAY_MS);
  const trimmed = String(headerValue).trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(Math.round(seconds * 1000), MAX_RETRY_DELAY_MS);
  }
  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    return Math.min(Math.max(0, targetMs - Date.now()), MAX_RETRY_DELAY_MS);
  }
  return Math.min(fallbackMs, MAX_RETRY_DELAY_MS);
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return null;
}

function classifyHttpStatus(status, endpoint) {
  if (status === 401) {
    return new SonarApiError(
      `SonarQube authentication failed (HTTP 401) for ${endpoint}. Check SONAR_TOKEN.`,
      { code: "AUTH_FAILED", status, endpoint, retryable: false }
    );
  }
  if (status === 403) {
    return new SonarApiError(
      `SonarQube permission denied (HTTP 403) for ${endpoint}. Verify token permissions for this project.`,
      { code: "PERMISSION_DENIED", status, endpoint, retryable: false }
    );
  }
  if (status === 404) {
    return new SonarApiError(
      `SonarQube resource not found (HTTP 404) for ${endpoint}. Verify SONAR_ORG and SONAR_PROJECT_KEY.`,
      { code: "NOT_FOUND", status, endpoint, retryable: false }
    );
  }
  if (status === 429) {
    return new SonarApiError(
      `SonarQube rate limit exceeded (HTTP 429) for ${endpoint}.`,
      { code: "RATE_LIMITED", status, endpoint, retryable: true }
    );
  }
  if (status >= 500) {
    return new SonarApiError(
      `SonarQube server error (HTTP ${status}) for ${endpoint}.`,
      { code: "SERVER_ERROR", status, endpoint, retryable: true }
    );
  }
  return new SonarApiError(
    `SonarQube request failed (HTTP ${status}) for ${endpoint}.`,
    { code: "HTTP_ERROR", status, endpoint, retryable: false }
  );
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sonarRequestJson(config, endpoint, params, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  const retryDelayMs = options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
  const sleep = options.sleep ?? defaultSleep;

  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }
  const url = `${config.hostUrl}${endpoint}${query.size ? `?${query.toString()}` : ""}`;
  const headers = {
    accept: "application/json",
    "user-agent": "promisewatch",
    ...(config.token ? { authorization: `Bearer ${config.token}` } : {}),
  };

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetchImpl(url, { headers, signal: controller.signal });
    } catch (err) {
      const isTimeout = err?.name === "AbortError" || err?.name === "TimeoutError";
      const safeMsg = redactSecret(err?.message ?? "request failed", config.token);
      lastError = new SonarApiError(
        isTimeout
          ? `SonarQube request timed out after ${timeoutMs}ms for ${endpoint}.`
          : `SonarQube network error for ${endpoint}: ${safeMsg}`,
        { code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR", endpoint, retryable: true }
      );
      if (attempt < maxRetries) {
        await sleep(Math.min(retryDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }

    if (!response?.ok) {
      const apiErr = classifyHttpStatus(response?.status ?? 0, endpoint);
      if (apiErr.retryable && attempt < maxRetries) {
        const delayMs = parseRetryAfterMs(
          getHeader(response?.headers, "retry-after"),
          retryDelayMs * 2 ** attempt
        );
        await sleep(delayMs);
        lastError = apiErr;
        continue;
      }
      throw apiErr;
    }

    try {
      const payload = await response.json();
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new Error("expected JSON object");
      }
      return payload;
    } catch (err) {
      const safeMsg = redactSecret(err?.message ?? "invalid JSON", config.token);
      throw new SonarApiError(
        `SonarQube returned a malformed JSON response for ${endpoint}: ${safeMsg}`,
        { code: "INVALID_RESPONSE", status: response.status, endpoint, retryable: false }
      );
    }
  }

  throw lastError;
}

function clampPageSize(pageSize) {
  const numeric = Number(pageSize ?? DEFAULT_PAGE_SIZE);
  if (!Number.isFinite(numeric) || numeric < 1) return DEFAULT_PAGE_SIZE;
  return Math.min(Math.floor(numeric), MAX_PAGE_SIZE);
}

function incrementCount(map, key) {
  const label = key || "UNKNOWN";
  map[label] = (map[label] ?? 0) + 1;
}

function sortObjectKeys(counts) {
  return Object.fromEntries(
    Object.keys(counts)
      .sort((a, b) => a.localeCompare(b))
      .map((k) => [k, counts[k]])
  );
}

export function summarizeIssues(issues) {
  const list = Array.isArray(issues) ? issues : [];
  const bySeverity = {};
  const byImpactSeverity = {};
  const byType = {};
  const byStatus = {};

  for (const issue of list) {
    incrementCount(bySeverity, issue?.severity);
    incrementCount(byType, issue?.type);
    incrementCount(byStatus, issue?.status);
    if (Array.isArray(issue?.impacts)) {
      for (const impact of issue.impacts) {
        if (impact?.severity) incrementCount(byImpactSeverity, impact.severity);
      }
    }
  }

  return {
    total: list.length,
    bySeverity: sortObjectKeys(bySeverity),
    byImpactSeverity: sortObjectKeys(byImpactSeverity),
    byType: sortObjectKeys(byType),
    byStatus: sortObjectKeys(byStatus),
  };
}

export async function fetchQualityGate(config, options = {}) {
  const endpoint = "/api/qualitygates/project_status";
  const payload = await sonarRequestJson(
    config,
    endpoint,
    { projectKey: config.projectKey, branch: options.branch },
    options
  );
  const projectStatus = payload.projectStatus;
  if (!projectStatus || typeof projectStatus !== "object" || typeof projectStatus.status !== "string") {
    throw new SonarApiError(
      `SonarQube returned an unexpected Quality Gate payload for ${endpoint}.`,
      { code: "INVALID_RESPONSE", endpoint, retryable: false }
    );
  }
  const conditions = Array.isArray(projectStatus.conditions)
    ? projectStatus.conditions.map((c) => ({
        metricKey: c.metricKey ?? null,
        status: c.status ?? null,
        passed: c.status === "OK",
        comparator: c.comparator ?? null,
        actualValue: c.actualValue ?? null,
        threshold: c.errorThreshold ?? null,
        periodIndex: c.periodIndex ?? null,
      }))
    : [];

  return {
    status: projectStatus.status,
    passed: projectStatus.status === "OK",
    ignoredConditions: Boolean(projectStatus.ignoredConditions),
    conditions,
  };
}

export async function fetchOpenIssues(config, options = {}) {
  const endpoint = "/api/issues/search";
  const pageSize = clampPageSize(options.pageSize);
  const seenKeys = new Set();
  const issues = [];
  let page = 1;
  let total = null;
  let truncated = false;

  while (true) {
    const payload = await sonarRequestJson(
      config,
      endpoint,
      {
        componentKeys: config.projectKey,
        organization: config.organization,
        resolved: "false",
        branch: options.branch,
        ps: pageSize,
        p: page,
      },
      options
    );
    if (!Array.isArray(payload.issues)) {
      throw new SonarApiError(
        `SonarQube returned an unexpected issues payload for ${endpoint}.`,
        { code: "INVALID_RESPONSE", endpoint, retryable: false }
      );
    }

    for (const issue of payload.issues) {
      if (issue?.key && seenKeys.has(issue.key)) continue;
      if (issue?.key) seenKeys.add(issue.key);
      issues.push({
        key: issue.key ?? null,
        rule: issue.rule ?? null,
        severity: issue.severity ?? null,
        impacts: Array.isArray(issue.impacts) ? issue.impacts : [],
        component: issue.component ?? null,
        line: issue.line ?? null,
        message: issue.message ?? null,
        status: issue.status ?? null,
        issueStatus: issue.issueStatus ?? null,
        type: issue.type ?? null,
        creationDate: issue.creationDate ?? null,
      });
    }

    const pagingTotal = Number(payload.paging?.total ?? payload.total);
    if (Number.isFinite(pagingTotal)) total = pagingTotal;
    if (payload.issues.length === 0) break;
    if (total !== null && page * pageSize >= total) break;
    if (total === null && payload.issues.length < pageSize) break;
    if (page * pageSize >= SONAR_MAX_RESULTS) {
      truncated = total === null ? true : total > issues.length;
      break;
    }
    page += 1;
  }

  return {
    total: total ?? issues.length,
    issues,
    truncated,
  };
}

export async function fetchSecurityHotspots(config, options = {}) {
  const endpoint = "/api/hotspots/search";
  const pageSize = clampPageSize(options.pageSize);
  const seenKeys = new Set();
  const hotspots = [];
  let page = 1;
  let total = null;
  let truncated = false;

  while (true) {
    const payload = await sonarRequestJson(
      config,
      endpoint,
      {
        projectKey: config.projectKey,
        status: "TO_REVIEW",
        branch: options.branch,
        ps: pageSize,
        p: page,
      },
      options
    );
    if (!Array.isArray(payload.hotspots)) {
      throw new SonarApiError(
        `SonarQube returned an unexpected security hotspots payload for ${endpoint}.`,
        { code: "INVALID_RESPONSE", endpoint, retryable: false }
      );
    }

    for (const h of payload.hotspots) {
      if (h?.key && seenKeys.has(h.key)) continue;
      if (h?.key) seenKeys.add(h.key);
      hotspots.push({
        key: h.key ?? null,
        component: h.component ?? null,
        line: h.line ?? null,
        message: h.message ?? null,
        securityCategory: h.securityCategory ?? null,
        vulnerabilityProbability: h.vulnerabilityProbability ?? null,
        status: h.status ?? null,
        creationDate: h.creationDate ?? null,
      });
    }

    const pagingTotal = Number(payload.paging?.total);
    if (Number.isFinite(pagingTotal)) total = pagingTotal;
    if (payload.hotspots.length === 0) break;
    if (total !== null && page * pageSize >= total) break;
    if (total === null && payload.hotspots.length < pageSize) break;
    if (page * pageSize >= SONAR_MAX_RESULTS) {
      truncated = total === null ? true : total > hotspots.length;
      break;
    }
    page += 1;
  }

  return {
    total: total ?? hotspots.length,
    hotspots,
    truncated,
  };
}

export async function getSonarStatus(options = {}) {
  const cfg = readSonarConfig(options.env ?? process.env);
  if (!cfg.ok) {
    return {
      ok: false,
      outcome: "missing_config",
      partial: false,
      healthy: false,
      qualityGateStatus: null,
      qualityGatePassed: false,
      project: null,
      qualityGate: null,
      issues: null,
      summary: null,
      securityHotspots: null,
      errors: [cfg.error],
    };
  }

  const { config } = cfg;
  const reqOptions = {
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
    sleep: options.sleep,
    branch: options.branch,
    pageSize: options.pageSize,
  };

  const [qgResult, issuesResult, hotspotsResult] = await Promise.allSettled([
    fetchQualityGate(config, reqOptions),
    fetchOpenIssues(config, reqOptions),
    fetchSecurityHotspots(config, reqOptions),
  ]);

  const errors = [];
  const coreErrors = [];

  const qualityGate = qgResult.status === "fulfilled" ? qgResult.value : null;
  if (qgResult.status === "rejected") {
    const err = serializeError(qgResult.reason, config.token);
    errors.push(err);
    coreErrors.push(err);
  }

  const issuesData = issuesResult.status === "fulfilled" ? issuesResult.value : null;
  if (issuesResult.status === "rejected") {
    const err = serializeError(issuesResult.reason, config.token);
    errors.push(err);
    coreErrors.push(err);
  }

  let securityHotspots;
  if (hotspotsResult.status === "fulfilled") {
    securityHotspots = { status: "ok", ...hotspotsResult.value };
  } else {
    const err = serializeError(hotspotsResult.reason, config.token);
    errors.push(err);
    securityHotspots = { status: "unavailable", total: null, hotspots: [], truncated: false, error: err };
  }

  const qgOk = qualityGate !== null;
  const issuesOk = issuesData !== null;
  const hotspotsOk = hotspotsResult.status === "fulfilled";

  let outcome;
  if (!qgOk && !issuesOk) {
    if (coreErrors.every((e) => e.code === "AUTH_FAILED")) outcome = "auth_failed";
    else if (coreErrors.every((e) => e.code === "PERMISSION_DENIED")) outcome = "permission_denied";
    else outcome = "api_error";
  } else if (!qgOk || !issuesOk || !hotspotsOk) {
    outcome = "partial";
  } else {
    outcome = "ok";
  }

  const qualityGateStatus = qualityGate?.status ?? null;
  const qualityGatePassed = qualityGate ? qualityGate.status === "OK" : false;

  return {
    ok: qgOk && issuesOk,
    outcome,
    partial: outcome === "partial",
    healthy: qgOk && issuesOk && qualityGatePassed,
    qualityGateStatus,
    qualityGatePassed,
    project: {
      organization: config.organization,
      projectKey: config.projectKey,
      hostUrl: config.hostUrl,
      branch: options.branch ?? null,
    },
    qualityGate,
    issues: issuesData ? issuesData.issues : null,
    issuesTotal: issuesData ? issuesData.total : null,
    issuesTruncated: issuesData ? issuesData.truncated : false,
    summary: issuesData ? summarizeIssues(issuesData.issues) : null,
    securityHotspots,
    errors,
  };
}
