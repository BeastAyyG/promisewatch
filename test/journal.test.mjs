import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  JOURNAL_SCHEMA_VERSION,
  createAgentExecutionId,
  createRunJournal,
  defaultJournalPath,
  formatCycleId,
} from "../src/journal.mjs";

test("journal writes valid sequential JSONL records and redacts secrets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-journal-"));
  try {
    const secret = "sk-journal-secret-9999";
    const path = defaultJournalPath(dir, "run/1");
    const journal = createRunJournal({
      path,
      runId: "pw-test",
      env: { OMEGA_MODEL_API_KEY: secret },
      now: () => "2026-12-21T00:00:00.000Z",
    });

    const cycleId = formatCycleId("pw-test", 2);
    assert.equal(cycleId, "pw-test:c002");
    const execId = createAgentExecutionId("verifier_agent");
    assert.ok(execId.startsWith("verifier_agent-"));

    await journal.record("run.started", { status: "started", modelId: "mock-1" });
    await journal.record("agent.finished", {
      cycleId,
      cycleNumber: 2,
      agentExecutionId: execId,
      nodeId: "verifier_agent",
      status: "succeeded",
      durationMs: 42.6,
      tokenUsage: {
        inputTokens: 50,
        outputTokens: 20,
        totalTokens: 70,
        reasoningTokens: 12,
      },
      meta: {
        token: secret,
        authorization: `Bearer ${secret}`,
        inputTokens: "not-a-number-must-redact",
      },
      error: { message: `bad ${secret}`, apiKey: secret },
    });
    await journal.flush();
    assert.equal(journal.getRecordsWritten(), 2);

    const raw = await readFile(path, "utf8");
    assert.equal(raw.includes(secret), false);
    const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].schemaVersion, JOURNAL_SCHEMA_VERSION);
    assert.equal(lines[1].cycleId, "pw-test:c002");
    assert.equal(lines[1].agentExecutionId, execId);
    assert.equal(lines[1].durationMs, 43);
    assert.deepEqual(lines[1].tokenUsage, {
      inputTokens: 50,
      outputTokens: 20,
      totalTokens: 70,
      reasoningTokens: 12,
    });
    assert.equal(lines[1].meta.token, "[REDACTED]");
    assert.equal(lines[1].meta.authorization, "[REDACTED]");
    assert.equal(lines[1].meta.inputTokens, "[REDACTED]");
    assert.equal(lines[1].error.apiKey, "[REDACTED]");
    assert.equal(lines[1].error.message, "bad [REDACTED]");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
