// Verifier agent: checks a promise against evidence (commits, merged PRs, files).
const STOP = new Set("the a an and or to of in on for with will shall must need have this that it is be by before until add fix update write".split(" "));

export function keywords(text) {
  return [...new Set(text.toLowerCase().replace(/[^a-z0-9\s-]/g, " ").split(/\s+/))]
    .filter((w) => w.length > 3 && !STOP.has(w));
}

export function verify(promise, evidence) {
  // evidence: [{ type: "commit"|"pr"|"file", title, url, merged?, date? }]
  const words = keywords(promise.text);
  const hits = [];
  for (const ev of evidence) {
    const hay = (ev.title ?? "").toLowerCase();
    const matched = words.filter((w) => hay.includes(w));
    if (matched.length >= Math.min(2, words.length) && matched.length > 0) {
      hits.push({ ...ev, matched });
    }
  }
  const merged = hits.filter((h) => h.type !== "pr" || h.merged);
  let status = "broken";
  if (merged.length > 0) status = "kept";
  else if (hits.length > 0) status = "in-progress";
  else if (promise.promisedAt && Date.now() - Date.parse(promise.promisedAt) < 7 * 864e5) status = "open";
  return { ...promise, status, evidence: hits };
}

export function isSafeToAutoFix(promise) {
  // Only low-risk chores go to Tirion unattended. Everything else is reported.
  return ["docs", "quality", "todo"].includes(promise.kind) && promise.status === "broken";
}
