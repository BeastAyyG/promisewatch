// Promise Miner + Classifier (deterministic rules; no model calls).
// Extracts commitments from GitHub issue/PR titles and bodies while filtering
// code blocks, quotes, completed items, suggestions, and historical notes.
import { createHash } from "node:crypto";

const PATTERNS = [
  { kind: "deadline", re: /\b(will|shall|must|need to|have to|due)\b[^.\n]{0,80}\b(by|before|until|on)\b[^.\n]{0,40}/i },
  { kind: "delivery", re: /\b(will|shall|plan to|going to|promise to)\b[^.\n]{3,120}/i },
  { kind: "quality", re: /\b(add|write|fix|improve)\b[^.\n]{0,60}\b(tests?|coverage|lint|type ?checks?|ci|quality gate)\b[^.\n]{0,40}/i },
  { kind: "docs", re: /\b(update|write|fix|add)\b[^.\n]{0,60}\b(docs?|readme|documentation|changelog)\b[^.\n]{0,40}/i },
  { kind: "dependency", re: /\b(upgrade|update|bump|migrate)\b[^.\n]{0,60}\b(package|dependency|dependencies|version|node|python)\b[^.\n]{0,40}/i },
  { kind: "review", re: /\b(review|approve|merge|look at|check)\b[^.\n]{0,60}\b(pr|pull request|this|it)\b[^.\n]{0,40}/i },
  { kind: "todo", re: /\b(TODO|FIXME|XXX)\b[:\s][^.\n]{3,120}/i },
];

const MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const COMPLETED_PREFIX_RE = /^(?:already|previously|done|fixed|updated|added|completed|merged|shipped)\b[:\s-]?/i;
const COMPLETED_VERB_RE = /\b(?:already (?:fixed|updated|added|implemented|merged|done|completed|upgraded|shipped)|has been (?:fixed|updated|added|merged|completed|shipped)|was (?:fixed|updated|added|merged|completed|shipped)|have (?:already )?(?:fixed|updated|added|implemented|merged|done|completed|upgraded|shipped)|(?:we|i)(?:'ve| have) (?:already )?(?:fixed|updated|added|implemented|merged|done|completed|upgraded|shipped)|(?:we|i) (?:fixed|updated|added|upgraded|merged|completed|shipped)\b)/i;
const NEGATED_RE = /\b(?:won't|will not|do not plan to|don't plan to|not going to|no longer plan to|decided not to)\b/i;
const SUGGESTION_RE = /(?:^(?:maybe|perhaps|suggestion|idea|optional|nit|fyi|what if|how about|consider|we could|i could|could we|should we|would it)\b[:\s-]?)|(?:\b(?:might|could|would be nice|we should consider|if we (?:have time|decide|want|ever)|just an idea|optional:)\b)/i;
const HISTORICAL_RE = /\b(?:used to|in the past|originally planned|formerly|remember when|last (?:week|month|year|release)|someone said|as mentioned in|quoted from)\b/i;

const ISO_DEADLINE_RE = /\b(?:by|before|until|due(?:\s+(?:by|on))?|on)\s+(\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?)\b/i;
const MONTH_FIRST_RE = /\b(?:by|before|until|due(?:\s+(?:by|on))?|on)\s+([A-Za-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?\b/i;
const DAY_FIRST_RE = /\b(?:by|before|until|due(?:\s+(?:by|on))?|on)\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]{3,9})(?:,?\s+(\d{4}))?\b/i;
const RELATIVE_DEADLINE_RE = /\b(?:(?:by|before|until|due)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|tonight|eod|eow|end of (?:the )?(?:day|week|month|quarter|year)|next (?:week|month|release|sprint)|the release)|this (?:week|month|quarter|sprint))\b/i;

const FENCE_RE = /^\s*(```|~~~)/;
const TASK_CHECKED_RE = /^\[[xX]\]\s*/;
const TASK_OPEN_RE = /^\[\s\]\s*/;
const BLOCKQUOTE_RE = /^\s*>/;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

function isWhitespaceChar(ch) {
  return ch !== undefined && /\s/.test(ch);
}

function parseListItem(rawLine) {
  const trimmed = rawLine.trimStart();
  if (!trimmed) return null;
  if ("-*+".includes(trimmed[0])) {
    return isWhitespaceChar(trimmed[1]) ? trimmed.slice(2).trim() : null;
  }
  let i = 0;
  while (i < trimmed.length && trimmed.charCodeAt(i) >= 48 && trimmed.charCodeAt(i) <= 57) {
    i += 1;
  }
  if (i > 0 && trimmed[i] === "." && isWhitespaceChar(trimmed[i + 1])) {
    return trimmed.slice(i + 2).trim();
  }
  return null;
}

function parseHeading(rawLine) {
  const trimmed = rawLine.trimStart();
  let hashes = 0;
  while (hashes < trimmed.length && trimmed[hashes] === "#") {
    hashes += 1;
  }
  if (hashes >= 1 && hashes <= 6 && isWhitespaceChar(trimmed[hashes])) {
    return trimmed.slice(hashes + 1).trim();
  }
  return null;
}

function normalizeSpaces(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

export function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const raw = String(value).trim();
  const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (isoDateOnly) {
    return isValidCalendarDate(Number(isoDateOnly[1]), Number(isoDateOnly[2]), Number(isoDateOnly[3]))
      ? raw
      : null;
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return null;
  const isoDatePart = /^(\d{4})-(\d{2})-(\d{2})T/.exec(raw);
  if (isoDatePart && !isValidCalendarDate(Number(isoDatePart[1]), Number(isoDatePart[2]), Number(isoDatePart[3]))) {
    return null;
  }
  return new Date(parsed).toISOString();
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

function formatIsoDate(year, month, day) {
  if (!isValidCalendarDate(year, month, day)) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function resolveReferenceYear(options) {
  const raw = options?.referenceDate ?? options?.now;
  if (raw === null || raw === undefined || raw === "") return null;
  const parsed = raw instanceof Date ? raw.getTime() : Date.parse(String(raw));
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).getUTCFullYear();
}

export function extractDeadline(text, options = {}) {
  const input = String(text ?? "");

  const isoMatch = ISO_DEADLINE_RE.exec(input);
  if (isoMatch) {
    return {
      deadlineText: isoMatch[0].trim(),
      deadlineAt: normalizeTimestamp(isoMatch[1]),
    };
  }

  const monthFirst = MONTH_FIRST_RE.exec(input);
  if (monthFirst && MONTHS[monthFirst[1].toLowerCase()]) {
    const month = MONTHS[monthFirst[1].toLowerCase()];
    const day = Number(monthFirst[2]);
    const year = monthFirst[3] ? Number(monthFirst[3]) : resolveReferenceYear(options);
    return {
      deadlineText: monthFirst[0].trim(),
      deadlineAt: year ? formatIsoDate(year, month, day) : null,
    };
  }

  const dayFirst = DAY_FIRST_RE.exec(input);
  if (dayFirst && MONTHS[dayFirst[2].toLowerCase()]) {
    const day = Number(dayFirst[1]);
    const month = MONTHS[dayFirst[2].toLowerCase()];
    const year = dayFirst[3] ? Number(dayFirst[3]) : resolveReferenceYear(options);
    return {
      deadlineText: dayFirst[0].trim(),
      deadlineAt: year ? formatIsoDate(year, month, day) : null,
    };
  }

  const relative = RELATIVE_DEADLINE_RE.exec(input);
  if (relative) {
    return {
      deadlineText: relative[0].trim(),
      deadlineAt: null,
    };
  }

  return { deadlineText: null, deadlineAt: null };
}

function isNonCommitment(text) {
  const clean = normalizeSpaces(text);
  if (!clean) return true;
  if (clean.endsWith("?")) return true;
  if (NEGATED_RE.test(clean)) return true;
  if (HISTORICAL_RE.test(clean)) return true;
  if (COMPLETED_PREFIX_RE.test(clean) || COMPLETED_VERB_RE.test(clean)) return true;
  if (SUGGESTION_RE.test(clean)) return true;
  return false;
}

export function classify(text) {
  const clean = normalizeSpaces(text);
  if (!clean || isNonCommitment(clean)) return null;
  for (const p of PATTERNS) {
    if (p.re.test(clean)) return p.kind;
  }
  return null;
}

function inferSourceType(source) {
  if (source?.type) return String(source.type);
  const id = String(source?.id ?? "");
  if (id.startsWith("pr-")) return "pr";
  if (id.startsWith("issue-")) return "issue";
  return "unknown";
}

function fingerprintText(text) {
  return normalizeSpaces(text).toLowerCase().replace(/[^a-z0-9\s-]/g, "");
}

export function createPromiseId(sourceId, text, occurrence = 0) {
  const base = sourceId ?? "unknown";
  const digest = createHash("sha256")
    .update(fingerprintText(text))
    .digest("hex")
    .slice(0, 12);
  return occurrence > 0 ? `${base}:${digest}:${occurrence}` : `${base}:${digest}`;
}

function splitMarkdownStatements(rawText) {
  const withoutComments = String(rawText ?? "").replace(HTML_COMMENT_RE, "");
  const lines = withoutComments.split(/\r?\n/);
  const blocks = [];
  let inFence = false;
  let current = null;

  const flush = () => {
    if (current && !current.skip) {
      const joined = normalizeSpaces(current.parts.join(" "));
      if (joined) blocks.push(joined);
    }
    current = null;
  };

  for (const rawLine of lines) {
    if (FENCE_RE.test(rawLine)) {
      flush();
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (BLOCKQUOTE_RE.test(rawLine)) {
      flush();
      continue;
    }
    if (/^\s*$/.test(rawLine)) {
      flush();
      continue;
    }

    const listItem = parseListItem(rawLine);
    if (listItem !== null) {
      flush();
      if (TASK_CHECKED_RE.test(listItem)) {
        current = { parts: [], skip: true };
        continue;
      }
      current = { parts: [listItem.replace(TASK_OPEN_RE, "")], skip: false };
      continue;
    }

    const heading = parseHeading(rawLine);
    if (heading !== null) {
      flush();
      current = { parts: [heading], skip: false };
      continue;
    }

    const isIndentedCode = /^(?: {4}|\t)/.test(rawLine) && !current;
    if (isIndentedCode) continue;

    const trimmed = rawLine.trim();
    if (current) {
      // Join soft-wrapped continuation lines for list items and multiline paragraphs,
      // unless the previous part already ended a sentence and the next starts a new
      // standalone commitment.
      const prev = current.parts[current.parts.length - 1] ?? "";
      const prevEndsSentence = /[.!]$/.test(prev);
      const startsTodoMarker = /^(?:TODO|FIXME|XXX)\b[:\s]/i.test(trimmed);
      if (startsTodoMarker || (prevEndsSentence && classify(trimmed))) {
        flush();
        current = { parts: [trimmed], skip: false };
      } else {
        current.parts.push(trimmed);
      }
    } else {
      current = { parts: [trimmed], skip: false };
    }
  }
  flush();
  return blocks;
}

export function extractPromises(source, options = {}) {
  // source: { id, type?, title?, body?, url?, author?, createdAt?, updatedAt? }
  if (!source || typeof source !== "object") return [];
  const sourceId = source.id ?? null;
  const sourceType = inferSourceType(source);
  const createdAt = normalizeTimestamp(source.createdAt);
  const updatedAt = normalizeTimestamp(source.updatedAt);
  const promisedAt = createdAt ?? updatedAt;

  const candidates = [];
  if (typeof source.title === "string" && source.title.trim()) {
    candidates.push(normalizeSpaces(source.title));
  }
  if (typeof source.body === "string" && source.body.trim()) {
    candidates.push(...splitMarkdownStatements(source.body));
  }

  const found = [];
  const seenCounts = new Map();

  for (const statement of candidates) {
    if (statement.length < 12 || statement.length > 280) continue;
    const kind = classify(statement);
    if (!kind) continue;

    const fp = fingerprintText(statement);
    const occurrence = seenCounts.get(fp) ?? 0;
    seenCounts.set(fp, occurrence + 1);

    const { deadlineText, deadlineAt } = extractDeadline(statement, {
      referenceDate: options.referenceDate ?? createdAt ?? updatedAt,
    });

    found.push({
      id: createPromiseId(sourceId ?? source.url, statement, occurrence),
      kind,
      text: statement,
      sourceId,
      sourceType,
      sourceUrl: source.url ?? null,
      author: source.author ?? null,
      createdAt,
      updatedAt,
      promisedAt,
      deadlineText,
      deadlineAt,
      status: "pending",
      evidence: [],
    });
  }
  return found;
}

function dedupeKey(promise) {
  const textKey = normalizeSpaces(promise?.text ?? "")
    .toLowerCase()
    .replace(/[^\w\s./:-]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const kindKey = promise?.kind ?? "";
  const deadlineKey = promise?.deadlineAt ?? promise?.deadlineText ?? "";
  return `${kindKey}|${deadlineKey}|${textKey}`;
}

export function dedupe(promises) {
  const seen = new Map();
  for (const p of promises ?? []) {
    if (!p || typeof p !== "object") continue;
    const key = dedupeKey(p);
    if (!seen.has(key)) {
      seen.set(key, p);
      continue;
    }
    const existing = seen.get(key);
    const otherSource = p.sourceId ?? p.sourceUrl ?? null;
    if (otherSource && otherSource !== (existing.sourceId ?? existing.sourceUrl ?? null)) {
      const alsoIn = Array.isArray(existing.alsoIn) ? [...existing.alsoIn] : [];
      if (!alsoIn.includes(otherSource)) alsoIn.push(otherSource);
      seen.set(key, { ...existing, alsoIn });
    }
  }
  return [...seen.values()];
}
