// Morning report agent: honest handover, wins and failures.
export function morningReport(promises, meta = {}) {
  const by = (s) => promises.filter((p) => p.status === s);
  const pendingList = promises.filter((p) => p.status === "pending" || p.status === "open");
  const line = (p) => {
    const deadline = p.deadlineAt ? ` [due ${p.deadlineAt}]` : (p.deadlineText ? ` [due "${p.deadlineText}"]` : "");
    const conf = typeof p.confidence === "number" ? ` [confidence ${p.confidence}]` : "";
    const reason = p.reason ? `\n  reason: ${p.reason}` : "";
    const evidence = p.evidence?.length ? `\n  evidence: ${p.evidence.map((e) => e.title).join("; ")}` : "";
    return `- [${p.kind}] ${p.text}${deadline}${conf}${p.sourceUrl ? ` (${p.sourceUrl})` : ""}${reason}${evidence}`;
  };
  const section = (title, list) => `## ${title} (${list.length})\n${list.length ? list.map(line).join("\n") : "- none"}\n`;
  const finished = meta.now ?? new Date().toISOString();
  return [
    `# PromiseWatch morning report`,
    `Run: ${meta.runId ?? "demo"}  Repo: ${meta.repo ?? "local demo"}  Finished: ${finished}`,
    ``,
    `Promises checked: ${promises.length}. Kept: ${by("kept").length}. Overdue: ${by("overdue").length}. ` +
      `Broken: ${by("broken").length}. In progress: ${by("in-progress").length}. Pending: ${pendingList.length}.`,
    ``,
    section("Kept", by("kept")),
    section("Overdue", by("overdue")),
    section("Broken, needs you", by("broken")),
    section("In progress", by("in-progress")),
    section("Pending", pendingList),
    `## What went wrong`,
    meta.failures?.length ? meta.failures.map((f) => `- ${f}`).join("\n") : "- Nothing crashed. Anything uncertain is listed above, not hidden.",
    ``,
  ].join("\n");
}
