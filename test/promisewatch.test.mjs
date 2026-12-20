import { test } from "node:test";
import assert from "node:assert/strict";
import { extractPromises, classify, dedupe } from "../src/promises.mjs";
import { verify, isSafeToAutoFix } from "../src/verifier.mjs";
import { morningReport } from "../src/report.mjs";
import { loadState, saveState, step } from "../src/state.mjs";
import { tirionPrompt } from "../src/fixer.mjs";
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
  const voidResult = await step(reloaded, path, "noop", async () => undefined, log);
  assert.equal(voidResult, undefined);
  assert.equal(reloaded.done.noop, true);
  assert.equal(await step(reloaded, path, "noop", async () => false, log), true);
});

test("promises edge cases cover filtering and remaining categories", () => {
  assert.equal(classify("Nothing promised here."), null);
  assert.equal(classify("Upgrade dependency version to 2.0"), "dependency");
  assert.equal(classify("Please review this pull request soon"), "review");
  assert.equal(classify("TODO: clean up old config key"), "todo");
  assert.equal(classify("We plan to ship the new CLI"), "delivery");
  assert.equal(classify("Update the README instructions"), "docs");
  assert.equal(classify("We need to ship it by Monday"), "deadline");

  const empty = extractPromises({ id: "issue-2" });
  assert.deepEqual(empty, []);
  const filtered = extractPromises({
    id: "issue-3",
    title: "ok",
    body: `short\n${"x".repeat(281)}\nTODO: real item worth tracking`,
  });
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, "issue-3:0");
});

test("verifier handles in-progress PRs, recent open promises, and missing titles", () => {
  const base = { id: "1", kind: "docs", text: "Update README setup guide", evidence: [] };
  const inProgress = verify(
    { ...base, promisedAt: "2026-11-01T00:00:00Z" },
    [
      { type: "pr", title: "update readme setup", merged: false },
      { type: "commit", title: undefined },
    ]
  );
  assert.equal(inProgress.status, "in-progress");
  assert.equal(inProgress.evidence.length, 1);

  const open = verify(
    { ...base, promisedAt: new Date().toISOString() },
    []
  );
  assert.equal(open.status, "open");

  const singleWord = verify(
    { id: "2", kind: "docs", text: "documentation", promisedAt: "2026-11-01T00:00:00Z", evidence: [] },
    [{ type: "commit", title: "add documentation" }]
  );
  assert.equal(singleWord.status, "kept");
});

test("morningReport renders failures, missing sourceUrl, and tirionPrompt fallback", () => {
  const report = morningReport(
    [
      { kind: "docs", text: "p1", status: "in-progress", sourceUrl: null, evidence: [] },
      { kind: "todo", text: "p2", status: "open", sourceUrl: "https://example.invalid/2", evidence: [] },
    ],
    { runId: "r1", repo: "octo/repo", failures: ["rate limited"] }
  );
  assert.match(report, /Run: r1/);
  assert.match(report, /In progress \(1\)/);
  assert.match(report, /Still open \(1\)/);
  assert.match(report, /- rate limited/);

  const prompt = tirionPrompt({ text: "Update README" });
  assert.match(prompt, /Source: local/);
});
