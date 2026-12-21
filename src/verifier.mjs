// Verifier: deterministic lexical, structural, and temporal evidence evaluation.
// NOTE: This module does NOT perform LLM/neural semantic understanding. It scores
// word-boundary token overlap, category/file alignment, explicit issue references,
// completion indicators, and explicit deadlines — never updatedAt as a deadline.
import { normalizeTimestamp } from "./promises.mjs";

const STOP = new Set(
  (
    "the a an and or to of in on for with will shall must need have this that it is be by " +
    "before until add fix update write from into about after over under should could would " +
    "plan going promise make sure please task issue soon release week month"
  ).split(" ")
);

const DOCS_FILE_RE = /(?:^|\/)(?:readme|changelog|contributing|docs?|license)[^/]*$|\.(?:md|mdx|rst|txt)$/i;
const TEST_FILE_RE = /(?:(?:^|\/)(?:tests?|__tests__|spec)(?:\/|$))|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/i;
const DOCS_PREFIX_RE = /^(?:docs?|chore\(docs\))\s*:/i;
const CLOSING_REF_RE = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?|complete[sd]?|implement[sd]?)\s+#(\d+)\b/gi;
const ANY_REF_RE = /#(\d+)\b/g;
const COMPLETION_VERB_RE = /\b(?:add(?:ed|s)?|implement(?:ed|s)?|fix(?:ed|es)?|resolv(?:ed|es?)|upgrad(?:ed|es?)|updat(?:ed|es?)|migrat(?:ed|es?)|complet(?:ed|es?)|ship(?:ped|s)?)\b/i;

const MS_PER_DAY = 864e5;
const BROKEN_AFTER_DAYS = 7;
const RELEVANT_THRESHOLD = 0.35;
const KEPT_THRESHOLD = 0.6;

function normalizeToken(word) {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function keywords(text) {
  const raw = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP.has(w));
  return [...new Set(raw)];
}

function tokenSet(text) {
  const words = keywords(text);
  return new Set(words.map(normalizeToken));
}

function extractTrailingDigits(value) {
  const text = String(value ?? "");
  let start = text.length;
  while (start > 0 && text.charCodeAt(start - 1) >= 48 && text.charCodeAt(start - 1) <= 57) {
    start -= 1;
  }
  return start < text.length ? text.slice(start) : null;
}

function extractSourceNumber(promise) {
  const idNumber = extractTrailingDigits(promise?.sourceId);
  if (idNumber) return idNumber;
  const urlMatch = /\/(?:issues|pull)\/(\d+)(?:[/?#]|$)/.exec(String(promise?.sourceUrl ?? ""));
  return urlMatch ? urlMatch[1] : null;
}

function extractIssueRefs(text, regex) {
  const refs = new Set();
  const re = new RegExp(regex.source, regex.flags);
  let match = re.exec(String(text ?? ""));
  while (match !== null) {
    refs.add(match[1]);
    match = re.exec(String(text ?? ""));
  }
  return refs;
}

function isDocsOnlyEvidence(title, files) {
  if (files.length > 0) return files.every((f) => DOCS_FILE_RE.test(f));
  return DOCS_PREFIX_RE.test(title);
}

function isTestOnlyEvidence(files) {
  return files.length > 0 && files.every((f) => TEST_FILE_RE.test(f));
}

function resolveNowMs(options) {
  const raw = options?.now;
  if (raw === null || raw === undefined || raw === "") return Date.now();
  if (raw instanceof Date) return raw.getTime();
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : Date.now();
  const parsed = Date.parse(String(raw));
  return Number.isNaN(parsed) ? Date.now() : parsed;
}

function roundScore(value) {
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}

function completionStateOf(ev) {
  if (ev.type === "pr") return ev.merged ? "merged" : "open";
  if (ev.type === "commit") return "committed";
  if (ev.type === "file") return "present";
  return ev.completed ? "completed" : "unknown";
}

function evaluateEvidenceItem(promise, ev, promiseWords, sourceNumber) {
  const title = typeof ev.title === "string" ? ev.title : "";
  const body = typeof ev.body === "string" ? ev.body : "";
  const files = Array.isArray(ev.files) ? ev.files.filter((f) => typeof f === "string") : [];
  const merged = Boolean(ev.merged);
  const type = typeof ev.type === "string" ? ev.type : "unknown";
  const normalizedDate = normalizeTimestamp(ev.date);

  const titleTokens = tokenSet(title);
  const bodyTokens = tokenSet(body);
  const fileTokens = tokenSet(files.join(" "));

  const titleMatched = promiseWords.filter((w) => titleTokens.has(normalizeToken(w)));
  const fileMatched = promiseWords.filter((w) => fileTokens.has(normalizeToken(w)));
  const bodyMatched = promiseWords.filter((w) => bodyTokens.has(normalizeToken(w)));
  const allMatched = [...new Set([...titleMatched, ...fileMatched, ...bodyMatched])];

  const fullText = `${title}\n${body}`;
  const closingRefs = extractIssueRefs(fullText, CLOSING_REF_RE);
  const anyRefs = extractIssueRefs(fullText, ANY_REF_RE);
  const hasClosingRef = Boolean(sourceNumber && closingRefs.has(sourceNumber));
  const hasMentionRef = Boolean(sourceNumber && anyRefs.has(sourceNumber));

  const docsOnly = isDocsOnlyEvidence(title, files);
  const testOnly = isTestOnlyEvidence(files);
  const docsMismatch = docsOnly && ["quality", "dependency", "delivery", "todo"].includes(promise.kind);
  const testMismatch = testOnly && ["docs", "dependency"].includes(promise.kind);

  const denom = Math.max(1, promiseWords.length);
  const titleRatio = titleMatched.length / denom;
  const fileRatio = fileMatched.length / denom;
  const bodyRatio = bodyMatched.length / denom;
  const bodyOnly = titleMatched.length === 0 && fileMatched.length === 0 && bodyMatched.length > 0;

  let relevance = Math.min(1, titleRatio * 0.85 + fileRatio * 0.35 + bodyRatio * 0.45);
  if (hasClosingRef) relevance = Math.max(relevance, 0.85);
  else if (hasMentionRef) relevance = Math.max(relevance, 0.5);
  if (bodyOnly && !hasClosingRef) relevance = Math.min(relevance, KEPT_THRESHOLD - 0.05);

  if (docsMismatch || testMismatch) relevance = Math.min(relevance, 0.25);

  const explicitCompletion = Boolean(
    ev.completed === true ||
    ev.closesPromise === true ||
    hasClosingRef ||
    (type === "pr" && merged && !bodyOnly && COMPLETION_VERB_RE.test(title) && titleRatio >= 0.5)
  );

  let relationship = "weak";
  if (docsMismatch) relationship = "docs_only_mismatch";
  else if (testMismatch) relationship = "test_only_mismatch";
  else if (hasClosingRef) relationship = "direct_reference";
  else if (bodyOnly && !hasMentionRef) relationship = "body_mention_only";
  else if (relevance >= KEPT_THRESHOLD) relationship = "domain_match";
  else if (relevance >= RELEVANT_THRESHOLD) relationship = "partial_overlap";

  return {
    record: {
      ...ev,
      type,
      title,
      merged: type === "pr" ? merged : ev.merged,
      date: normalizedDate,
      dateValid: normalizedDate !== null,
      matched: allMatched,
      relevance: roundScore(relevance),
      completionState: completionStateOf({ ...ev, type, merged }),
      relationship,
      explicitCompletion,
    },
    qualifies: !docsMismatch && !testMismatch && (relevance >= RELEVANT_THRESHOLD || hasClosingRef),
    bodyOnly,
    hasClosingRef,
    docsMismatch,
    testMismatch,
  };
}

function canEstablishKept(item) {
  if (!item.qualifies || item.record.relevance < KEPT_THRESHOLD) return false;
  // Open PRs can never prove completion.
  if (item.record.type === "pr" && !item.record.merged) return false;
  // A merged PR body mention alone does not prove every promise in the description was finished.
  if (item.record.type === "pr" && item.record.merged) {
    if (item.bodyOnly && !item.hasClosingRef && !item.record.explicitCompletion) return false;
    return item.record.explicitCompletion || item.hasClosingRef;
  }
  // A bare commit title alone does not automatically establish completion.
  if (item.record.type === "commit") {
    return item.record.completed === true || item.record.closesPromise === true || item.hasClosingRef;
  }
  // Files or other evidence require explicit completion metadata.
  return item.record.completed === true || item.record.closesPromise === true;
}

export function verify(promise, evidence = [], options = {}) {
  if (!promise || typeof promise !== "object") {
    return {
      status: "pending",
      confidence: 0,
      reason: "Invalid promise input; cannot verify.",
      evidence: [],
      ignoredEvidence: [],
    };
  }

  const list = Array.isArray(evidence) ? evidence.filter((e) => e && typeof e === "object") : [];
  const promiseWords = keywords(promise.text);
  const sourceNumber = extractSourceNumber(promise);
  const nowMs = resolveNowMs(options);

  const relevant = [];
  const ignoredEvidence = [];

  for (const ev of list) {
    const evaluated = evaluateEvidenceItem(promise, ev, promiseWords, sourceNumber);
    if (evaluated.qualifies) {
      relevant.push(evaluated);
    } else if (evaluated.docsMismatch || evaluated.testMismatch) {
      ignoredEvidence.push({
        type: evaluated.record.type,
        title: evaluated.record.title,
        reason: evaluated.docsMismatch
          ? "Docs-only evidence does not satisfy a non-docs promise."
          : "Test-only evidence does not satisfy this promise category.",
      });
    }
  }

  relevant.sort((a, b) => b.record.relevance - a.record.relevance);
  const keptEvidence = relevant.filter(canEstablishKept);
  const evidenceRecords = relevant.map((r) => r.record);

  if (keptEvidence.length > 0) {
    const top = keptEvidence[0].record;
    const confidence = roundScore(Math.min(0.95, 0.55 + top.relevance * 0.4));
    const reason = top.type === "pr"
      ? `Merged PR "${top.title}" provides strong relevant completion evidence (relevance ${top.relevance}).`
      : `Evidence "${top.title}" includes an explicit completion indicator (relevance ${top.relevance}).`;
    return { ...promise, status: "kept", confidence, reason, evidence: evidenceRecords, ignoredEvidence };
  }

  if (relevant.length > 0) {
    const top = relevant[0].record;
    const confidence = roundScore(Math.min(0.75, 0.25 + top.relevance * 0.45));
    let reason;
    if (top.type === "pr" && !top.merged) {
      reason = `Open PR "${top.title}" shows active work but cannot mark the promise as kept.`;
    } else if (top.type === "commit") {
      reason = `Commit "${top.title}" matches keywords (relevance ${top.relevance}) without explicit completion proof.`;
    } else if (top.relationship === "body_mention_only") {
      reason = `Evidence "${top.title}" mentions matching terms only in its body without explicit completion.`;
    } else {
      reason = `Partial or unconfirmed evidence found (top relevance ${top.relevance}); more proof required.`;
    }
    return { ...promise, status: "in-progress", confidence, reason, evidence: evidenceRecords, ignoredEvidence };
  }

  // No qualifying evidence: evaluate ONLY explicit deadline, never updatedAt.
  const deadlineIso = normalizeTimestamp(promise.deadlineAt);
  if (deadlineIso) {
    const deadlineMs = Date.parse(deadlineIso);
    if (Number.isFinite(deadlineMs) && nowMs > deadlineMs) {
      const overdueDays = (nowMs - deadlineMs) / MS_PER_DAY;
      if (overdueDays > BROKEN_AFTER_DAYS) {
        return {
          ...promise,
          status: "broken",
          confidence: 0.7,
          reason: `Explicit deadline ${deadlineIso} passed ${Math.floor(overdueDays)} days ago with no qualifying evidence.`,
          evidence: [],
          ignoredEvidence,
        };
      }
      return {
        ...promise,
        status: "overdue",
        confidence: 0.65,
        reason: `Explicit deadline ${deadlineIso} has passed with no qualifying evidence yet.`,
        evidence: [],
        ignoredEvidence,
      };
    }
    return {
      ...promise,
      status: "pending",
      confidence: 0.2,
      reason: `No qualifying evidence yet; explicit deadline ${deadlineIso} has not passed.`,
      evidence: [],
      ignoredEvidence,
    };
  }

  const mismatchNote = ignoredEvidence.length > 0
    ? ` Ignored ${ignoredEvidence.length} mismatched evidence item(s).`
    : "";
  return {
    ...promise,
    status: "pending",
    confidence: 0.1,
    reason: `Insufficient evidence and no explicit normalized deadline to mark kept or broken.${mismatchNote}`,
    evidence: [],
    ignoredEvidence,
  };
}

export const SAFE_FIX_CATEGORIES = Object.freeze(["docs", "quality", "todo"]);
const ALLOWED_FIX_STATUSES = new Set(["broken", "overdue"]);
const MIN_FIX_CONFIDENCE = 0.6;

export function isSafeToAutoFix(promise, options = {}) {
  // Strict allowlist: only low-risk categories with sufficient verification
  // evidence and confidence may become automated fix proposals.
  if (!promise || typeof promise !== "object") return false;
  if (!SAFE_FIX_CATEGORIES.includes(promise.kind)) return false;
  if (!ALLOWED_FIX_STATUSES.has(promise.status)) return false;
  const minConfidence = typeof options.minConfidence === "number" ? options.minConfidence : MIN_FIX_CONFIDENCE;
  if (typeof promise.confidence !== "number" || !Number.isFinite(promise.confidence) || promise.confidence < minConfidence) {
    return false;
  }
  if (!Array.isArray(promise.evidence) || promise.evidence.length === 0) return false;
  return true;
}
