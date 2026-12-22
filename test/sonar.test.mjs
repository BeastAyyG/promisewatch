import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SONAR_HOST_URL,
  fetchOpenIssues,
  getSonarStatus,
  readSonarConfig,
  redactSecret,
  summarizeIssues,
} from "../src/sonar.mjs";
import {
  createSonarStatusTool,
  omegaAvailable,
  tools,
} from "../src/omega-workflow.mjs";

const TEST_TOKEN = "squ_fake_token_never_log_me_12345";
const BASE_ENV = {
  SONAR_TOKEN: TEST_TOKEN,
  SONAR_ORG: "demo-org",
  SONAR_PROJECT_KEY: "demo-org_promisewatch",
};

function makeResponse(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: async () => body,
  };
}

function defaultHandlers({ qgStatus = "OK", issues = [], hotspots = [] } = {}) {
  return async (url) => {
    if (url.includes("/api/qualitygates/project_status")) {
      return makeResponse({
        projectStatus: {
          status: qgStatus,
          ignoredConditions: false,
          conditions: [
            {
              status: qgStatus === "OK" ? "OK" : "ERROR",
              metricKey: "new_coverage",
              comparator: "LT",
              periodIndex: 1,
              errorThreshold: "80",
              actualValue: qgStatus === "OK" ? "92.5" : "45.0",
            },
          ],
        },
      });
    }
    if (url.includes("/api/issues/search")) {
      return makeResponse({
        paging: { pageIndex: 1, pageSize: 100, total: issues.length },
        issues,
      });
    }
    if (url.includes("/api/hotspots/search")) {
      return makeResponse({
        paging: { pageIndex: 1, pageSize: 100, total: hotspots.length },
        hotspots,
      });
    }
    return makeResponse({}, { status: 404 });
  };
}

test("1. successful Quality Gate retrieval with Bearer auth and default host", async () => {
  const seen = [];
  const baseFetch = defaultHandlers({
    qgStatus: "OK",
    issues: [],
    hotspots: [{ key: "hs-1", component: "p:src/a.mjs", line: 10, message: "Check", securityCategory: "auth", vulnerabilityProbability: "LOW", status: "TO_REVIEW" }],
  });
  const result = await getSonarStatus({
    env: BASE_ENV,
    fetchImpl: async (url, init) => {
      seen.push({ url, auth: init.headers.authorization });
      return baseFetch(url, init);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.outcome, "ok");
  assert.equal(result.partial, false);
  assert.equal(result.healthy, true);
  assert.equal(result.qualityGateStatus, "OK");
  assert.equal(result.qualityGatePassed, true);
  assert.equal(result.project.hostUrl, DEFAULT_SONAR_HOST_URL);
  assert.equal(result.qualityGate.conditions[0].metricKey, "new_coverage");
  assert.equal(result.qualityGate.conditions[0].passed, true);
  assert.equal(result.qualityGate.conditions[0].threshold, "80");
  assert.equal(result.qualityGate.conditions[0].actualValue, "92.5");
  assert.equal(result.securityHotspots.status, "ok");
  assert.equal(result.securityHotspots.total, 1);
  assert.equal(seen.length, 3);
  for (const req of seen) {
    assert.ok(req.url.startsWith(`${DEFAULT_SONAR_HOST_URL}/api/`));
    assert.equal(req.auth, `Bearer ${TEST_TOKEN}`);
  }
});

test("2. failed Quality Gate retrieval stays failed and unhealthy", async () => {
  const result = await getSonarStatus({
    env: { ...BASE_ENV, SONAR_HOST_URL: "https://sonarcloud.io/" },
    fetchImpl: defaultHandlers({ qgStatus: "ERROR", issues: [] }),
  });

  assert.equal(result.ok, true);
  assert.equal(result.outcome, "ok");
  assert.equal(result.qualityGateStatus, "ERROR");
  assert.equal(result.qualityGatePassed, false);
  assert.equal(result.healthy, false);
  assert.equal(result.qualityGate.passed, false);
  assert.equal(result.qualityGate.conditions[0].passed, false);
  assert.equal(result.project.hostUrl, "https://sonarcloud.io");
});

test("3, 4, 5. open issues pagination, deduplication, and severity/type/status aggregation", async () => {
  const pages = {
    1: {
      paging: { pageIndex: 1, pageSize: 2, total: 3 },
      issues: [
        {
          key: "i-1",
          rule: "javascript:S1",
          severity: "CRITICAL",
          impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "HIGH" }],
          component: "p:src/a.mjs",
          line: 12,
          message: "Critical smell",
          status: "OPEN",
          issueStatus: "OPEN",
          type: "CODE_SMELL",
          creationDate: "2026-12-01T00:00:00+0000",
        },
        {
          key: "i-2",
          rule: "javascript:S2",
          severity: "MAJOR",
          impacts: [{ softwareQuality: "RELIABILITY", severity: "MEDIUM" }],
          component: "p:src/b.mjs",
          line: 20,
          message: "Major bug",
          status: "CONFIRMED",
          type: "BUG",
        },
      ],
    },
    2: {
      paging: { pageIndex: 2, pageSize: 2, total: 3 },
      issues: [
        { key: "i-2", rule: "javascript:S2", severity: "MAJOR", component: "p:src/b.mjs", status: "CONFIRMED", type: "BUG" },
        {
          key: "i-3",
          rule: "javascript:S3",
          severity: "CRITICAL",
          impacts: [{ softwareQuality: "SECURITY", severity: "HIGH" }],
          component: "p:src/c.mjs",
          line: 3,
          message: "Second critical",
          status: "OPEN",
          type: "VULNERABILITY",
        },
      ],
    },
  };

  const issuePagesRequested = [];
  const result = await getSonarStatus({
    env: BASE_ENV,
    pageSize: 2,
    fetchImpl: async (url) => {
      if (url.includes("/api/issues/search")) {
        const p = new URL(url).searchParams.get("p");
        issuePagesRequested.push(Number(p));
        return makeResponse(pages[p]);
      }
      return defaultHandlers({ qgStatus: "OK", hotspots: [] })(url);
    },
  });

  assert.deepEqual(issuePagesRequested, [1, 2]);
  assert.equal(result.issues.length, 3);
  assert.equal(result.issuesTotal, 3);
  assert.equal(result.issuesTruncated, false);
  assert.deepEqual(result.summary, {
    total: 3,
    bySeverity: { CRITICAL: 2, MAJOR: 1 },
    byImpactSeverity: { HIGH: 2, MEDIUM: 1 },
    byType: { BUG: 1, CODE_SMELL: 1, VULNERABILITY: 1 },
    byStatus: { CONFIRMED: 1, OPEN: 2 },
  });
  assert.deepEqual(summarizeIssues(null), {
    total: 0,
    bySeverity: {},
    byImpactSeverity: {},
    byType: {},
    byStatus: {},
  });
});

test("6 & 7. SONAR_TOKEN optional for public reads; missing org/key or invalid host blocks HTTP", async () => {
  let called = false;
  const seenHeaders = [];
  const fetchImpl = async (url, opts) => {
    called = true;
    seenHeaders.push(opts?.headers ?? {});
    return defaultHandlers()(url);
  };

  const noToken = await getSonarStatus({
    env: { SONAR_ORG: "org", SONAR_PROJECT_KEY: "proj" },
    fetchImpl,
  });
  assert.equal(noToken.ok, true);
  assert.equal(noToken.qualityGatePassed, true);
  assert.equal(called, true);
  assert.ok(seenHeaders.every((h) => !("authorization" in h)));
  called = false;

  const noOrgOrKey = await getSonarStatus({
    env: { SONAR_TOKEN: TEST_TOKEN },
    fetchImpl,
  });
  assert.equal(noOrgOrKey.outcome, "missing_config");
  assert.deepEqual(noOrgOrKey.errors[0].missing, ["SONAR_ORG", "SONAR_PROJECT_KEY"]);
  assert.equal(called, false);

  const badUrl = readSonarConfig({ ...BASE_ENV, SONAR_HOST_URL: "ftp://invalid.example" });
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.error.code, "INVALID_CONFIG");
});

test("8 & 9. HTTP 401 auth failure and HTTP 403 permission failure do not retry", async () => {
  let attempts401 = 0;
  const auth = await getSonarStatus({
    env: BASE_ENV,
    maxRetries: 2,
    fetchImpl: async () => {
      attempts401 += 1;
      return makeResponse({}, { status: 401 });
    },
  });
  assert.equal(auth.ok, false);
  assert.equal(auth.outcome, "auth_failed");
  assert.equal(auth.healthy, false);
  assert.equal(auth.qualityGatePassed, false);
  assert.equal(attempts401, 3); // 1 call per endpoint, zero retries

  let attempts403 = 0;
  const perm = await getSonarStatus({
    env: BASE_ENV,
    maxRetries: 2,
    fetchImpl: async () => {
      attempts403 += 1;
      return makeResponse({}, { status: 403 });
    },
  });
  assert.equal(perm.ok, false);
  assert.equal(perm.outcome, "permission_denied");
  assert.equal(perm.healthy, false);
  assert.equal(attempts403, 3);
});

test("10. HTTP 429 rate limiting retries with Retry-After header", async () => {
  const sleepCalls = [];
  let issueCalls = 0;
  const result = await getSonarStatus({
    env: BASE_ENV,
    maxRetries: 2,
    retryDelayMs: 10,
    sleep: async (ms) => sleepCalls.push(ms),
    fetchImpl: async (url) => {
      if (url.includes("/api/issues/search")) {
        issueCalls += 1;
        if (issueCalls === 1) {
          return makeResponse({}, { status: 429, headers: { "Retry-After": "1" } });
        }
        return makeResponse({ paging: { total: 0 }, issues: [] });
      }
      return defaultHandlers({ qgStatus: "OK" })(url);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.outcome, "ok");
  assert.equal(issueCalls, 2);
  assert.deepEqual(sleepCalls, [1000]);
});

test("11. network timeout triggers retry and reports TIMEOUT without claiming healthy", async () => {
  const sleepCalls = [];
  let calls = 0;
  const result = await getSonarStatus({
    env: BASE_ENV,
    timeoutMs: 25,
    maxRetries: 1,
    retryDelayMs: 5,
    sleep: async (ms) => sleepCalls.push(ms),
    fetchImpl: async (_url, { signal }) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, "api_error");
  assert.equal(result.healthy, false);
  assert.equal(result.qualityGatePassed, false);
  assert.ok(result.errors.every((e) => e.code === "TIMEOUT"));
  assert.equal(calls, 6); // 3 endpoints x 2 attempts (1 initial + 1 retry)
  assert.equal(sleepCalls.length, 3);
});

test("12. malformed JSON and unexpected payloads return INVALID_RESPONSE without retries", async () => {
  let qgCalls = 0;
  const result = await getSonarStatus({
    env: BASE_ENV,
    maxRetries: 2,
    fetchImpl: async (url) => {
      if (url.includes("/api/qualitygates/project_status")) {
        qgCalls += 1;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        };
      }
      if (url.includes("/api/issues/search")) {
        return makeResponse({ unexpected: true });
      }
      return makeResponse({ paging: { total: 0 }, hotspots: [] });
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, "api_error");
  assert.equal(result.healthy, false);
  assert.equal(qgCalls, 1);
  assert.equal(result.errors.filter((e) => e.code === "INVALID_RESPONSE").length, 2);
});

test("13. optional security hotspots failure degrades gracefully without failing core status", async () => {
  const result = await getSonarStatus({
    env: BASE_ENV,
    fetchImpl: async (url) => {
      if (url.includes("/api/hotspots/search")) {
        return makeResponse({}, { status: 403 });
      }
      return defaultHandlers({ qgStatus: "OK", issues: [] })(url);
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.outcome, "partial");
  assert.equal(result.partial, true);
  assert.equal(result.qualityGatePassed, true);
  assert.equal(result.healthy, true);
  assert.equal(result.securityHotspots.status, "unavailable");
  assert.equal(result.securityHotspots.error.code, "PERMISSION_DENIED");
});

test("14. partial retrieval when Quality Gate succeeds and issues endpoint fails", async () => {
  const result = await getSonarStatus({
    env: BASE_ENV,
    maxRetries: 0,
    fetchImpl: async (url) => {
      if (url.includes("/api/issues/search")) {
        return makeResponse({}, { status: 503 });
      }
      return defaultHandlers({ qgStatus: "OK", hotspots: [] })(url);
    },
  });

  assert.equal(result.ok, false);
  assert.equal(result.outcome, "partial");
  assert.equal(result.partial, true);
  assert.equal(result.healthy, false);
  assert.equal(result.qualityGateStatus, "OK");
  assert.equal(result.issues, null);
  assert.equal(result.errors[0].code, "SERVER_ERROR");
});

test("15. SONAR_TOKEN is never exposed in returned errors, messages, or serialized payload", async () => {
  const encoded = encodeURIComponent(TEST_TOKEN);
  assert.equal(redactSecret(`token=${TEST_TOKEN} enc=${encoded}`, TEST_TOKEN), "token=[REDACTED] enc=[REDACTED]");

  const result = await getSonarStatus({
    env: BASE_ENV,
    maxRetries: 0,
    fetchImpl: async () => {
      throw new Error(`network failure echoing ${TEST_TOKEN} and ${encoded}`);
    },
  });

  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(TEST_TOKEN), false);
  assert.equal(serialized.includes(encoded), false);
  assert.ok(serialized.includes("[REDACTED]"));
});

test("fetchOpenIssues stops cleanly at SonarQube's 10,000 result cap", async () => {
  const res = await fetchOpenIssues(
    { token: TEST_TOKEN, organization: "o", projectKey: "o_p", hostUrl: DEFAULT_SONAR_HOST_URL },
    {
      pageSize: 500,
      fetchImpl: async (url) => {
        const p = Number(new URL(url).searchParams.get("p"));
        const batch = Array.from({ length: 500 }, (_, i) => ({
          key: `k-${p}-${i}`,
          severity: "MINOR",
          status: "OPEN",
          type: "CODE_SMELL",
        }));
        return makeResponse({ paging: { pageIndex: p, pageSize: 500, total: 10_500 }, issues: batch });
      },
    }
  );
  assert.equal(res.issues.length, 10_000);
  assert.equal(res.total, 10_500);
  assert.equal(res.truncated, true);
});

test("Omega sonar_status tool is registered and reports missing config cleanly", async (t) => {
  const saved = {
    SONAR_TOKEN: process.env.SONAR_TOKEN,
    SONAR_ORG: process.env.SONAR_ORG,
    SONAR_PROJECT_KEY: process.env.SONAR_PROJECT_KEY,
  };
  delete process.env.SONAR_TOKEN;
  delete process.env.SONAR_ORG;
  delete process.env.SONAR_PROJECT_KEY;
  try {
    const out = await tools.sonar_status({ ok: true, content: {} });
    assert.equal(out.ok, false);
    assert.equal(out.outcome, "missing_config");
    if (omegaAvailable) {
      const omegaTool = createSonarStatusTool();
      assert.equal(omegaTool.name, "sonar_status");
    } else {
      t.skip("@future-agi/omega-core not installed");
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("summarizeIssues sorts keys reliably with localeCompare across cases, duplicates, empty, and non-string values", () => {
  assert.deepEqual(summarizeIssues([]), {
    total: 0,
    bySeverity: {},
    byImpactSeverity: {},
    byType: {},
    byStatus: {},
  });

  const standard = summarizeIssues([
    { severity: "MINOR", type: "CODE_SMELL", status: "OPEN" },
    { severity: "CRITICAL", type: "BUG", status: "CONFIRMED" },
    { severity: "BLOCKER", type: "VULNERABILITY", status: "OPEN" },
    { severity: "MAJOR", type: "BUG", status: "REOPENED" },
    { severity: "CRITICAL", type: "BUG", status: "OPEN" },
  ]);
  assert.deepEqual(Object.keys(standard.bySeverity), ["BLOCKER", "CRITICAL", "MAJOR", "MINOR"]);
  assert.deepEqual(standard.bySeverity, { BLOCKER: 1, CRITICAL: 2, MAJOR: 1, MINOR: 1 });
  assert.deepEqual(Object.keys(standard.byType), ["BUG", "CODE_SMELL", "VULNERABILITY"]);
  assert.deepEqual(Object.keys(standard.byStatus), ["CONFIRMED", "OPEN", "REOPENED"]);

  const mixedCase = summarizeIssues([
    { severity: "delta", type: "TypeB", status: "open" },
    { severity: "Beta", type: "typeA", status: "Confirmed" },
    { severity: "alpha", type: "TypeB", status: "beta" },
    { severity: "Gamma", type: "typeA", status: "Alpha" },
  ]);
  assert.deepEqual(Object.keys(mixedCase.bySeverity), ["alpha", "Beta", "delta", "Gamma"]);
  assert.deepEqual(Object.keys(mixedCase.byType), ["typeA", "TypeB"]);
  assert.deepEqual(Object.keys(mixedCase.byStatus), ["Alpha", "beta", "Confirmed", "open"]);

  const nonString = summarizeIssues([
    { severity: 42, type: null, status: undefined, impacts: [{ severity: 7 }] },
    { severity: "", type: 9, status: "OPEN", impacts: [{ severity: "HIGH" }] },
    { severity: 42, type: "BUG", status: "OPEN", impacts: [{ severity: "7" }] },
  ]);
  assert.deepEqual(Object.keys(nonString.bySeverity), ["42", "UNKNOWN"]);
  assert.deepEqual(nonString.bySeverity, { 42: 2, UNKNOWN: 1 });
  assert.deepEqual(Object.keys(nonString.byImpactSeverity), ["7", "HIGH"]);
  assert.deepEqual(nonString.byImpactSeverity, { 7: 2, HIGH: 1 });
  assert.deepEqual(Object.keys(nonString.byType), ["9", "BUG", "UNKNOWN"]);
  assert.deepEqual(Object.keys(nonString.byStatus), ["OPEN", "UNKNOWN"]);
});

test("readSonarConfig strips trailing slashes linearly on normal and adversarial SONAR_HOST_URL values", async () => {
  const { readSonarConfig } = await import("../src/sonar.mjs");
  const baseEnv = { SONAR_TOKEN: "tok-test", SONAR_ORG: "my-org", SONAR_PROJECT_KEY: "my-proj" };

  assert.equal(
    readSonarConfig({ ...baseEnv, SONAR_HOST_URL: "https://sonarcloud.io///" }).config.hostUrl,
    "https://sonarcloud.io"
  );
  assert.equal(
    readSonarConfig({ ...baseEnv, SONAR_HOST_URL: "" }).config.hostUrl,
    "https://sonarcloud.io"
  );

  const advNonTrailing = `https://sonar.example.com/${"/".repeat(50_000)}api`;
  assert.equal(
    readSonarConfig({ ...baseEnv, SONAR_HOST_URL: advNonTrailing }).config.hostUrl,
    advNonTrailing
  );

  const advTrailing = `https://sonar.example.com/sub${"/".repeat(50_000)}`;
  assert.equal(
    readSonarConfig({ ...baseEnv, SONAR_HOST_URL: advTrailing }).config.hostUrl,
    "https://sonar.example.com/sub"
  );

  assert.equal(readSonarConfig({ ...baseEnv, SONAR_HOST_URL: "ftp://bad.host" }).ok, false);
  assert.equal(readSonarConfig({ ...baseEnv, SONAR_HOST_URL: "not-a-url" }).error.code, "INVALID_CONFIG");
});
