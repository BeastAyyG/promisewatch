import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractPromises,
  extractDeadline,
  createPromiseId,
  normalizeTimestamp,
  classify,
  dedupe,
} from "../src/promises.mjs";
import { verify, isSafeToAutoFix, keywords } from "../src/verifier.mjs";
import { morningReport } from "../src/report.mjs";
import { loadState, saveState, step } from "../src/state.mjs";
import { tirionPrompt } from "../src/fixer.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REF_NOW = "2026-12-20T00:00:00.000Z";

test("miner extracts and classifies promise statements with stable IDs and metadata", () => {
  const source = {
    id: "issue-1",
    type: "issue",
    title: "We need to add tests for the parser before 2026-12-30",
    body: [
      "I will update the README by 2026-12-25.",
      "Just a normal sentence here.",
      "TODO: fix flaky login test",
    ].join("\n"),
    url: "https://example.invalid/issues/1",
    author: "alice",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-05T00:00:00Z",
  };
  const found = extractPromises(source);
  assert.equal(found.length, 3);
  assert.equal(found[0].sourceType, "issue");
  assert.equal(found[0].sourceId, "issue-1");
  assert.equal(found[0].author, "alice");
  assert.equal(found[0].createdAt, "2026-12-01T00:00:00.000Z");
  assert.equal(found[0].updatedAt, "2026-12-05T00:00:00.000Z");
  assert.equal(found[0].deadlineAt, "2026-12-30");
  assert.equal(found[1].deadlineText, "by 2026-12-25");
  assert.equal(found[1].deadlineAt, "2026-12-25");
  assert.equal(found[2].id, createPromiseId("issue-1", "TODO: fix flaky login test"));
  assert.equal(classify("We need to add tests for the parser"), "quality");

  // Reordering the body must not change a promise's stable ID.
  const reordered = extractPromises({
    ...source,
    body: "TODO: fix flaky login test\n\nI will update the README by 2026-12-25.",
  });
  assert.equal(reordered.find((p) => p.text === "TODO: fix flaky login test").id, found[2].id);
});

test("miner handles multiline statements, Markdown lists, quotes, code blocks, and false positives", () => {
  const found = extractPromises({
    id: "pr-12",
    title: "Cleanup plan",
    body: [
      "- I will update the README",
      "  install steps by Jan 5, 2027.",
      "- [ ] Add integration tests for auth",
      "- [x] Add unit tests for parser",
      "> I will rewrite the entire backend by Friday",
      "```js",
      "// TODO: ignore comments inside code blocks",
      "I will deploy this tomorrow",
      "```",
      "<!-- TODO: ignore HTML comments -->",
      "Maybe we could update the docs later?",
      "If we have time, we might upgrade Node to 24.",
      "Already updated the README last week.",
      "We fixed the flaky login test.",
      "I will not upgrade Python this release.",
    ].join("\n"),
    updatedAt: "2026-12-01T00:00:00Z",
  });

  assert.equal(found.length, 2);
  assert.equal(found[0].sourceType, "pr");
  assert.equal(found[0].text, "I will update the README install steps by Jan 5, 2027.");
  assert.equal(found[0].deadlineText, "by Jan 5, 2027");
  assert.equal(found[0].deadlineAt, "2027-01-05");
  assert.equal(found[1].text, "Add integration tests for auth");
  assert.equal(found[1].kind, "quality");
});

test("deadline extraction handles malformed, relative, and partial dates", () => {
  assert.deepEqual(extractDeadline("Ship by 2026-02-30"), {
    deadlineText: "by 2026-02-30",
    deadlineAt: null,
  });
  assert.deepEqual(extractDeadline("Finish before Dec 25", { referenceDate: "2026-12-01T00:00:00Z" }), {
    deadlineText: "before Dec 25",
    deadlineAt: "2026-12-25",
  });
  assert.deepEqual(extractDeadline("Finish before 5 Jan 2027"), {
    deadlineText: "before 5 Jan 2027",
    deadlineAt: "2027-01-05",
  });
  assert.deepEqual(extractDeadline("Update docs by Friday"), {
    deadlineText: "by Friday",
    deadlineAt: null,
  });
  assert.equal(normalizeTimestamp("not-a-date"), null);
  assert.equal(normalizeTimestamp("2026-02-30T12:00:00Z"), null);
  assert.equal(normalizeTimestamp(undefined), null);
  assert.equal(normalizeTimestamp(1766188800000), "2025-12-20T00:00:00.000Z");
});

test("promises edge cases cover filtering, duplicate IDs in same source, and all categories", () => {
  assert.equal(classify("Nothing promised here."), null);
  assert.equal(classify("Upgrade dependency version to 2.0"), "dependency");
  assert.equal(classify("Please review this pull request soon"), "review");
  assert.equal(classify("TODO: clean up old config key"), "todo");
  assert.equal(classify("We plan to ship the new CLI"), "delivery");
  assert.equal(classify("Update the README instructions"), "docs");
  assert.equal(classify("We need to ship it by Monday"), "deadline");

  assert.deepEqual(extractPromises(null), []);
  assert.deepEqual(extractPromises({ id: "issue-2" }), []);

  const filtered = extractPromises({
    id: "issue-3",
    title: "ok",
    body: `short\n${"x".repeat(281)}\nTODO: real item worth tracking`,
  });
  assert.equal(filtered.length, 1);
  assert.match(filtered[0].id, /^issue-3:[0-9a-f]{12}$/);

  const dupSameSource = extractPromises({
    id: "issue-4",
    body: "TODO: clean up old config key\n\nTODO: clean up old config key",
  });
  assert.equal(dupSameSource.length, 2);
  assert.notEqual(dupSameSource[0].id, dupSameSource[1].id);
});

test("dedupe merges identical promises across sources without collapsing distinct ones", () => {
  const simple = dedupe([{ text: "Will fix it" }, { text: "will  fix it" }]);
  assert.equal(simple.length, 1);

  const distinct = dedupe([
    { id: "1", kind: "docs", text: "Update README install steps", sourceId: "issue-1", deadlineAt: "2026-12-20" },
    { id: "2", kind: "docs", text: "Update README usage steps", sourceId: "issue-2", deadlineAt: "2026-12-20" },
    { id: "3", kind: "dependency", text: "Upgrade Node to 22", sourceId: "issue-3" },
    { id: "4", kind: "dependency", text: "Upgrade Node to 24", sourceId: "issue-4" },
  ]);
  assert.equal(distinct.length, 4);

  const crossSource = dedupe([
    { id: "a", kind: "docs", text: "Update README install steps", sourceId: "issue-1" },
    { id: "b", kind: "docs", text: "update readme install steps", sourceId: "pr-9" },
  ]);
  assert.equal(crossSource.length, 1);
  assert.deepEqual(crossSource[0].alsoIn, ["pr-9"]);
});

test("verifier: merged PR fulfills promise, body-only mention and open PR stay in-progress", () => {
  const p = {
    id: "issue-10:abc",
    sourceId: "issue-10",
    kind: "docs",
    text: "I will update the README install steps",
    promisedAt: "2026-12-01T00:00:00Z",
    evidence: [],
  };

  const kept = verify(
    p,
    [{ type: "pr", title: "Updated README install steps", merged: true, files: ["README.md"], date: "2026-12-05T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(kept.status, "kept");
  assert.ok(kept.confidence > 0.7 && kept.confidence <= 1);
  assert.equal(kept.evidence[0].completionState, "merged");
  assert.match(kept.reason, /Merged PR/);

  const openPr = verify(
    p,
    [{ type: "pr", title: "Update README install steps", merged: false, date: "2026-12-05T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(openPr.status, "in-progress");
  assert.equal(openPr.evidence[0].completionState, "open");

  const bodyOnly = verify(
    p,
    [{ type: "pr", title: "Refactor CLI output formatting", body: "Also mentions README install steps later", merged: true }],
    { now: REF_NOW }
  );
  assert.equal(bodyOnly.status, "in-progress");
  assert.equal(bodyOnly.evidence[0].relationship, "body_mention_only");
});

test("verifier: bare commit title, unrelated commit, and docs-only mismatch cannot mark kept", () => {
  const feature = {
    id: "issue-11:def",
    sourceId: "issue-11",
    kind: "quality",
    text: "Add retry timeout tests for auth client",
    evidence: [],
  };

  const bareCommit = verify(
    feature,
    [{ type: "commit", title: "Add retry timeout tests for auth client", date: "2026-12-10T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(bareCommit.status, "in-progress");

  const completedCommit = verify(
    feature,
    [{ type: "commit", title: "Implement auth retry timeout tests (closes #11)", date: "2026-12-10T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(completedCommit.status, "kept");

  const docsOnly = verify(
    feature,
    [{ type: "commit", title: "docs: document retry timeout tests for auth client", files: ["README.md"] }],
    { now: REF_NOW }
  );
  assert.equal(docsOnly.status, "pending");
  assert.equal(docsOnly.ignoredEvidence.length, 1);
  assert.match(docsOnly.ignoredEvidence[0].reason, /Docs-only/);

  const unrelated = verify(
    { id: "issue-12:xyz", kind: "delivery", text: "Fix rest endpoint latency", evidence: [] },
    [{ type: "commit", title: "Add interesting latency notes", files: ["src/notes.mjs"] }],
    { now: REF_NOW }
  );
  assert.equal(unrelated.status, "pending");
  assert.equal(keywords("Fix rest endpoint latency").includes("rest"), true);
});

test("verifier: explicit deadlines drive pending, overdue, and broken; updatedAt never does", () => {
  const noDeadline = {
    id: "1",
    kind: "docs",
    text: "Update README setup guide",
    updatedAt: "2020-01-01T00:00:00Z",
    promisedAt: "2020-01-01T00:00:00Z",
    deadlineAt: null,
    evidence: [],
  };
  assert.equal(verify(noDeadline, [], { now: REF_NOW }).status, "pending");

  const future = { ...noDeadline, deadlineAt: "2026-12-28" };
  assert.equal(verify(future, [], { now: REF_NOW }).status, "pending");

  const overdue = { ...noDeadline, deadlineAt: "2026-12-17" };
  const overdueRes = verify(overdue, [], { now: REF_NOW });
  assert.equal(overdueRes.status, "overdue");
  assert.equal(isSafeToAutoFix(overdueRes), false); // no supporting evidence

  const broken = { ...noDeadline, deadlineAt: "2026-12-01" };
  const brokenRes = verify(broken, [], { now: REF_NOW });
  assert.equal(brokenRes.status, "broken");
  assert.equal(isSafeToAutoFix(brokenRes), false); // no supporting evidence
  const eligible = { ...brokenRes, evidence: [{ type: "pr", title: "Partial docs", merged: false }] };
  assert.equal(isSafeToAutoFix(eligible), true);
  assert.equal(isSafeToAutoFix({ ...eligible, kind: "deadline" }), false);

  // Missing evidence metadata and invalid input handled safely.
  const partialMeta = verify(noDeadline, [{ type: "pr" }, null, { title: undefined, date: "invalid" }], { now: REF_NOW });
  assert.equal(partialMeta.status, "pending");
  assert.equal(verify(null, [], { now: REF_NOW }).status, "pending");
});

test("morningReport renders all statuses, failures, missing sourceUrl, and tirionPrompt fallback", () => {
  const report = morningReport(
    [
      { kind: "docs", text: "p1", status: "in-progress", sourceUrl: null, confidence: 0.5, reason: "Open PR", evidence: [] },
      { kind: "todo", text: "p2", status: "open", sourceUrl: "https://example.invalid/2", evidence: [] },
      { kind: "docs", text: "p3", status: "overdue", deadlineAt: "2026-12-17", sourceUrl: null, evidence: [] },
      { kind: "quality", text: "p4", status: "broken", deadlineText: "by 2026-12-01", sourceUrl: null, evidence: [] },
      { kind: "docs", text: "p5", status: "kept", sourceUrl: null, evidence: [{ title: "PR #5" }] },
    ],
    { runId: "r1", repo: "octo/repo", now: REF_NOW, failures: ["rate limited"] }
  );
  assert.match(report, /Run: r1/);
  assert.match(report, /Finished: 2026-12-20T00:00:00.000Z/);
  assert.match(report, /Kept \(1\)/);
  assert.match(report, /Overdue \(1\)/);
  assert.match(report, /Broken, needs you \(1\)/);
  assert.match(report, /In progress \(1\)/);
  assert.match(report, /Pending \(1\)/);
  assert.match(report, /- rate limited/);

  const prompt = tirionPrompt({ text: "Update README" });
  assert.match(prompt, /Source: local/);
});

test("checkpoint resume skips finished steps (pull-the-plug)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-"));
  try {
    const path = join(dir, "state.json");
    const state = await loadState(path);
    let runs = 0;
    const log = () => {};
    await step(state, path, "mine", async () => { runs += 1; return [1]; }, log);
    const reloaded = await loadState(path);
    const result = await step(reloaded, path, "mine", async () => { runs += 1; return [2]; }, log);
    assert.equal(runs, 1);
    assert.deepEqual(result, [1]);
    await saveState(path, reloaded);
    const voidResult = await step(reloaded, path, "noop", async () => undefined, log);
    assert.equal(voidResult, undefined);
    assert.equal(reloaded.done.noop, true);
    assert.equal(await step(reloaded, path, "noop", async () => false, log), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("regression: SUGGESTION_RE grouping respects start-anchor and word boundaries", () => {
  // Start-anchored suggestion alternatives are rejected.
  for (const s of [
    "Maybe update the docs",
    "Perhaps we will upgrade Node",
    "Suggestion: add tests",
    "Idea: write changelog",
    "Optional update the README",
    "We could update the README",
    "Should we add tests",
    "Consider updating docs",
  ]) {
    assert.equal(classify(s), null, `expected rejected suggestion: ${s}`);
  }

  // Unanchored suggestion alternatives match mid-sentence.
  for (const s of [
    "We might update the docs later",
    "We could upgrade Node soon",
    "It would be nice to add tests",
    "We will update docs if we have time",
    "This is just an idea to add tests",
  ]) {
    assert.equal(classify(s), null, `expected rejected mid-sentence suggestion: ${s}`);
  }

  // Start-anchored words appearing mid-sentence or as partial words must not reject real promises.
  assert.equal(classify("We will ship the idea by 2026-12-30"), "deadline");
  assert.equal(classify("We will fix the mighty parser bug by 2026-12-30"), "deadline");
  assert.equal(classify("We considered options and will add parser tests"), "delivery");
});

test("regression: TEST_FILE_RE grouping matches full test paths and rejects partial/boundary non-matches", () => {
  const docsPromise = {
    id: "issue-20:test",
    sourceId: "issue-20",
    kind: "docs",
    text: "Update README docs guide",
    evidence: [],
  };

  // Intended test-only paths must be ignored as test_only_mismatch on a docs promise.
  for (const file of [
    "test/foo.mjs",
    "tests/bar.js",
    "pkg/__tests__/baz.ts",
    "src/spec",
    "src/auth.test.mjs",
    "src/auth.spec.tsx",
    "src/auth.test.js",
  ]) {
    const res = verify(docsPromise, [{ type: "commit", title: "Update README docs guide", files: [file] }], { now: REF_NOW });
    assert.equal(res.ignoredEvidence.length, 1, `expected test_only_mismatch for ${file}`);
    assert.match(res.ignoredEvidence[0].reason, /Test-only/);
  }

  // Partial names and trailing extensions past $ must not match TEST_FILE_RE.
  for (const file of [
    "src/testing/auth.mjs",
    "src/contest.mjs",
    "src/auth.test.mjs.bak",
    "src/specialty/guide.mjs",
  ]) {
    const res = verify(docsPromise, [{ type: "commit", title: "Update README docs guide", files: [file] }], { now: REF_NOW });
    assert.equal(res.ignoredEvidence.length, 0, `expected non-test file not to match TEST_FILE_RE: ${file}`);
    assert.equal(res.status, "in-progress");
  }
});

test("regression: list item and heading parsing handles malformed and adversarial inputs linearly", () => {
  const normal = extractPromises({
    id: "issue-30",
    body: [
      "",
      "   *   [ ] Update the README guide",
      "12. Add parser coverage tests",
      "   ### Will upgrade Node to 22 by 2026-12-30",
      "",
      "####### Will ignore seven-hash heading",
      "",
      "-NoSpaceAfterBullet will update docs",
      "",
      "42.NoSpaceAfterNumber will add tests",
      "",
      "12.",
      "- ",
      "   ",
    ].join("\n"),
  });
  const texts = normal.map((p) => p.text);
  assert.ok(texts.includes("Update the README guide"));
  assert.ok(texts.includes("Add parser coverage tests"));
  assert.ok(texts.includes("Will upgrade Node to 22 by 2026-12-30"));
  // Seven hashes and missing-space bullets are kept as plain lines rather than misparsed as headings/list items.
  assert.ok(texts.some((t) => t.startsWith("#######")));
  assert.ok(texts.some((t) => t.startsWith("-NoSpaceAfterBullet")));
  assert.ok(texts.some((t) => t.startsWith("42.NoSpaceAfterNumber")));

  // Adversarial large inputs with repeated spaces, digits, and hashes must finish cleanly with no hang.
  const adversarialBody = [
    `${" ".repeat(20_000)}- ${" ".repeat(20_000)}Update the README docs`,
    `${"1".repeat(20_000)}.${" ".repeat(20_000)}Add parser tests`,
    `${" ".repeat(20_000)}###${" ".repeat(20_000)}Will ship docs by 2026-12-30`,
    "",
    `${"#".repeat(20_000)} not a heading`,
    "",
    `${"1".repeat(20_000)}x not a list item`,
    "",
    `${"-*+".repeat(5_000)}`,
  ].join("\n");
  const adv = extractPromises({ id: "issue-31", body: adversarialBody });
  assert.deepEqual(
    adv.map((p) => p.text),
    ["Update the README docs", "Add parser tests", "Will ship docs by 2026-12-30"]
  );
});

test("regression: trailing sourceId digit extraction handles large adversarial inputs and fallbacks", () => {
  const promise = {
    id: "adv-1",
    kind: "quality",
    text: "Add retry timeout tests",
    sourceId: `${"9".repeat(50_000)}a`,
    sourceUrl: "https://example.invalid/issues/77",
    evidence: [],
  };

  // Must not backtrack quadratically on 50k digits ending in non-digit, and must fall back to sourceUrl #77.
  const matchedViaFallback = verify(
    promise,
    [{ type: "commit", title: "Implement changes (closes #77)", date: "2026-12-10T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(matchedViaFallback.status, "kept");
  assert.equal(matchedViaFallback.evidence[0].relationship, "direct_reference");

  // Direct numeric suffix without URL fallback.
  const matchedViaId = verify(
    { ...promise, sourceId: "issue-88", sourceUrl: null },
    [{ type: "commit", title: "Done (fixes #88)", date: "2026-12-10T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(matchedViaId.status, "kept");
  assert.equal(matchedViaId.evidence[0].relationship, "direct_reference");

  // Empty sourceId and missing URL produce no false closing-ref match.
  const noMatch = verify(
    { ...promise, sourceId: "", sourceUrl: null },
    [{ type: "commit", title: "Done (fixes #88)", date: "2026-12-10T00:00:00Z" }],
    { now: REF_NOW }
  );
  assert.equal(noMatch.status, "pending");
});
