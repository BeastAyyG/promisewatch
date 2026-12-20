import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchRepo } from "../src/github.mjs";

function jsonResponse(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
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
