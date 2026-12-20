import { test } from "node:test";
import assert from "node:assert/strict";
import { extractPromises, classify, dedupe } from "../src/promises.mjs";
import { verify, isSafeToAutoFix } from "../src/verifier.mjs";
import { morningReport } from "../src/report.mjs";
import { loadState, saveState, step } from "../src/state.mjs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("miner extracts and classifies promise statements", () => {
  const found = extractPromises({
    id: "issue-1", title: "Plan",
    body: "I will update the README by Friday.\nJust a normal sentence here.\nTODO: fix flaky login test",
    updatedAt: "2026-11-01T00:00:00Z",
  });
  assert.equal(found.length, 2);
  assert.equal(classify("We need to add tests for the parser"), "quality");
});

test("verifier marks kept, broken and safe fixes", () => {
  const p = { id: "1", kind: "docs", text: "I will update the README install steps", promisedAt: "2026-11-01T00:00:00Z", evidence: [] };
  const kept = verify(p, [{ type: "commit", title: "docs: update README install steps" }]);
  assert.equal(kept.status, "kept");
  const broken = verify(p, []);
  assert.equal(broken.status, "broken");
  assert.equal(isSafeToAutoFix(broken), true);
  assert.equal(isSafeToAutoFix({ ...broken, kind: "deadline" }), false);
});

test("dedupe and morning report", () => {
  const list = dedupe([{ text: "Will fix it" }, { text: "will  fix it" }]);
  assert.equal(list.length, 1);
  const report = morningReport([{ kind: "docs", text: "x", status: "kept", evidence: [] }], {});
  assert.match(report, /Kept \(1\)/);
});

test("checkpoint resume skips finished steps (pull-the-plug)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-"));
  const path = join(dir, "state.json");
  const state = await loadState(path);
  let runs = 0;
  const log = () => {};
  await step(state, path, "mine", async () => { runs += 1; return [1]; }, log);
  const reloaded = await loadState(path); // simulate restart after crash
  const result = await step(reloaded, path, "mine", async () => { runs += 1; return [2]; }, log);
  assert.equal(runs, 1);
  assert.deepEqual(result, [1]);
  await saveState(path, reloaded);
});
