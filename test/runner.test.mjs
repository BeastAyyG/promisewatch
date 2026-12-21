import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { parseArgs, runCli } from "../src/runner.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = process.cwd();
const DEMO_FIXTURE = resolve(REPO_ROOT, "examples", "demo-repo.json");
const RUNNER_PATH = resolve(REPO_ROOT, "src", "runner.mjs");

async function createTempWorkspace() {
  const dir = await mkdtemp(join(tmpdir(), "pw-runner-"));
  await mkdir(join(dir, "examples"), { recursive: true });
  await copyFile(DEMO_FIXTURE, join(dir, "examples", "demo-repo.json"));
  return dir;
}

async function withTempCwd(dir, fn) {
  const originalCwd = process.cwd();
  process.chdir(dir);
  try {
    return await fn();
  } finally {
    process.chdir(originalCwd);
  }
}

async function readOnlyLog(dir) {
  const runsDir = join(dir, "runs");
  const files = await readdir(runsDir);
  const logs = files.filter((f) => f.startsWith("night-shift-") && f.endsWith(".log")).sort();
  assert.ok(logs.length >= 1, "expected a night-shift log file");
  return readFile(join(runsDir, logs[logs.length - 1]), "utf8");
}

test("parseArgs parses boolean, value, and hyphenated CLI flags", () => {
  assert.deepEqual(parseArgs(["--demo", "--omega"]), { demo: true, omega: true });
  assert.deepEqual(
    parseArgs(["--repo", "owner/name", "--hours", "6", "--interval-min", "15", "--fresh"]),
    { repo: "owner/name", hours: "6", "interval-min": "15", fresh: true }
  );
  assert.deepEqual(parseArgs(["--demo", "--no-omega"]), { demo: true, "no-omega": true });
});

test("runCli executes Omega demo pass and plain fallback pass in isolated temp dirs", async () => {
  const omegaDir = await createTempWorkspace();
  try {
    await withTempCwd(omegaDir, async () => {
      await runCli(["--demo", "--omega", "--fresh"]);
    });
    const log = await readOnlyLog(omegaDir);
    assert.match(log, /engine=omega/);
    assert.match(log, /omega pass 1 succeeded/);
    assert.match(log, /morning report written to runs\/morning-report\.md/);
    const report = await readFile(join(omegaDir, "runs", "morning-report.md"), "utf8");
    assert.match(report, /Kept \(1\)/);
    assert.match(report, /In progress \(1\)/);
    assert.match(report, /Pending \(2\)/);
    const checkpoint = JSON.parse(await readFile(join(omegaDir, "runs", "checkpoint.json"), "utf8"));
    assert.equal(checkpoint.checkpoint.phase, "finished");
  } finally {
    await rm(omegaDir, { recursive: true, force: true });
  }

  const plainDir = await createTempWorkspace();
  try {
    await withTempCwd(plainDir, async () => {
      await runCli(["--demo", "--no-omega"]);
      await runCli(["--demo", "--no-omega"]);
    });
    const log = await readOnlyLog(plainDir);
    assert.match(log, /engine=plain-fallback/);
    assert.match(log, /skip pass-1:fetch \(already done before restart\)/);
    assert.match(log, /skip pass-1:mine \(already done before restart\)/);
    assert.match(log, /skip pass-1:verify \(already done before restart\)/);
    assert.match(log, /skip pass-1:fix \(already done before restart\)/);
    const state = JSON.parse(await readFile(join(plainDir, "runs", "state.json"), "utf8"));
    assert.ok(state.done["pass-1:verify"]);
  } finally {
    await rm(plainDir, { recursive: true, force: true });
  }
});

test("runCli handles --repo with mocked fetch and logs pass failure on fetch error", async () => {
  const dir = await createTempWorkspace();
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url) => ({
      ok: true,
      status: 200,
      json: async () => {
        if (url.includes("/issues?")) {
          return [{
            number: 7,
            title: "Docs task",
            body: "TODO: update README setup guide",
            html_url: "https://example.invalid/issues/7",
            user: { login: "dev" },
            updated_at: "2026-11-01T00:00:00Z",
          }];
        }
        if (url.includes("/pulls?")) return [];
        return [];
      },
    });
    await withTempCwd(dir, async () => {
      await runCli(["--repo", "octo/demo", "--no-omega", "--state", "runs/ok-state.json"]);
    });
    const report = await readFile(join(dir, "runs", "morning-report.md"), "utf8");
    assert.match(report, /Repo: octo\/demo/);
    assert.match(report, /Pending \(1\)/);

    globalThis.fetch = async () => ({ ok: false, status: 500, json: async () => ({}) });
    await withTempCwd(dir, async () => {
      await runCli(["--repo", "octo/broken", "--no-omega", "--state", "runs/fail-state.json"]);
    });
    const failLog = await readOnlyLog(dir);
    assert.match(failLog, /pass 1 failed: GitHub \/repos\/octo\/broken\/.+ -> 500/);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test("node src/runner.mjs runs identically as an isolated subprocess CLI", async () => {
  const dir = await createTempWorkspace();
  try {
    const { stdout } = await execFileAsync(process.execPath, [RUNNER_PATH, "--demo", "--omega"], {
      cwd: dir,
      timeout: 30_000,
    });
    assert.match(stdout, /night shift pass 1 starting \(repo=demo, engine=omega\)/);
    assert.match(stdout, /omega pass 1 succeeded/);
    assert.match(stdout, /night shift finished/);
    const report = await readFile(join(dir, "runs", "morning-report.md"), "utf8");
    assert.match(report, /Kept \(1\)/);
    assert.match(report, /In progress \(1\)/);
    assert.match(report, /Pending \(2\)/);
    const checkpoint = JSON.parse(await readFile(join(dir, "runs", "checkpoint.json"), "utf8"));
    assert.equal(checkpoint.checkpoint.phase, "finished");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
