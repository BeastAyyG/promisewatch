import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  omegaAvailable,
  describeWorkflow,
  checkpointSaver,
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
  assert.deepEqual(result.counts, { mined: 4, kept: 2, broken: 2, inProgress: 0, open: 0 });
  assert.equal(result.fixes.length, 1);
  assert.equal(result.fixes[0].dryRun, true);
  assert.match(result.report, /Kept \(2\)/);
  assert.match(result.report, /Broken, needs you \(2\)/);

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
    json: async () => (url.includes("/issues?") ? [] : []),
  });
  try {
    const mined = await tools.mine_promises({ content: { repo: "octo/empty", dryRun: true }, ok: true });
    assert.equal(mined.repo, "octo/empty");
    assert.deepEqual(mined.promises, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
