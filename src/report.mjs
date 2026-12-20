// Morning report agent: honest handover, wins and failures.
export function morningReport(promises, meta = {}) {
  const by = (s) => promises.filter((p) => p.status === s);
  const line = (p) => `- [${p.kind}] ${p.text}${p.sourceUrl ? ` (${p.sourceUrl})` : ""}` +
    (p.evidence?.length ? `\n  evidence: ${p.evidence.map((e) => e.title).join("; ")}` : "");
  const section = (title, list) => `## ${title} (${list.length})\n${list.length ? list.map(line).join("\n") : "- none"}\n`;
  return [
    `# PromiseWatch morning report`,
    `Run: ${meta.runId ?? "demo"}  Repo: ${meta.repo ?? "local demo"}  Finished: ${new Date().toISOString()}`,
    ``,
    `Promises checked: ${promises.length}. Kept: ${by("kept").length}. Broken: ${by("broken").length}. ` +
      `In progress: ${by("in-progress").length}. Still open: ${by("open").length}.`,
    ``,
    section("Kept", by("kept")),
    section("Broken, needs you", by("broken")),
    section("In progress", by("in-progress")),
    section("Still open", by("open")),
    `## What went wrong`,
    meta.failures?.length ? meta.failures.map((f) => `- ${f}`).join("\n") : "- Nothing crashed. Anything uncertain is listed above, not hidden.",
    ``,
  ].join("\n");
}
