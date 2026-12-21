// Append-only structured JSONL execution journal for autonomous multi-cycle runs.
// Records real execution events only (no fabricated entries) with runId, cycleId,
// agentExecutionId, status, durations, token usage, and secret redaction.
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { redactModelError } from "./model-provider.mjs";
import { redactSensitiveContent } from "./fixer.mjs";

export const JOURNAL_SCHEMA_VERSION = 1;

const SENSITIVE_KEY_RE = /token|authorization|secret|password|apikey|api_key/i;
const NUMERIC_TOKEN_USAGE_KEYS = new Set([
  "inputTokens",
  "outputTokens",
  "totalTokens",
  "reasoningTokens",
  "promptTokens",
  "completionTokens",
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
]);

function sanitizeValue(value, env, depth = 0) {
  if (depth > 6) return "[truncated]";
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") {
    return redactModelError({ message: redactSensitiveContent(value, env) }, env);
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeValue(item, env, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // Preserve numeric token-usage counters while redacting any non-numeric value or credential key.
      if (NUMERIC_TOKEN_USAGE_KEYS.has(k) && typeof v === "number" && Number.isFinite(v)) {
        out[k] = v;
        continue;
      }
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
        continue;
      }
      out[k] = sanitizeValue(v, env, depth + 1);
    }
    return out;
  }
  return String(value);
}

export function formatCycleId(runId, cycleNumber) {
  const num = String(Math.max(1, Math.floor(Number(cycleNumber) || 1))).padStart(3, "0");
  return `${runId}:c${num}`;
}

export function createAgentExecutionId(agentId) {
  return `${agentId ?? "agent"}-${randomUUID().slice(0, 12)}`;
}

export function defaultJournalPath(baseDir, runId) {
  const safeRunId = String(runId ?? "run").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  return join(baseDir, `cycles-${safeRunId}.jsonl`);
}

export function createRunJournal({
  path,
  runId,
  env = process.env,
  now = () => new Date().toISOString(),
} = {}) {
  const filePath = path ?? defaultJournalPath("runs", runId);
  let writeQueue = Promise.resolve();
  let dirReady = false;
  let recordsWritten = 0;

  async function writeLine(line) {
    if (!dirReady) {
      await mkdir(dirname(filePath), { recursive: true });
      dirReady = true;
    }
    await appendFile(filePath, `${line}\n`, "utf8");
    recordsWritten += 1;
  }

  function record(event, fields = {}) {
    const entry = {
      schemaVersion: JOURNAL_SCHEMA_VERSION,
      timestamp: now(),
      runId: fields.runId ?? runId ?? null,
      cycleId: fields.cycleId ?? null,
      cycleNumber: fields.cycleNumber ?? null,
      event,
      status: fields.status ?? "info",
      ...(fields.agentExecutionId ? { agentExecutionId: fields.agentExecutionId } : {}),
      ...(fields.nodeId ? { nodeId: fields.nodeId } : {}),
      ...(fields.modelId ? { modelId: fields.modelId } : {}),
      ...(fields.modelMode ? { modelMode: fields.modelMode } : {}),
      ...(typeof fields.durationMs === "number" && Number.isFinite(fields.durationMs)
        ? { durationMs: Math.round(fields.durationMs) }
        : {}),
      ...(typeof fields.attempt === "number" ? { attempt: fields.attempt } : {}),
      ...(fields.tokenUsage ? { tokenUsage: sanitizeValue(fields.tokenUsage, env) } : {}),
      ...(fields.counts ? { counts: sanitizeValue(fields.counts, env) } : {}),
      ...(fields.delta ? { delta: sanitizeValue(fields.delta, env) } : {}),
      ...(fields.error ? { error: sanitizeValue(fields.error, env) } : {}),
      ...(fields.meta ? { meta: sanitizeValue(fields.meta, env) } : {}),
    };
    const serialized = JSON.stringify(entry);
    // Serialize appends so concurrent event callbacks never interleave lines.
    writeQueue = writeQueue.then(() => writeLine(serialized));
    return writeQueue;
  }

  async function flush() {
    await writeQueue;
  }

  return {
    path: filePath,
    record,
    flush,
    getRecordsWritten: () => recordsWritten,
  };
}
