import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  EXIT_CODES,
  CliUsageError,
  classifyExitCode,
  formatHelp,
  getPackageVersion,
  loadRuntimeConfig,
  parseStructuredArgs,
} from "../src/config.mjs";
import {
  omegaAvailable,
  runOmegaPass,
  saveCheckpoint,
} from "../src/omega-workflow.mjs";
import { runCli } from "../src/runner.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = process.cwd();
const RUNNER_PATH = resolve(REPO_ROOT, "src", "runner.mjs");
const DEMO_FIXTURE = resolve(REPO_ROOT, "examples", "demo-repo.json");

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "pw-cli-"));
  await mkdir(join(dir, "examples"), { recursive: true });
  await copyFile(DEMO_FIXTURE, join(dir, "examples", "demo-repo.json"));
  return dir;
}

async function withCwd(dir, fn) {
  const prev = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(prev);
  }
}

test("1-2. CLI --help and --version match package.json via subprocess", async () => {
  const pkg = JSON.parse(await readFile(resolve(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(getPackageVersion(), pkg.version);

  const helpRes = await execFileAsync(process.execPath, [RUNNER_PATH, "--help"]);
  assert.match(helpRes.stdout, /Usage:/);
  assert.match(helpRes.stdout, /--max-passes/);
  assert.equal(formatHelp().includes(pkg.version), true);

  const verRes = await execFileAsync(process.execPath, [RUNNER_PATH, "--version"]);
  assert.equal(verRes.stdout.trim(), pkg.version);
});

test("3-7. structured argument parsing, validation, conflicts, and env config", () => {
  const parsed = parseStructuredArgs([
    "--repo=octo/demo",
    "--max-passes=2",
    "--timeout-ms", "5000",
    "--max-retries", "3",
    "--per-page=50",
    "--max-pages", "5",
    "--no-incremental",
    "--report=runs/out.md",
    "--verbose",
  ]);
  const cfg = loadRuntimeConfig(parsed, {
    PROMISEWATCH_TIMEOUT_MS: "9000",
    PROMISEWATCH_MAX_RETRIES: "4",
  });
  assert.equal(cfg.repo, "octo/demo");
  assert.equal(cfg.maxPasses, 2);
  assert.equal(cfg.timeoutMs, 5000); // CLI overrides env
  assert.equal(cfg.maxRetries, 3);
  assert.equal(cfg.perPage, 50);
  assert.equal(cfg.maxPages, 5);
  assert.equal(cfg.incremental, false);
  assert.equal(cfg.reportPath, "runs/out.md");
  assert.equal(cfg.verbose, true);

  // Env defaults used when CLI flags omitted.
  const envCfg = loadRuntimeConfig(parseStructuredArgs(["--demo"]), {
    PROMISEWATCH_TIMEOUT_MS: "4500",
    PROMISEWATCH_MAX_RETRIES: "1",
  });
  assert.equal(envCfg.timeoutMs, 4500);
  assert.equal(envCfg.maxRetries, 1);

  // Invalid numeric values.
  for (const bad of [
    ["--hours", "-1"],
    ["--max-passes", "0"],
    ["--per-page", "101"],
    ["--timeout-ms", "abc"],
    ["--max-retries", "-2"],
    ["--since", "not-a-date"],
  ]) {
    assert.throws(() => loadRuntimeConfig(parseStructuredArgs(bad)), CliUsageError);
  }

  // Conflicting flags.
  assert.throws(() => loadRuntimeConfig(parseStructuredArgs(["--omega", "--no-omega"])), CliUsageError);
  assert.throws(() => loadRuntimeConfig(parseStructuredArgs(["--dry-run", "--apply-fixes"])), CliUsageError);
  assert.throws(() => loadRuntimeConfig(parseStructuredArgs(["--demo", "--repo", "o/r"])), CliUsageError);

  // Unknown flags, missing values, positional args, and boolean values.
  assert.throws(() => parseStructuredArgs(["--unknown-flag"]), CliUsageError);
  assert.throws(() => parseStructuredArgs(["--repo"]), CliUsageError);
  assert.throws(() => parseStructuredArgs(["--repo", "--demo"]), CliUsageError);
  assert.throws(() => parseStructuredArgs(["extra-arg"]), CliUsageError);
  assert.throws(() => parseStructuredArgs(["--demo=yes"]), CliUsageError);

  // Invalid GITHUB_TOKEN rejected without leaking value.
  assert.throws(
    () => loadRuntimeConfig(parseStructuredArgs(["--demo"]), { GITHUB_TOKEN: "ghp_bad token" }),
    (e) => e instanceof CliUsageError && !e.message.includes("ghp_bad token")
  );
});

test("8-10. Omega runId propagates into morning report and is preserved across resume", async (t) => {
  if (!omegaAvailable) {
    t.skip("@future-agi/omega-core is not installed");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "pw-runid-"));
  try {
    const fresh = await runOmegaPass({ repo: null, dryRun: true, checkpointDir: dir, fresh: true });
    assert.equal(fresh.status, "succeeded");
    assert.match(fresh.runId, /^pw-[0-9a-f]{8}$/);
    assert.match(fresh.report, new RegExp(`Run: ${fresh.runId}`));
    assert.equal(fresh.report.includes("Run: demo"), false);

    // Rewind to mid-run checkpoint and confirm resume keeps the exact same runId.
    const mid = fresh.checkpoints.find(
      (c) => c.phase === "after_superstep" && c.completedNodeIds.includes("verify") && !c.completedNodeIds.includes("safe_fixes")
    );
    saveCheckpoint(dir, fresh.workflowRunId, mid, { repo: null, dryRun: true, runId: fresh.runId }, { pass: 1 });
    const resumed = await runOmegaPass({ repo: null, dryRun: true, checkpointDir: dir });
    assert.equal(resumed.resumed, true);
    assert.equal(resumed.runId, fresh.runId);
    assert.match(resumed.report, new RegExp(`Run: ${fresh.runId}`));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("11-16. graceful shutdown (SIGINT/SIGTERM), exit codes, and secret-free errors", async () => {
  assert.equal(classifyExitCode([]), EXIT_CODES.OK);
  assert.equal(classifyExitCode([{ code: "AUTH_FAILED" }]), EXIT_CODES.AUTH_FAILED);
  assert.equal(classifyExitCode([{ code: "NOT_FOUND" }]), EXIT_CODES.NOT_FOUND);
  assert.equal(classifyExitCode([{ code: "RATE_LIMITED" }]), EXIT_CODES.RATE_LIMITED);
  assert.equal(classifyExitCode([{ code: "INVALID_CONFIG" }]), EXIT_CODES.INVALID_ARGS);
  assert.equal(classifyExitCode([{ code: "SERVER_ERROR" }]), EXIT_CODES.FAILURE);
  assert.equal(classifyExitCode([], { interrupted: true }), EXIT_CODES.INTERRUPTED);

  const dir = await makeTempDir();
  try {
    // Invalid CLI args return INVALID_ARGS without throwing stack traces.
    const badRes = await withCwd(dir, () => runCli(["--max-passes", "0"]));
    assert.equal(badRes.exitCode, EXIT_CODES.INVALID_ARGS);

    // SIGINT during inter-pass sleep stops deterministically without waiting 30 min, cleans up listeners, and saves state.
    const sigintEmitter = new EventEmitter();
    const sleptIntervals = [];
    const res = await withCwd(dir, () =>
      runCli(["--demo", "--no-omega", "--max-passes", "3", "--hours", "1"], {
        signalTarget: sigintEmitter,
        sleepFn: async (ms) => {
          sleptIntervals.push(ms);
          sigintEmitter.emit("SIGINT", "SIGINT");
        },
      })
    );
    // Supervisor drift-compensates the 15-min interval by subtracting cycle 1's runtime.
    assert.equal(sleptIntervals.length, 1);
    assert.ok(sleptIntervals[0] > 15 * 60_000 - 5_000 && sleptIntervals[0] <= 15 * 60_000);
    assert.ok(res.journalPath && res.journalPath.endsWith(".jsonl"));
    assert.equal(res.exitCode, EXIT_CODES.INTERRUPTED);
    assert.equal(res.interrupted, true);
    assert.equal(res.passes, 1);
    assert.equal(sigintEmitter.listenerCount("SIGINT"), 0);
    assert.equal(sigintEmitter.listenerCount("SIGTERM"), 0);
    const savedState = JSON.parse(await readFile(join(dir, "runs", "state.json"), "utf8"));
    assert.ok(savedState.runId);

    // SIGTERM also triggers graceful shutdown and removes listeners.
    const sigtermEmitter = new EventEmitter();
    const termRes = await withCwd(dir, () =>
      runCli(["--demo", "--no-omega", "--max-passes", "3", "--hours", "1"], {
        signalTarget: sigtermEmitter,
        sleepFn: async () => {
          sigtermEmitter.emit("SIGTERM", "SIGTERM");
        },
      })
    );
    assert.equal(termRes.exitCode, EXIT_CODES.INTERRUPTED);
    assert.equal(termRes.interrupted, true);
    assert.equal(sigtermEmitter.listenerCount("SIGINT"), 0);
    assert.equal(sigtermEmitter.listenerCount("SIGTERM"), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Secret-free failure reporting with AUTH_FAILED exit code.
  const secretDir = await makeTempDir();
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "ghp_super_secret_cli_token_123456";
  globalThis.fetch = async () => ({
    ok: false,
    status: 401,
    headers: new Headers(),
    json: async () => ({}),
  });
  try {
    const authRes = await withCwd(secretDir, () =>
      runCli(["--repo", "octo/private", "--no-omega", "--max-retries", "0"])
    );
    assert.equal(authRes.exitCode, EXIT_CODES.AUTH_FAILED);
    const logContent = await readFile(join(secretDir, authRes.logPath), "utf8");
    assert.equal(logContent.includes("ghp_super_secret_cli_token_123456"), false);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = originalToken;
    await rm(secretDir, { recursive: true, force: true });
  }
});
