import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CliUsageError, loadRuntimeConfig, parseStructuredArgs } from "../src/config.mjs";
import {
  FixerSecurityError,
  proposeFix,
  redactSensitiveContent,
  validateProposalOutput,
  validateRepoRoot,
} from "../src/fixer.mjs";
import { GitHubApiError, fetchRepo } from "../src/github.mjs";
import {
  discoverCheckpoints,
  inspectCheckpoint,
  omegaAvailable,
  runOmegaPass,
  saveCheckpoint,
  tools,
} from "../src/omega-workflow.mjs";
import { extractDeadline, normalizeTimestamp } from "../src/promises.mjs";
import { morningReport } from "../src/report.mjs";
import { runCli } from "../src/runner.mjs";
import { getRepoFetchState, recordRepoFetchSuccess } from "../src/state.mjs";
import { verify } from "../src/verifier.mjs";

const REPO_ROOT = process.cwd();
const DEMO_FIXTURE = resolve(REPO_ROOT, "examples", "demo-repo.json");

test("hardening: config boundary errors and short flags", () => {
  assert.throws(() => parseStructuredArgs(["--"]), CliUsageError);
  assert.throws(() => parseStructuredArgs(["--repo="]), CliUsageError);
  assert.throws(() => parseStructuredArgs(["--repo", "   "]), CliUsageError);
  assert.throws(() => loadRuntimeConfig(parseStructuredArgs(["--report", "bad\0path"])), CliUsageError);
  assert.throws(
    () => loadRuntimeConfig(parseStructuredArgs(["--demo"]), { PROMISEWATCH_TIMEOUT_MS: "5" }),
    CliUsageError
  );
  assert.throws(
    () => loadRuntimeConfig(parseStructuredArgs(["--demo"]), { PROMISEWATCH_MAX_RETRIES: "99" }),
    CliUsageError
  );
  assert.equal(parseStructuredArgs(["-h"]).help, true);
  assert.equal(parseStructuredArgs(["-v"]).version, true);
});

test("hardening: fixer edge cases, env redaction, null repoRoot validation, and EXECUTION_FAILED", async () => {
  const base = await mkdtemp(join(tmpdir(), "pw-hard-fix-"));
  const repo = join(base, "repo");
  await mkdir(join(repo, ".git"), { recursive: true });
  try {
    assert.throws(
      () => validateRepoRoot(repo, { allowedBaseDir: join(base, "nonexistent") }),
      (e) => e instanceof FixerSecurityError && e.code === "INVALID_REPO_ROOT"
    );

    const redacted = redactSensitiveContent("leak my_custom_gh_tok and my_custom_sonar_tok", {
      GITHUB_TOKEN: "my_custom_gh_tok",
      SONAR_TOKEN: "my_custom_sonar_tok",
    });
    assert.equal(redacted, "leak [REDACTED] and [REDACTED]");

    assert.throws(
      () => validateProposalOutput("--- a/../escape.txt\n+++ b/../escape.txt", null),
      (e) => e instanceof FixerSecurityError && e.code === "PATH_ESCAPE"
    );
    assert.throws(
      () => validateProposalOutput("--- a//etc/passwd\n+++ b//etc/passwd", null),
      (e) => e instanceof FixerSecurityError && e.code === "PATH_ESCAPE"
    );

    // Dry-run still validates explicit bad cwd.
    await assert.rejects(
      () => proposeFix({ id: "1", text: "Update README" }, { dryRun: true, cwd: join(base, "nope") }),
      (e) => e instanceof FixerSecurityError && e.code === "INVALID_REPO_ROOT"
    );

    // Generic execution failure redacts env token.
    const eligible = {
      id: "issue-1:x",
      kind: "docs",
      status: "broken",
      confidence: 0.8,
      text: "Update README",
      evidence: [{ type: "commit", title: "partial" }],
    };
    await assert.rejects(
      () => proposeFix(eligible, {
        dryRun: false,
        cwd: repo,
        env: { PATH: "/bin", GITHUB_TOKEN: "ghp_runtime_secret_value" },
        execFileFn: async () => {
          throw new Error("spawn failed with ghp_runtime_secret_value");
        },
      }),
      (e) =>
        e instanceof FixerSecurityError &&
        e.code === "EXECUTION_FAILED" &&
        !e.message.includes("ghp_runtime_secret_value") &&
        e.message.includes("[REDACTED]")
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("hardening: github HTTP error variants, malformed JSON, Retry-After HTTP-date, and since object", async () => {
  // Invalid apiBaseUrl.
  await assert.rejects(
    () => fetchRepo("octo/r", { apiBaseUrl: "not-a-url", token: null }),
    (e) => e instanceof GitHubApiError && e.code === "INVALID_CONFIG"
  );

  // Non-string token rejected.
  await assert.rejects(
    () => fetchRepo("octo/r", { token: 12345 }),
    (e) => e instanceof GitHubApiError && e.code === "INVALID_CONFIG"
  );

  // Plain-object headers + 403 permission denied (no retry).
  let calls403 = 0;
  await assert.rejects(
    () => fetchRepo("octo/perm", {
      token: null,
      maxRetries: 2,
      fetchImpl: async () => {
        calls403 += 1;
        return {
          ok: false,
          status: 403,
          headers: { "x-ratelimit-remaining": "55" },
          json: async () => ({}),
        };
      },
    }),
    (e) => e instanceof GitHubApiError && e.code === "PERMISSION_DENIED"
  );
  assert.equal(calls403, 3);

  // HTTP 400 client error (no retry).
  let calls400 = 0;
  await assert.rejects(
    () => fetchRepo("octo/bad", {
      token: null,
      maxRetries: 2,
      fetchImpl: async () => {
        calls400 += 1;
        return { ok: false, status: 400, headers: new Headers(), json: async () => ({}) };
      },
    }),
    (e) => e instanceof GitHubApiError && e.code === "HTTP_ERROR"
  );
  assert.equal(calls400, 3);

  // HTTP 429 with X-RateLimit-Remaining: 0 must not retry.
  let calls429 = 0;
  await assert.rejects(
    () => fetchRepo("octo/rl429", {
      token: null,
      maxRetries: 2,
      fetchImpl: async () => {
        calls429 += 1;
        return {
          ok: false,
          status: 429,
          headers: new Headers({ "x-ratelimit-remaining": "0", "retry-after": "5" }),
          json: async () => ({}),
        };
      },
    }),
    (e) => e instanceof GitHubApiError && e.code === "RATE_LIMITED"
  );
  assert.equal(calls429, 3);

  // Malformed JSON response -> INVALID_RESPONSE.
  await assert.rejects(
    () => fetchRepo("octo/syntax", {
      token: null,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          throw new SyntaxError("bad json");
        },
      }),
    }),
    (e) => e instanceof GitHubApiError && e.code === "INVALID_RESPONSE"
  );

  // HTTP-date Retry-After + since object form.
  const slept = [];
  let issueAttempt = 0;
  const futureDate = new Date(Date.now() + 1000).toUTCString();
  const seen = [];
  await fetchRepo("octo/date-rl", {
    token: null,
    maxRetries: 1,
    since: { issues: "2026-12-01T00:00:00Z", pulls: null, commits: "2026-12-05T00:00:00Z" },
    sleep: async (ms) => slept.push(ms),
    fetchImpl: async (url) => {
      seen.push(url);
      if (url.includes("/issues?")) {
        issueAttempt += 1;
        if (issueAttempt === 1) {
          return {
            ok: false,
            status: 429,
            headers: new Headers({ "retry-after": futureDate, "x-ratelimit-remaining": "5" }),
            json: async () => ({}),
          };
        }
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    },
  });
  assert.equal(slept.length, 1);
  assert.ok(slept[0] >= 0 && slept[0] <= 30_000);
  assert.ok(seen.some((u) => u.includes("/issues?") && u.includes("since=2026-12-01T00%3A00%3A00.000Z")));
  assert.ok(seen.some((u) => u.includes("/commits?") && u.includes("since=2026-12-05T00%3A00%3A00.000Z")));
});

test("hardening: omega backup recovery without primary, corrupt without backup, and invalid pass dirs", async (t) => {
  if (!omegaAvailable) {
    t.skip("@future-agi/omega-core is not installed");
    return;
  }
  const base = await mkdtemp(join(tmpdir(), "pw-hard-omega-"));
  try {
    assert.throws(() => saveCheckpoint(base, "r1", null, null), /invalid checkpoint payload/);

    // Invalid pass directory names are ignored safely.
    await mkdir(join(base, "omega-pass-abc"), { recursive: true });
    await mkdir(join(base, "omega-pass-1"), { recursive: true });
    const cp = { superstep: 0, phase: "after_superstep", completedNodeIds: [], nextNodeIds: ["mine"] };

    // Missing primary with valid .bak recovers cleanly.
    const onlyBakDir = join(base, "only-bak");
    await mkdir(onlyBakDir, { recursive: true });
    await writeFile(
      join(onlyBakDir, "checkpoint.json.bak"),
      JSON.stringify({ version: 1, input: { repo: null, dryRun: true }, checkpoint: cp })
    );
    const bakInspect = inspectCheckpoint(onlyBakDir);
    assert.equal(bakInspect.ok, true);
    assert.equal(bakInspect.recoveredFromBackup, true);

    // Corrupt primary with no .bak triggers fresh start cleanly.
    const corruptDir = join(base, "corrupt");
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, "checkpoint.json"), "{broken");
    const logs = [];
    const freshAfterCorrupt = await runOmegaPass({
      repo: null,
      dryRun: true,
      checkpointDir: corruptDir,
      log: (m) => logs.push(m),
    });
    assert.equal(freshAfterCorrupt.status, "succeeded");
    assert.equal(freshAfterCorrupt.resumed, false);
    assert.ok(logs.some((l) => l.includes("is unusable")));

    // Bad version dir surfaced in discoverCheckpoints.invalid.
    const badVer = join(base, "omega-pass-9");
    await mkdir(badVer, { recursive: true });
    await writeFile(join(badVer, "checkpoint.json"), JSON.stringify({ version: -1, checkpoint: cp }));
    const disc = discoverCheckpoints(base, { repo: null, dryRun: true });
    assert.equal(disc.invalid.length, 1);

    // safe_fixes failure path sanitizes secret tokens.
    const savedTok = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "ghp_omega_secret_987654";
    try {
      const fixRes = await tools.safe_fixes({
        ok: true,
        content: {
          dryRun: false,
          repoRoot: join(base, "missing-repo"),
          checked: [{
            id: "p1",
            kind: "docs",
            status: "broken",
            confidence: 0.9,
            text: "Update README",
            evidence: [{ type: "commit", title: "partial" }],
          }],
        },
      });
      assert.equal(fixRes.fixes.length, 0);
      assert.equal(fixRes.failures.length, 1);
      assert.equal(fixRes.failures[0].includes("ghp_omega_secret_987654"), false);
    } finally {
      if (savedTok === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = savedTok;
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("hardening: promises, verifier file evidence, state guards, report bad URL, and runner verbose/invalid cp", async () => {
  assert.equal(normalizeTimestamp(Infinity), null);
  assert.equal(normalizeTimestamp(NaN), null);
  assert.deepEqual(extractDeadline("Finish by Dec 25"), { deadlineText: "by Dec 25", deadlineAt: null });

  assert.equal(getRepoFetchState(null, "o/r"), null);
  const st = { done: {} };
  assert.equal(recordRepoFetchSuccess(st, "o/r", null), st);
  assert.equal(recordRepoFetchSuccess(null, "o/r", { fetchedAt: "2026-12-01T00:00:00Z" }), null);

  const fileKept = verify(
    { id: "1", kind: "docs", text: "Update README install steps", evidence: [] },
    [{ type: "file", title: "README install steps", completed: true }],
    { now: "2026-12-20T00:00:00Z" }
  );
  assert.equal(fileKept.status, "kept");

  const report = morningReport(
    [{ id: "r1", kind: "docs", status: "pending", text: "Test", sourceUrl: "http://[invalid", evidence: [{ type: "commit", title: "c", url: "http://[bad" }] }],
    { now: "2026-12-20T00:00:00Z" }
  );
  assert.equal(report.includes("http://[invalid"), false);

  // Runner logs warning for invalid discovered checkpoint and emits DEBUG with --verbose.
  const dir = await mkdtemp(join(tmpdir(), "pw-hard-run-"));
  await mkdir(join(dir, "examples"), { recursive: true });
  await copyFile(DEMO_FIXTURE, join(dir, "examples", "demo-repo.json"));
  await mkdir(join(dir, "runs", "omega-pass-5"), { recursive: true });
  await writeFile(join(dir, "runs", "omega-pass-5", "checkpoint.json"), "{bad json");
  const prev = process.cwd();
  process.chdir(dir);
  try {
    const res = await runCli(["--demo", "--omega", "--verbose", "--report", "runs/custom-report.md"]);
    assert.equal(res.exitCode, 0);
    const log = await readFile(join(dir, res.logPath), "utf8");
    assert.match(log, /\[WARN\] ignoring invalid checkpoint/);
    assert.match(log, /\[DEBUG\] omega config pass=1/);
    const customReport = await readFile(join(dir, "runs", "custom-report.md"), "utf8");
    assert.match(customReport, /## Executive Summary/);
  } finally {
    process.chdir(prev);
    await rm(dir, { recursive: true, force: true });
  }
});
