// Promise Miner + Classifier agents (deterministic core; LLM enrichment is optional).

const PATTERNS = [
  { kind: "deadline", re: /\b(will|shall|must|need to|have to)\b[^.\n]{0,80}\b(by|before|until)\b[^.\n]{0,40}/i },
  { kind: "delivery", re: /\b(will|shall|plan to|going to|promise to)\b[^.\n]{3,100}/i },
  { kind: "quality", re: /\b(add|write|fix|improve)\b[^.\n]{0,60}\b(tests?|coverage|lint|type ?checks?|ci|quality gate)\b[^.\n]{0,40}/i },
  { kind: "docs", re: /\b(update|write|fix|add)\b[^.\n]{0,60}\b(docs?|readme|documentation|changelog)\b[^.\n]{0,40}/i },
  { kind: "dependency", re: /\b(upgrade|update|bump|migrate)\b[^.\n]{0,60}\b(package|dependency|dependencies|version|node|python)\b[^.\n]{0,40}/i },
  { kind: "review", re: /\b(review|approve|merge|look at|check)\b[^.\n]{0,60}\b(pr|pull request|this|it)\b[^.\n]{0,40}/i },
  { kind: "todo", re: /\b(TODO|FIXME|XXX)\b[:\s][^.\n]{3,100}/i },
];

export function classify(text) {
  for (const p of PATTERNS) if (p.re.test(text)) return p.kind;
  return null;
}

export function extractPromises(source) {
  // source: { id, title, body, url, author, updatedAt }
  const text = `${source.title ?? ""}\n${source.body ?? ""}`;
  const found = [];
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/^[-*>#\s]+/, "").trim();
    if (clean.length < 12 || clean.length > 280) continue;
    const kind = classify(clean);
    if (!kind) continue;
    found.push({
      id: `${source.id}:${found.length}`,
      kind,
      text: clean,
      sourceUrl: source.url ?? null,
      author: source.author ?? null,
      promisedAt: source.updatedAt ?? null,
      status: "open",
      evidence: [],
    });
  }
  return found;
}

export function dedupe(promises) {
  const seen = new Map();
  for (const p of promises) {
    const key = p.text.toLowerCase().replace(/\s+/g, " ");
    if (!seen.has(key)) seen.set(key, p);
  }
  return [...seen.values()];
}
