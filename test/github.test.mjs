import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fetchRepo,
  GitHubApiError,
  parseLinkNext,
  parseRateLimitHeaders,
  redactSecret,
  validateRepo,
} from "../src/github.mjs";
import {
  getRepoFetchState,
  loadState,
  recordRepoFetchSuccess,
  saveState,
  step,
} from "../src/state.mjs";

function jsonResponse(body, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  };
}

test("fetchRepo maps issues, PRs, and commits and sends optional GITHUB_TOKEN", async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  const calls = [];
  process.env.GITHUB_TOKEN = "test-token-value";
  globalThis.fetch = async (url, init) => {
    calls.push({ url, headers: init?.headers });
    if (url.includes("/issues?")) {
      return jsonResponse([
        {
          number: 1,
          title: "Docs are stale",
          body: null,
          html_url: "https://example.invalid/issues/1",
          user: { login: "alice" },
          updated_at: "2026-12-01T00:00:00Z",
        },
        {
          number: 2,
          title: "PR returned by issues endpoint",
          pull_request: { url: "https://api.github.com/repos/o/r/pulls/2" },
          html_url: "https://example.invalid/pull/2",
        },
      ]);
    }
    if (url.includes("/pulls?")) {
      return jsonResponse([
        {
          number: 2,
          title: "Update README",
          body: "Will update docs soon",
          html_url: "https://example.invalid/pull/2",
          user: { login: "bob" },
          updated_at: "2026-12-02T00:00:00Z",
          merged_at: "2026-12-02T01:00:00Z",
        },
        {
          number: 3,
          title: "Open PR",
          body: null,
          html_url: "https://example.invalid/pull/3",
          user: null,
          updated_at: "2026-12-03T00:00:00Z",
          merged_at: null,
        },
      ]);
    }
    return jsonResponse([
      {
        commit: { message: "docs: update README\n\nextended body", author: { date: "2026-12-02T01:00:00Z" } },
        html_url: "https://example.invalid/commit/abc",
      },
    ]);
  };

  try {
    const result = await fetchRepo("octo/promisewatch");
    assert.equal(calls.length, 3);
    for (const call of calls) {
      assert.equal(call.headers.accept, "application/vnd.github+json");
      assert.equal(call.headers["user-agent"], "promisewatch");
      assert.equal(call.headers.authorization, "Bearer test-token-value");
    }

    assert.equal(result.sources.length, 3);
    assert.deepEqual(result.sources[0], {
      id: "issue-1",
      title: "Docs are stale",
      body: "",
      url: "https://example.invalid/issues/1",
      author: "alice",
      updatedAt: "2026-12-01T00:00:00Z",
    });
    assert.equal(result.sources[1].id, "pr-2");
    assert.equal(result.sources[2].id, "pr-3");
    assert.equal(result.sources[2].body, "");
    assert.equal(result.sources[2].author, undefined);

    assert.deepEqual(result.evidence, [
      {
        type: "commit",
        title: "docs: update README",
        url: "https://example.invalid/commit/abc",
        date: "2026-12-02T01:00:00Z",
      },
      {
        type: "pr",
        title: "Update README",
        url: "https://example.invalid/pull/2",
        merged: true,
        date: "2026-12-02T01:00:00Z",
      },
      {
        type: "pr",
        title: "Open PR",
        url: "https://example.invalid/pull/3",
        merged: false,
        date: null,
      },
    ]);
    assert.equal(result.meta.incremental, false);
    assert.equal(result.meta.truncated, false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  }
});

test("fetchRepo omits authorization without GITHUB_TOKEN and throws on non-OK status", async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  delete process.env.GITHUB_TOKEN;
  let seenAuth;
  globalThis.fetch = async (_url, init) => {
    seenAuth = init?.headers?.authorization;
    return jsonResponse({}, 404);
  };

  try {
    await assert.rejects(
      () => fetchRepo("octo/missing"),
      /GitHub \/repos\/octo\/missing\/.+ -> 404/
    );
    assert.equal(seenAuth, undefined);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
  }
});

test("pagination handles multi-page Link headers, empty final page, duplicates, and maxPages", async () => {
  const issueUrls = [];
  const res = await fetchRepo("octo/big", {
    token: null,
    perPage: 2,
    maxPages: 5,
    fetchImpl: async (url) => {
      if (url.includes("/issues?")) {
        issueUrls.push(url);
        if (url.includes("page=1")) {
          return jsonResponse(
            [
              { id: 101, number: 1, title: "Issue 1", html_url: "https://example.invalid/i/1", updated_at: "2026-12-01T00:00:00Z" },
              { id: 102, number: 2, title: "Issue 2", html_url: "https://example.invalid/i/2", updated_at: "2026-12-02T00:00:00Z" },
            ],
            200,
            { Link: '<https://api.github.com/repos/octo/big/issues?state=all&per_page=2&page=2>; rel="next"' }
          );
        }
        if (url.includes("page=2")) {
          return jsonResponse(
            [
              { id: 102, number: 2, title: "Issue 2 duplicate", html_url: "https://example.invalid/i/2", updated_at: "2026-12-02T00:00:00Z" },
              { id: 103, number: 3, title: "Issue 3", html_url: "https://example.invalid/i/3", updated_at: "2026-12-03T00:00:00Z" },
            ],
            200,
            { Link: '<https://api.github.com/repos/octo/big/issues?state=all&per_page=2&page=3>; rel="next"' }
          );
        }
        return jsonResponse([]); // empty final page
      }
      if (url.includes("/pulls?")) return jsonResponse([]);
      return jsonResponse([]);
    },
  });

  assert.equal(issueUrls.length, 3);
  assert.deepEqual(res.sources.map((s) => s.id), ["issue-1", "issue-2", "issue-3"]);
  assert.equal(res.meta.pages.issues, 3);
  assert.equal(res.meta.truncated, false);

  // maxPages stops infinite pagination loops honestly with truncated=true.
  const loopRes = await fetchRepo("octo/loop", {
    token: null,
    perPage: 1,
    maxPages: 2,
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const p = parsed.searchParams.get("page") || "1";
      const nextUrl = `${parsed.origin}${parsed.pathname}?page=${Number(p) + 1}&per_page=1`;
      return jsonResponse(
        parsed.pathname.endsWith("/commits")
          ? [{ sha: `s-${p}`, commit: { message: `c ${p}`, author: { date: "2026-12-01T00:00:00Z" } }, html_url: `https://example.invalid/c/${p}` }]
          : [{ id: Number(p), number: Number(p), title: `Item ${p}`, html_url: `https://example.invalid/${p}`, updated_at: "2026-12-01T00:00:00Z" }],
        200,
        { Link: `<${nextUrl}>; rel="next"` }
      );
    },
  });
  assert.equal(loopRes.meta.pages.issues, 2);
  assert.equal(loopRes.meta.truncated, true);
  assert.equal(parseLinkNext('invalid header'), null);
});

test("rejects off-origin pagination links and invalid responses", async () => {
  await assert.rejects(
    () => fetchRepo("octo/ssrf", {
      token: "secret-abc",
      perPage: 1,
      fetchImpl: async (url) => {
        if (url.includes("/issues?")) {
          return jsonResponse(
            [{ id: 1, number: 1, title: "i1", html_url: "https://example.invalid/1" }],
            200,
            { Link: '<https://evil.example.invalid/steal-token>; rel="next"' }
          );
        }
        return jsonResponse([]);
      },
    }),
    (err) => err instanceof GitHubApiError && err.code === "PAGINATION_ERROR"
  );

  await assert.rejects(
    () => fetchRepo("octo/badjson", {
      token: "secret-abc",
      fetchImpl: async () => jsonResponse({ not: "an array" }),
    }),
    (err) => err instanceof GitHubApiError && err.code === "INVALID_RESPONSE"
  );
});

test("network timeout, transient failure retry, and retry exhaustion", async () => {
  // Timeout -> TIMEOUT
  const sleeps = [];
  await assert.rejects(
    () => fetchRepo("octo/slow", {
      token: "tok",
      timeoutMs: 20,
      maxRetries: 1,
      retryDelayMs: 5,
      random: () => 0.5,
      sleep: async (ms) => sleeps.push(ms),
      fetchImpl: async (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    }),
    (err) => err instanceof GitHubApiError && err.code === "TIMEOUT"
  );
  assert.ok(sleeps.length >= 1);

  // Transient network failure followed by success
  let issueAttempt = 0;
  const ok = await fetchRepo("octo/flaky", {
    token: null,
    maxRetries: 2,
    retryDelayMs: 1,
    random: () => 0,
    sleep: async () => {},
    fetchImpl: async (url) => {
      if (url.includes("/issues?")) {
        issueAttempt += 1;
        if (issueAttempt === 1) throw new Error("socket hang up");
      }
      return jsonResponse([]);
    },
  });
  assert.equal(issueAttempt, 2);
  assert.deepEqual(ok.sources, []);

  // Retry exhaustion on HTTP 503
  let calls503 = 0;
  await assert.rejects(
    () => fetchRepo("octo/down", {
      token: null,
      maxRetries: 1,
      retryDelayMs: 1,
      random: () => 0,
      sleep: async () => {},
      fetchImpl: async () => {
        calls503 += 1;
        return jsonResponse({}, 503);
      },
    }),
    (err) => err instanceof GitHubApiError && err.code === "SERVER_ERROR" && err.status === 503
  );
  assert.ok(calls503 >= 2);
});

test("rate-limit exhaustion stops immediately and Retry-After retries when remaining > 0", async () => {
  // HTTP 403 with X-RateLimit-Remaining: 0 must not retry.
  let calls403 = 0;
  const resetEpoch = Math.floor(Date.parse("2026-12-21T12:00:00Z") / 1000);
  await assert.rejects(
    () => fetchRepo("octo/ratelimited", {
      token: null,
      maxRetries: 2,
      sleep: async () => { throw new Error("must not sleep on exhausted rate limit"); },
      fetchImpl: async () => {
        calls403 += 1;
        return jsonResponse({}, 403, {
          "X-RateLimit-Remaining": "0",
          "X-RateLimit-Limit": "60",
          "X-RateLimit-Reset": String(resetEpoch),
        });
      },
    }),
    (err) =>
      err instanceof GitHubApiError &&
      err.code === "RATE_LIMITED" &&
      err.message.includes("2026-12-21T12:00:00.000Z")
  );
  assert.equal(calls403, 3); // 1 per endpoint, 0 retries

  // HTTP 429 with Retry-After and remaining > 0 retries respecting Retry-After.
  const slept = [];
  let issueCalls = 0;
  const retried = await fetchRepo("octo/throttle", {
    token: null,
    maxRetries: 2,
    sleep: async (ms) => slept.push(ms),
    fetchImpl: async (url) => {
      if (url.includes("/issues?")) {
        issueCalls += 1;
        if (issueCalls === 1) {
          return jsonResponse({}, 429, { "Retry-After": "2", "X-RateLimit-Remaining": "10" });
        }
      }
      return jsonResponse([]);
    },
  });
  assert.equal(issueCalls, 2);
  assert.deepEqual(slept, [2000]);
  assert.deepEqual(retried.sources, []);

  // HTTP 401 auth error must never retry.
  let authCalls = 0;
  await assert.rejects(
    () => fetchRepo("octo/priv", {
      token: "ghp_secret_never_show",
      maxRetries: 2,
      fetchImpl: async () => {
        authCalls += 1;
        return jsonResponse({}, 401);
      },
    }),
    (err) =>
      err instanceof GitHubApiError &&
      err.code === "AUTH_FAILED" &&
      !err.message.includes("ghp_secret_never_show")
  );
  assert.equal(authCalls, 3);

  const rl = parseRateLimitHeaders(new Headers({ "x-ratelimit-remaining": "42", "x-ratelimit-limit": "60" }));
  assert.deepEqual(rl, { remaining: 42, limit: 60, resetAt: null });
  assert.equal(redactSecret("bad ghp_secret123", "ghp_secret123"), "bad [REDACTED]");
});

test("validates repository owner, name, pagination, since, and token without exposing secrets", async () => {
  for (const badRepo of ["", "only-owner", "a/b/c", "../evil", "owner/..", "bad owner/repo", 123]) {
    assert.throws(() => validateRepo(badRepo), (err) => err instanceof GitHubApiError && err.code === "INVALID_CONFIG");
  }
  await assert.rejects(
    () => fetchRepo("octo/repo", { perPage: 0 }),
    (err) => err instanceof GitHubApiError && err.code === "INVALID_CONFIG"
  );
  await assert.rejects(
    () => fetchRepo("octo/repo", { maxPages: -1 }),
    (err) => err instanceof GitHubApiError && err.code === "INVALID_CONFIG"
  );
  await assert.rejects(
    () => fetchRepo("octo/repo", { since: "not-a-date" }),
    (err) => err instanceof GitHubApiError && err.code === "INVALID_CONFIG"
  );
  await assert.rejects(
    () => fetchRepo("octo/repo", { token: "bad token with spaces" }),
    (err) =>
      err instanceof GitHubApiError &&
      err.code === "INVALID_CONFIG" &&
      !err.message.includes("bad token with spaces")
  );
});

test("incremental fetching passes since, stops PR pagination early, and preserves state on failure", async () => {
  const seenUrls = [];
  const since = "2026-12-10T00:00:00.000Z";
  const inc = await fetchRepo("octo/inc", {
    token: null,
    perPage: 2,
    since,
    now: () => "2026-12-20T00:00:00.000Z",
    fetchImpl: async (url) => {
      seenUrls.push(url);
      if (url.includes("/pulls?")) {
        return jsonResponse([
          { id: 10, number: 10, title: "Recent PR", html_url: "https://example.invalid/p/10", updated_at: "2026-12-15T00:00:00Z", merged_at: null },
          { id: 9, number: 9, title: "Old PR", html_url: "https://example.invalid/p/9", updated_at: "2026-12-01T00:00:00Z", merged_at: null },
        ]);
      }
      return jsonResponse([]);
    },
  });

  assert.ok(seenUrls.some((u) => u.includes("/issues?") && u.includes("since=2026-12-10T00%3A00%3A00.000Z")));
  assert.ok(seenUrls.some((u) => u.includes("/commits?") && u.includes("since=2026-12-10T00%3A00%3A00.000Z")));
  assert.ok(seenUrls.some((u) => u.includes("/pulls?") && u.includes("sort=updated") && u.includes("direction=desc")));
  // Stops PR pagination after seeing old PR, and filters out the old PR.
  assert.equal(inc.meta.pages.pulls, 1);
  assert.deepEqual(inc.sources.map((s) => s.id), ["pr-10"]);
  assert.equal(inc.meta.incremental, true);

  // Backward compatibility with legacy state files + failed fetch preserving previous state.
  const dir = await mkdtemp(join(tmpdir(), "pw-state-"));
  const statePath = join(dir, "state.json");
  try {
    await writeFile(statePath, JSON.stringify({ runId: "legacy", done: {}, promises: [], log: [] }));
    const loaded = await loadState(statePath);
    assert.equal(getRepoFetchState(loaded, "octo/inc"), null);

    recordRepoFetchSuccess(loaded, "octo/inc", inc.meta);
    await saveState(statePath, loaded);
    assert.equal(getRepoFetchState(loaded, "octo/inc").lastSuccessfulFetchAt, "2026-12-20T00:00:00.000Z");

    await assert.rejects(
      () => step(loaded, statePath, "pass-2:fetch", async () => {
        throw new GitHubApiError("boom", { code: "SERVER_ERROR", status: 500 });
      }, () => {})
    );
    const reloaded = JSON.parse(await readFile(statePath, "utf8"));
    assert.equal(getRepoFetchState(reloaded, "octo/inc").lastSuccessfulFetchAt, "2026-12-20T00:00:00.000Z");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
