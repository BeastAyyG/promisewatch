import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECKPOINT_VERSION,
  omegaAvailable,
  describeWorkflow,
  checkpointDirForPass,
  checkpointSaver,
  discoverCheckpoints,
  inspectCheckpoint,
  tools,
  runOmegaPass,
  loadCheckpoint,
  saveCheckpoint,
} from "../src/omega-workflow.mjs";

// Proves the Omega workflow really executes end to end on demo data:
// mine -> verify -> safe_fixes -> morning_report tool steps with Omega
// agent steps between them, checkpoint written to disk, and resume from a
// mid-run checkpoint (pull-the-plug) without repeating finished steps.
test("omega workflow executes end to end on demo data and writes a checkpoint", async (t) => {
  if (!omegaAvailable) {
    t.skip("@future-agi/omega-core is not installed");
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), "pw-omega-"));
  try {
  const logs = [];
  const result = await runOmegaPass({
    repo: null,
    dryRun: true,
    checkpointDir: dir,
    fresh: true,
    log: (msg) => logs.push(msg),
  });

  assert.equal(result.status, "succeeded");
  assert.equal(result.resumed, false);
  assert.deepEqual(result.counts, { mined: 4, kept: 1, broken: 0, inProgress: 1, open: 0 });
  assert.equal(result.fixes.length, 0);
  assert.match(result.report, /Kept \(1\)/);
  assert.match(result.report, /In progress \(1\)/);
  assert.match(result.report, /Pending \(2\)/);

  const stepIds = result.steps.map((s) => s.nodeId);
  for (const id of ["mine", "miner_agent", "verify", "verifier_agent", "safe_fixes", "fixer_agent", "morning_report", "reporter_agent"]) {
    assert.ok(stepIds.includes(id), `step ${id} ran`);
    assert.equal(result.steps.find((s) => s.nodeId === id).status, "succeeded");
  }
  const agentSteps = result.steps.filter((s) => s.kind === "agent");
  assert.equal(agentSteps.length, 4);

  // Checkpoint evidence on disk: finished phase, every step completed.
  const saved = loadCheckpoint(dir);
  assert.ok(saved, "checkpoint.json was written");
  assert.equal(saved.checkpoint.phase, "finished");
  for (const id of ["mine", "verify", "safe_fixes", "morning_report", "reporter_agent"]) {
    assert.ok(saved.checkpoint.completedNodeIds.includes(id), `checkpoint completed ${id}`);
  }
  const raw = await readFile(join(dir, "checkpoint.json"), "utf8");
  assert.ok(raw.length > 100);

  // Pull-the-plug: rewind to the checkpoint taken right after verify, then
  // run again. The pass must resume, skip mine and verify, and still finish
  // with the same counts.
  const mid = result.checkpoints.find(
    (c) => c.phase === "after_superstep" && c.completedNodeIds.includes("verify") && !c.completedNodeIds.includes("safe_fixes")
  );
  assert.ok(mid, "mid-run checkpoint exists");
  saveCheckpoint(dir, result.workflowRunId, mid, { repo: null, dryRun: true });
  const resumeLogs = [];
  const resumed = await runOmegaPass({
    repo: null,
    dryRun: true,
    checkpointDir: dir,
    log: (msg) => resumeLogs.push(msg),
  });
  assert.equal(resumed.status, "succeeded");
  assert.equal(resumed.resumed, true);
  assert.deepEqual(resumed.counts, result.counts);
  assert.ok(resumeLogs.some((l) => l.includes("omega resuming from checkpoint")));
  assert.ok(!resumeLogs.some((l) => l === "omega step started: mine"), "mine was not repeated after resume");
  assert.ok(!resumeLogs.some((l) => l === "omega step started: verify"), "verify was not repeated after resume");
  assert.ok(resumeLogs.some((l) => l === "omega step started: safe_fixes"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("omega helpers handle missing, non-checkpoint, finished, and mismatched-input checkpoints", async (t) => {
  if (!omegaAvailable) {
    t.skip("@future-agi/omega-core is not installed");
    return;
  }
  const desc = describeWorkflow();
  assert.equal(desc.id, "promisewatch-night");
  assert.equal(desc.steps.length, 10);
  assert.equal(desc.omegaAvailable, true);

  const dir = await mkdtemp(join(tmpdir(), "pw-omega-edge-"));
  assert.equal(loadCheckpoint(dir), null);

  const saver = checkpointSaver(dir, { repo: null, dryRun: true });
  saver({ kind: "workflow.step.started" });
  assert.equal(loadCheckpoint(dir), null);

  // Finished checkpoint starts a fresh pass rather than resuming.
  const first = await runOmegaPass({ repo: null, dryRun: true, checkpointDir: dir });
  assert.equal(first.resumed, false);
  const logsFinished = [];
  const second = await runOmegaPass({
    repo: null,
    dryRun: true,
    checkpointDir: dir,
    log: (m) => logsFinished.push(m),
  });
  assert.equal(second.resumed, false);
  assert.ok(logsFinished.some((l) => l.includes("is finished, starting a fresh pass")));

  // Mismatched input checkpoint also starts a fresh pass.
  const saved = loadCheckpoint(dir);
  saveCheckpoint(dir, saved.workflowRunId, saved.checkpoint, { repo: "other/repo", dryRun: true });
  const logsMismatch = [];
  const third = await runOmegaPass({
    repo: null,
    dryRun: true,
    checkpointDir: dir,
    log: (m) => logsMismatch.push(m),
  });
  assert.equal(third.resumed, false);
  assert.ok(logsMismatch.some((l) => l.includes("different input, starting a fresh run")));

  // mine_promises uses fetchRepo when repo is set.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    json: async () => (url.includes("/issues?") ? [] : []),
  });
  try {
    const mined = await tools.mine_promises({ content: { repo: "octo/empty", dryRun: true }, ok: true });
    assert.equal(mined.repo, "octo/empty");
    assert.deepEqual(mined.promises, []);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test("multi-pass discovery, backup recovery, corruption handling, secret stripping, and deduplication", async (t) => {
  if (!omegaAvailable) {
    t.skip("@future-agi/omega-core is not installed");
    return;
  }
  const baseDir = await mkdtemp(join(tmpdir(), "pw-omega-multi-"));
  try {
    // 1. Fresh pass 1 + pass 2 completed, pass 3 unfinished.
    const pass1 = await runOmegaPass({ repo: null, dryRun: true, pass: 1, checkpointDir: checkpointDirForPass(baseDir, 1) });
    assert.equal(pass1.status, "succeeded");
    const saved1 = loadCheckpoint(checkpointDirForPass(baseDir, 1));
    assert.equal(saved1.version, CHECKPOINT_VERSION);
    assert.equal(saved1.pass, 1);

    // Legacy v0 checkpoint (no version/pass/stepStates) in pass 2 must still be accepted.
    const pass2Dir = checkpointDirForPass(baseDir, 2);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(pass2Dir, { recursive: true });
    await writeFile(
      join(pass2Dir, "checkpoint.json"),
      JSON.stringify({
        workflowRunId: "legacy-run-2",
        input: { repo: null, dryRun: true },
        checkpoint: saved1.checkpoint,
      })
    );

    // Pass 3 unfinished checkpoint (after verify).
    const mid = pass1.checkpoints.find(
      (c) => c.phase === "after_superstep" && c.completedNodeIds.includes("verify") && !c.completedNodeIds.includes("safe_fixes")
    );
    const pass3Dir = checkpointDirForPass(baseDir, 3);
    saveCheckpoint(
      pass3Dir,
      "run-3",
      mid,
      { repo: null, dryRun: true, token: "ghp_never_store_in_checkpoint" },
      {
        pass: 3,
        stepStates: {
          mine: { status: "succeeded", attempts: 1 },
          verify: { status: "succeeded", attempts: 1 },
          safe_fixes: { status: "running", attempts: 1 }, // simulates crash mid-step
        },
      }
    );

    // Verify secret stripping and running -> interrupted normalization.
    const rawPass3 = await readFile(join(pass3Dir, "checkpoint.json"), "utf8");
    assert.equal(rawPass3.includes("ghp_never_store_in_checkpoint"), false);
    const loadedPass3 = loadCheckpoint(pass3Dir);
    assert.equal(loadedPass3.stepStates.safe_fixes.status, "interrupted");

    // Pass 4 for a DIFFERENT repo must NOT collide with demo discovery.
    saveCheckpoint(checkpointDirForPass(baseDir, 4), "run-4-other", mid, { repo: "other/repo", dryRun: true }, { pass: 4 });

    // Discover should pick pass 3 (latest unfinished for repo=null), ignore pass 4 (other repo), and accept legacy pass 2.
    const discovered = discoverCheckpoints(baseDir, { repo: null, dryRun: true });
    assert.equal(discovered.all.length, 3);
    assert.equal(discovered.resumable.length, 1);
    assert.equal(discovered.resumable[0].pass, 3);
    assert.equal(discovered.latestCompletedPass, 2);
    assert.equal(discovered.nextPass, 3);

    // Redundant identical save skips rewrite without creating unnecessary .bak; changed save creates .bak.
    const changed = { ...mid, superstep: mid.superstep + 1 };
    saveCheckpoint(pass3Dir, "run-3", mid, { repo: null, dryRun: true }, { pass: 3 });
    saveCheckpoint(pass3Dir, "run-3", changed, { repo: null, dryRun: true }, { pass: 3 });

    // Corrupt primary checkpoint.json and confirm automatic recovery from .bak.
    await writeFile(join(pass3Dir, "checkpoint.json"), "{truncated json");
    const recovered = inspectCheckpoint(pass3Dir);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.recoveredFromBackup, true);

    // Unsupported future version is rejected clearly (not silently accepted).
    const badVerDir = join(baseDir, "omega-pass-5");
    await mkdir(badVerDir, { recursive: true });
    await writeFile(
      join(badVerDir, "checkpoint.json"),
      JSON.stringify({ version: 99, input: { repo: null, dryRun: true }, checkpoint: mid })
    );
    const badInspect = inspectCheckpoint(badVerDir);
    assert.equal(badInspect.ok, false);
    assert.match(badInspect.reason, /unsupported checkpoint version 99/);

    const afterBad = discoverCheckpoints(baseDir, { repo: null, dryRun: true });
    assert.equal(afterBad.invalid.length, 1);
    assert.equal(afterBad.invalid[0].pass, 5);

    // stepStates tracks failed -> retry -> succeeded transitions without exposing secrets.
    const stateDir = join(baseDir, "events-test");
    const saver = checkpointSaver(stateDir, { repo: null, dryRun: true }, { pass: 1 });
    saver({ kind: "workflow.step.started", nodeId: "mine" });
    saver({ kind: "workflow.step.failed", nodeId: "mine", error: new Error("timeout") });
    saver({ kind: "workflow.step.started", nodeId: "mine" });
    saver({ kind: "workflow.step.finished", nodeId: "mine" });
    saver({ kind: "workflow.checkpointed", workflowRunId: "evt-1", checkpoint: { ...mid, completedNodeIds: ["mine"] } });
    const evtLoaded = loadCheckpoint(stateDir);
    assert.equal(evtLoaded.stepStates.mine.status, "succeeded");
    assert.equal(evtLoaded.stepStates.mine.attempts, 2);

    // Deduplication in verify_promises and morning_report prevents duplicates on resume/rerun.
    const dupPromise = { id: "p-1", kind: "docs", text: "Update README guide", evidence: [] };
    const dupEv = { type: "commit", title: "docs: update README", url: "https://example.invalid/c/1", date: "2026-12-01T00:00:00Z" };
    const verified = await tools.verify_promises({ content: { promises: [dupPromise, dupPromise], evidence: [dupEv, dupEv] }, ok: true });
    assert.equal(verified.checked.length, 1);

    // Incremental fetch metadata flows through mine_promises when repo is provided.
    const originalFetch = globalThis.fetch;
    const seenUrls = [];
    globalThis.fetch = async (url) => {
      seenUrls.push(url);
      return { ok: true, status: 200, headers: new Headers(), json: async () => [] };
    };
    try {
      const mined = await tools.mine_promises({
        content: { repo: "octo/inc", dryRun: true, since: "2026-12-10T00:00:00.000Z" },
        ok: true,
      });
      assert.ok(seenUrls.some((u) => u.includes("/issues?") && u.includes("since=2026-12-10T00%3A00%3A00.000Z")));
      assert.equal(mined.fetchedMeta.incremental, true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await rm(baseDir, { recursive: true, force: true });
  }
});
