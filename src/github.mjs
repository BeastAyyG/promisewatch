// GitHub source agent: issues + PRs as promise sources, commits + merged PRs as evidence.
// Supports pagination, timeouts, bounded retries with jitter, rate-limit handling,
// input validation, secret redaction, and incremental fetching via `since`.
// Set GITHUB_TOKEN to raise rate limits; never required for public repos.

const API = "https://api.github.com";
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const MAX_RETRY_DELAY_MS = 30_000;
const DEFAULT_PER_PAGE = 100;
const MAX_PER_PAGE = 100;
const DEFAULT_MAX_PAGES = 20;

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;
const WHITESPACE_OR_CTRL_RE = /[\s\x00-\x1f\x7f]/;

export class GitHubApiError extends Error {
  constructor(message, { code = "API_ERROR", status = null, endpoint = null, retryable = false, rateLimit = null } = {}) {
    super(message);
    this.name = "GitHubApiError";
    this.code = code;
    this.status = status;
    this.endpoint = endpoint;
    this.retryable = retryable;
    this.rateLimit = rateLimit;
  }
}

export function redactSecret(text, secret) {
  const value = String(text ?? "");
  if (!secret) return value;
  const encoded = encodeURIComponent(secret);
  return value.split(secret).join("[REDACTED]").split(encoded).join("[REDACTED]");
}

export function validateRepo(repo) {
  if (typeof repo !== "string") {
    throw new GitHubApiError("Invalid GitHub repository: expected \"owner/name\" string.", {
      code: "INVALID_CONFIG",
    });
  }
  const trimmed = repo.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    throw new GitHubApiError("Invalid GitHub repository: expected exact \"owner/name\" format.", {
      code: "INVALID_CONFIG",
    });
  }
  const [owner, name] = parts;
  if (!OWNER_RE.test(owner)) {
    throw new GitHubApiError("Invalid GitHub repository owner.", { code: "INVALID_CONFIG" });
  }
  if (!REPO_NAME_RE.test(name) || name === "." || name === "..") {
    throw new GitHubApiError("Invalid GitHub repository name.", { code: "INVALID_CONFIG" });
  }
  return { owner, name, fullName: `${owner}/${name}` };
}

function normalizeToken(explicitToken) {
  const raw = explicitToken !== undefined ? explicitToken : process.env.GITHUB_TOKEN;
  if (raw === undefined || raw === null || raw === "") return null;
  if (typeof raw !== "string") {
    throw new GitHubApiError("Invalid GITHUB_TOKEN configuration: expected a string.", {
      code: "INVALID_CONFIG",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (WHITESPACE_OR_CTRL_RE.test(trimmed)) {
    throw new GitHubApiError("Invalid GITHUB_TOKEN configuration: token contains invalid whitespace or control characters.", {
      code: "INVALID_CONFIG",
    });
  }
  return trimmed;
}

function normalizePositiveInt(value, fallback, max, name) {
  if (value === undefined || value === null) return fallback;
  const numeric = Number(value);
  if (!Number.isInteger(numeric) || numeric < 1) {
    throw new GitHubApiError(`Invalid ${name}: expected a positive integer.`, { code: "INVALID_CONFIG" });
  }
  return Math.min(numeric, max);
}

function normalizeSinceValue(value, label = "since") {
  if (value === undefined || value === null || value === "") return null;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (Number.isNaN(parsed)) {
    throw new GitHubApiError(`Invalid ${label} timestamp: expected an ISO-8601 date string.`, {
      code: "INVALID_CONFIG",
    });
  }
  return new Date(parsed).toISOString();
}

function normalizeSinceOption(since) {
  if (!since) return { issues: null, pulls: null, commits: null };
  if (typeof since === "object" && !(since instanceof Date)) {
    return {
      issues: normalizeSinceValue(since.issues, "since.issues"),
      pulls: normalizeSinceValue(since.pulls, "since.pulls"),
      commits: normalizeSinceValue(since.commits, "since.commits"),
    };
  }
  const iso = normalizeSinceValue(since, "since");
  return { issues: iso, pulls: iso, commits: iso };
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

export function parseRateLimitHeaders(headers) {
  const rawRemaining = getHeader(headers, "x-ratelimit-remaining");
  const rawLimit = getHeader(headers, "x-ratelimit-limit");
  const rawReset = getHeader(headers, "x-ratelimit-reset");
  const remaining = rawRemaining !== null && rawRemaining !== "" ? Number(rawRemaining) : null;
  const limit = rawLimit !== null && rawLimit !== "" ? Number(rawLimit) : null;
  const resetSec = rawReset !== null && rawReset !== "" ? Number(rawReset) : null;
  return {
    remaining: Number.isFinite(remaining) ? remaining : null,
    limit: Number.isFinite(limit) ? limit : null,
    resetAt: Number.isFinite(resetSec) ? new Date(resetSec * 1000).toISOString() : null,
  };
}

export function parseLinkNext(linkHeader) {
  if (typeof linkHeader !== "string" || !linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const lt = part.indexOf("<");
    const gt = part.indexOf(">", lt + 1);
    if (lt === -1 || gt === -1) continue;
    const params = part.slice(gt + 1).toLowerCase();
    if (params.includes('rel="next"') || params.includes("rel=next")) {
      return part.slice(lt + 1, gt).trim();
    }
  }
  return null;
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

function backoffWithJitter(attempt, baseDelayMs, randomFn) {
  const exp = Math.min(baseDelayMs * 2 ** attempt, MAX_RETRY_DELAY_MS);
  const jitter = Math.floor(randomFn() * Math.max(1, Math.floor(exp * 0.25)));
  return Math.min(exp + jitter, MAX_RETRY_DELAY_MS);
}

function ensureApiUrl(rawUrl, apiBaseUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl, apiBaseUrl);
  } catch {
    throw new GitHubApiError("Invalid GitHub API URL.", { code: "INVALID_CONFIG" });
  }
  const base = new URL(apiBaseUrl);
  if (parsed.origin !== base.origin) {
    throw new GitHubApiError("Refusing to follow GitHub URL outside the configured API origin.", {
      code: "PAGINATION_ERROR",
    });
  }
  return parsed.toString();
}

function classifyHttpError(status, endpoint, headers) {
  const rateLimit = parseRateLimitHeaders(headers);
  const retryAfterHeader = getHeader(headers, "retry-after");
  const resetSuffix = rateLimit.resetAt ? ` Resets at ${rateLimit.resetAt}.` : "";

  if (status === 401) {
    return new GitHubApiError(`GitHub ${endpoint} -> 401 (authentication failed; check GITHUB_TOKEN).`, {
      code: "AUTH_FAILED", status, endpoint, retryable: false, rateLimit,
    });
  }
  if (status === 404) {
    return new GitHubApiError(`GitHub ${endpoint} -> 404 (repository or resource not found).`, {
      code: "NOT_FOUND", status, endpoint, retryable: false, rateLimit,
    });
  }
  if (status === 403 && rateLimit.remaining === 0) {
    return new GitHubApiError(`GitHub ${endpoint} -> 403 (rate limit exhausted).${resetSuffix}`, {
      code: "RATE_LIMITED", status, endpoint, retryable: false, rateLimit,
    });
  }
  if (status === 403) {
    return new GitHubApiError(`GitHub ${endpoint} -> 403 (permission denied).`, {
      code: "PERMISSION_DENIED", status, endpoint, retryable: false, rateLimit,
    });
  }
  if (status === 429) {
    const canRetry = rateLimit.remaining !== 0 && retryAfterHeader !== null;
    return new GitHubApiError(`GitHub ${endpoint} -> 429 (rate limit exceeded).${resetSuffix}`, {
      code: "RATE_LIMITED", status, endpoint, retryable: canRetry, rateLimit,
    });
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return new GitHubApiError(`GitHub ${endpoint} -> ${status}`, {
      code: "SERVER_ERROR", status, endpoint, retryable: true, rateLimit,
    });
  }
  return new GitHubApiError(`GitHub ${endpoint} -> ${status}`, {
    code: "HTTP_ERROR", status, endpoint, retryable: false, rateLimit,
  });
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestPage(url, options) {
  const {
    apiBaseUrl,
    token,
    fetchImpl,
    timeoutMs,
    maxRetries,
    retryDelayMs,
    sleep,
    random,
  } = options;
  const safeUrl = ensureApiUrl(url, apiBaseUrl);
  const parsed = new URL(safeUrl);
  const endpoint = `${parsed.pathname}${parsed.search}`;
  const headers = { accept: "application/vnd.github+json", "user-agent": "promisewatch" };
  if (token) headers.authorization = `Bearer ${token}`;

  let lastError;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    try {
      res = await fetchImpl(safeUrl, { headers, signal: controller.signal });
    } catch (err) {
      const isTimeout = err?.name === "AbortError" || err?.name === "TimeoutError";
      const safeMsg = redactSecret(err?.message ?? "request failed", token);
      lastError = new GitHubApiError(
        isTimeout
          ? `GitHub ${endpoint} timed out after ${timeoutMs}ms.`
          : `GitHub ${endpoint} network error: ${safeMsg}`,
        { code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR", endpoint, retryable: true }
      );
      if (attempt < maxRetries) {
        await sleep(backoffWithJitter(attempt, retryDelayMs, random));
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }

    const rateLimit = parseRateLimitHeaders(res?.headers);
    if (!res?.ok) {
      const apiErr = classifyHttpError(res?.status ?? 0, endpoint, res?.headers);
      if (apiErr.retryable && attempt < maxRetries) {
        const retryAfter = getHeader(res?.headers, "retry-after");
        const delayMs = retryAfter !== null
          ? parseRetryAfterMs(retryAfter, retryDelayMs)
          : backoffWithJitter(attempt, retryDelayMs, random);
        await sleep(delayMs);
        lastError = apiErr;
        continue;
      }
      throw apiErr;
    }

    let data;
    try {
      data = await res.json();
    } catch (err) {
      const safeMsg = redactSecret(err?.message ?? "invalid JSON", token);
      throw new GitHubApiError(`GitHub ${endpoint} returned invalid JSON: ${safeMsg}`, {
        code: "INVALID_RESPONSE", status: res.status, endpoint, retryable: false, rateLimit,
      });
    }
    if (!Array.isArray(data)) {
      throw new GitHubApiError(`GitHub ${endpoint} returned an unexpected non-array response.`, {
        code: "INVALID_RESPONSE", status: res.status, endpoint, retryable: false, rateLimit,
      });
    }
    return {
      items: data,
      nextUrl: parseLinkNext(getHeader(res?.headers, "link")),
      rateLimit,
    };
  }
  throw lastError;
}

async function fetchAllPages(initialPath, { reqOptions, perPage, maxPages, keyFn, stopAfterPage }) {
  const visited = new Set();
  const seen = new Set();
  const collected = [];
  let nextUrl = ensureApiUrl(initialPath, reqOptions.apiBaseUrl);
  let pages = 0;
  let truncated = false;
  let lastRateLimit = null;

  while (nextUrl && pages < maxPages) {
    if (visited.has(nextUrl)) {
      break;
    }
    visited.add(nextUrl);

    const pageRes = await requestPage(nextUrl, reqOptions);
    pages += 1;
    lastRateLimit = pageRes.rateLimit ?? lastRateLimit;

    if (pageRes.items.length === 0) {
      nextUrl = null;
      break;
    }

    for (const item of pageRes.items) {
      const key = keyFn(item);
      if (key !== null && key !== undefined) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      collected.push(item);
    }

    if (stopAfterPage && stopAfterPage(pageRes.items)) {
      nextUrl = null;
      break;
    }

    if (pageRes.nextUrl) {
      nextUrl = ensureApiUrl(pageRes.nextUrl, reqOptions.apiBaseUrl);
    } else if (pageRes.items.length >= perPage) {
      const parsed = new URL(nextUrl);
      const currentPage = Number(parsed.searchParams.get("page") || "1");
      parsed.searchParams.set("page", String(currentPage + 1));
      parsed.searchParams.set("per_page", String(perPage));
      nextUrl = parsed.toString();
    } else {
      nextUrl = null;
    }
  }

  if (nextUrl && pages >= maxPages) truncated = true;
  return { items: collected, pages, truncated, rateLimit: lastRateLimit };
}

function buildQueryPath(basePath, params) {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") search.set(k, String(v));
  }
  return `${basePath}?${search.toString()}`;
}

export async function fetchRepo(repo, options = {}) {
  const validated = validateRepo(repo);
  const token = normalizeToken(options.token);
  const perPage = normalizePositiveInt(options.perPage, DEFAULT_PER_PAGE, MAX_PER_PAGE, "perPage");
  const maxPages = normalizePositiveInt(options.maxPages, DEFAULT_MAX_PAGES, 100, "maxPages");
  const since = normalizeSinceOption(options.since);
  const apiBaseUrl = options.apiBaseUrl ?? API;
  const nowFn = options.now ?? (() => new Date().toISOString());

  const reqOptions = {
    apiBaseUrl,
    token,
    fetchImpl: options.fetchImpl ?? globalThis.fetch,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    retryDelayMs: options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
  };

  const repoPath = `/repos/${encodeURIComponent(validated.owner)}/${encodeURIComponent(validated.name)}`;
  const issuesPath = buildQueryPath(`${repoPath}/issues`, {
    state: "all",
    per_page: perPage,
    page: 1,
    since: since.issues,
  });
  const pullsPath = buildQueryPath(`${repoPath}/pulls`, {
    state: "all",
    per_page: perPage,
    page: 1,
    sort: since.pulls ? "updated" : undefined,
    direction: since.pulls ? "desc" : undefined,
  });
  const commitsPath = buildQueryPath(`${repoPath}/commits`, {
    per_page: perPage,
    page: 1,
    since: since.commits,
  });

  const pullsSinceMs = since.pulls ? Date.parse(since.pulls) : null;
  const pullsStopAfterPage = pullsSinceMs === null
    ? null
    : (items) => items.some((p) => {
        const ts = Date.parse(p?.updated_at ?? "");
        return Number.isFinite(ts) && ts < pullsSinceMs;
      });

  const [issuesRes, pullsRes, commitsRes] = await Promise.all([
    fetchAllPages(issuesPath, {
      reqOptions,
      perPage,
      maxPages,
      keyFn: (i) => (i?.id ?? i?.number ?? null),
    }),
    fetchAllPages(pullsPath, {
      reqOptions,
      perPage,
      maxPages,
      keyFn: (p) => (p?.id ?? p?.number ?? null),
      stopAfterPage: pullsStopAfterPage,
    }),
    fetchAllPages(commitsPath, {
      reqOptions,
      perPage,
      maxPages,
      keyFn: (c) => (c?.sha ?? c?.html_url ?? null),
    }),
  ]);

  const filteredPulls = pullsSinceMs === null
    ? pullsRes.items
    : pullsRes.items.filter((p) => {
        const ts = Date.parse(p?.updated_at ?? "");
        return !Number.isFinite(ts) || ts >= pullsSinceMs;
      });

  const sources = [
    ...issuesRes.items.filter((i) => !i.pull_request).map((i) => ({
      id: `issue-${i.number}`,
      title: i.title,
      body: i.body ?? "",
      url: i.html_url,
      author: i.user?.login,
      updatedAt: i.updated_at,
    })),
    ...filteredPulls.map((p) => ({
      id: `pr-${p.number}`,
      title: p.title,
      body: p.body ?? "",
      url: p.html_url,
      author: p.user?.login,
      updatedAt: p.updated_at,
    })),
  ];

  const evidence = [
    ...commitsRes.items.map((c) => ({
      type: "commit",
      title: c.commit.message.split("\n")[0],
      url: c.html_url,
      date: c.commit.author?.date,
    })),
    ...filteredPulls.map((p) => ({
      type: "pr",
      title: p.title,
      url: p.html_url,
      merged: Boolean(p.merged_at),
      date: p.merged_at,
    })),
  ];

  const fetchedAt = nowFn();
  return {
    sources,
    evidence,
    meta: {
      repo: validated.fullName,
      fetchedAt,
      since,
      incremental: Boolean(since.issues || since.pulls || since.commits),
      pages: {
        issues: issuesRes.pages,
        pulls: pullsRes.pages,
        commits: commitsRes.pages,
      },
      counts: {
        issues: issuesRes.items.filter((i) => !i.pull_request).length,
        pulls: filteredPulls.length,
        commits: commitsRes.items.length,
      },
      truncated: issuesRes.truncated || pullsRes.truncated || commitsRes.truncated,
      rateLimit: issuesRes.rateLimit ?? pullsRes.rateLimit ?? commitsRes.rateLimit ?? null,
    },
  };
}
