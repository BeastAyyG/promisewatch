// Omega layer: the PromiseWatch agent team runs as a real Omega workflow.
//
// How it actually works, honestly:
// - Omega (Future AGI, @future-agi/omega-core) owns orchestration: defineWorkflow
//   builds the graph, AgentWorkflowRunner executes it one step per superstep,
//   and every superstep checkpoint is saved to disk synchronously in onEvent
//   (atomic temp file plus rename with .bak fallback). Restarting discovers
//   unfinished checkpoints across passes (pass 1 and omega-pass-<n>) and
//   resumes with runner.resume so finished steps are skipped, not repeated.
// - The work inside each step is deterministic code from promises.mjs,
//   verifier.mjs, fixer.mjs and report.mjs, exposed to Omega as tools
//   (mine_promises, verify_promises, safe_fixes, morning_report).
// - Between tool steps, Omega agent steps (miner, verifier, fixer, reporter)
//   run on the keyless echo model with tools: []. They echo their input and
//   decide nothing; deterministic tools above do the work.
import { readFileSync, renameSync, writeFileSync, existsSync, mkdirSync, readdirSync, copyFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { extractPromises, dedupe } from "./promises.mjs";
import { verify, isSafeToAutoFix } from "./verifier.mjs";
import { proposeFix } from "./fixer.mjs";
import { morningReport } from "./report.mjs";
import { fetchRepo, redactSecret } from "./github.mjs";
import { getSonarStatus } from "./sonar.mjs";

export const CHECKPOINT_VERSION = 1;
const WORKFLOW_ID = "promisewatch-night";
const OMEGA_PASS_PREFIX = "omega-pass-";
const SENSITIVE_KEY_RE = /token|authorization|secret|password|apikey|api_key/i;

async function loadOmega() {
  try {
    return { module: await import("@future-agi/omega-core"), error: null };
  } catch (e) {
    return { module: null, error: e }; // runner falls back to the plain path and logs this
  }
}

const loadedOmega = await loadOmega();
const omega = loadedOmega.module;

export const omegaAvailable = Boolean(omega);
export const omegaImportError = loadedOmega.error;

// A tool step receives the previous step output. For a tool step that output
// is a wrapper { id, name, ok, content, metadata }; unwrap to the content.
function unwrap(input) {
  if (input && typeof input === "object" && "content" in input && "ok" in input) {
    return input.content ?? {};
  }
  return input ?? {};
}

function sanitizeInput(input) {
  if (!input || typeof input !== "object") return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (SENSITIVE_KEY_RE.test(k)) continue;
    out[k] = v;
  }
  return out;
}

function sanitizeErrorMessage(err) {
  const raw = err?.message ?? String(err ?? "unknown error");
  return redactSecret(raw, process.env.GITHUB_TOKEN);
}

function dedupePromisesById(list) {
  const seen = new Set();
  const out = [];
  for (const p of Array.isArray(list) ? list : []) {
    if (!p || typeof p !== "object") continue;
    const key = p.id ?? `${p.kind ?? ""}|${p.text ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(p);
  }
  return out;
}

function dedupeEvidence(list) {
  const seen = new Set();
  const out = [];
  for (const ev of Array.isArray(list) ? list : []) {
    if (!ev || typeof ev !== "object") continue;
    const key = `${ev.type ?? ""}|${ev.url ?? ""}|${ev.title ?? ""}|${ev.date ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(ev);
  }
  return out;
}

function dedupeFixes(list) {
  const seen = new Set();
  const out = [];
  for (const fix of Array.isArray(list) ? list : []) {
    if (!fix || typeof fix !== "object") continue;
    const key = fix.promiseId ?? fix.prompt ?? JSON.stringify(fix);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(fix);
  }
  return out;
}

function countsOf(checked) {
  const by = (s) => checked.filter((p) => p.status === s).length;
  return {
    mined: checked.length,
    kept: by("kept"),
    broken: by("broken"),
    inProgress: by("in-progress"),
    open: by("open"),
  };
}

// Plain tool implementations. Each is idempotent and deduplicates outputs so
// rerunning or resuming after an interruption never duplicates promises,
// evidence, or fix proposals.
export const tools = {
  mine_promises: async (rawInput) => {
    const input = unwrap(rawInput);
    const repo = input.repo ?? null;
    const since = input.since ?? undefined;
    const data = repo
      ? await fetchRepo(repo, {
          since,
          timeoutMs: input.timeoutMs,
          maxRetries: input.maxRetries,
          perPage: input.perPage,
          maxPages: input.maxPages,
        })
      : JSON.parse(readFileSync("examples/demo-repo.json", "utf8"));
    const promises = dedupePromisesById(dedupe((data.sources ?? []).flatMap(extractPromises)));
    const evidence = dedupeEvidence(data.evidence ?? []);
    return {
      runId: input.runId ?? null,
      repo,
      dryRun: input.dryRun !== false,
      since: since ?? null,
      fetchedMeta: data.meta ?? null,
      promises,
      evidence,
    };
  },
  verify_promises: async (rawInput) => {
    const input = unwrap(rawInput);
    const promises = dedupePromisesById(input.promises ?? []);
    const evidence = dedupeEvidence(input.evidence ?? []);
    const checked = promises.map((p) => verify(p, evidence));
    return {
      runId: input.runId ?? null,
      repo: input.repo ?? null,
      dryRun: input.dryRun !== false,
      fetchedMeta: input.fetchedMeta ?? null,
      checked,
      counts: countsOf(checked),
    };
  },
  safe_fixes: async (rawInput) => {
    const input = unwrap(rawInput);
    const checked = dedupePromisesById(input.checked ?? []);
    const dryRun = input.dryRun !== false;
    const seenIds = new Set(
      (Array.isArray(input.existingFixes) ? input.existingFixes : [])
        .map((f) => f?.promiseId)
        .filter(Boolean)
    );
    const fixes = [];
    const failures = [];
    for (const p of checked.filter(isSafeToAutoFix)) {
      if (p.id && seenIds.has(p.id)) continue;
      if (p.id) seenIds.add(p.id);
      try {
        fixes.push(await proposeFix(p, { dryRun, cwd: input.repoRoot }));
      } catch (e) {
        failures.push(`Tirion fix failed for "${p.text}": ${sanitizeErrorMessage(e)}`);
      }
    }
    return {
      runId: input.runId ?? null,
      repo: input.repo ?? null,
      dryRun,
      fetchedMeta: input.fetchedMeta ?? null,
      checked,
      counts: countsOf(checked),
      fixes: dedupeFixes(fixes),
      failures,
    };
  },
  morning_report: async (rawInput) => {
    const input = unwrap(rawInput);
    const checked = dedupePromisesById(input.checked ?? []);
    const fixes = dedupeFixes(input.fixes ?? []);
    const runId = input.runId ?? input.workflowRunId ?? "demo";
    const report = morningReport(checked, {
      runId,
      repo: input.repo ?? "demo",
      fixes,
      failures: input.failures ?? [],
    });
    return {
      runId,
      repo: input.repo ?? null,
      fetchedMeta: input.fetchedMeta ?? null,
      checked,
      counts: countsOf(checked),
      fixes,
      failures: input.failures ?? [],
      report,
    };
  },
  sonar_status: async (rawInput) => {
    const input = unwrap(rawInput);
    return getSonarStatus({
      branch: input.branch ?? undefined,
      pageSize: input.pageSize ?? undefined,
      timeoutMs: input.timeoutMs ?? undefined,
    });
  },
};

export function describeWorkflow() {
  return {
    id: WORKFLOW_ID,
    version: CHECKPOINT_VERSION,
    steps: [
      "input",
      "mine (tool mine_promises)",
      "miner_agent (Omega agent, echo model, no tools)",
      "verify (tool verify_promises)",
      "verifier_agent (Omega agent, echo model, no tools)",
      "safe_fixes (tool safe_fixes, Tirion proposals)",
      "fixer_agent (Omega agent, echo model, no tools)",
      "morning_report (tool morning_report)",
      "reporter_agent (Omega agent, echo model, no tools)",
      "output",
    ],
    extraTools: ["sonar_status (SonarQube Cloud Quality Gate, open issues, hotspots)"],
    resume: "versioned checkpoint.json saved atomically after every superstep; discovery finds latest recoverable pass across runs/ and runs/omega-pass-<n>/",
    omegaAvailable,
  };
}

function isValidCheckpointShape(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return false;
  const cp = record.checkpoint;
  if (!cp || typeof cp !== "object" || Array.isArray(cp)) return false;
  if (!Array.isArray(cp.completedNodeIds) || !Array.isArray(cp.nextNodeIds)) return false;
  if (typeof cp.phase !== "string") return false;
  return true;
}

function normalizeStepStates(rawStates, checkpoint) {
  const states = {};
  if (rawStates && typeof rawStates === "object" && !Array.isArray(rawStates)) {
    for (const [nodeId, info] of Object.entries(rawStates)) {
      if (!info || typeof info !== "object") continue;
      // A step still marked "running" in a persisted checkpoint was interrupted by a crash/kill.
      const status = info.status === "running" && checkpoint?.phase !== "finished"
        ? "interrupted"
        : info.status;
      states[nodeId] = { ...info, status };
    }
  }
  for (const nodeId of checkpoint?.completedNodeIds ?? []) {
    if (!states[nodeId]) states[nodeId] = { status: "succeeded", attempts: 1 };
    else if (states[nodeId].status !== "succeeded") states[nodeId].status = "succeeded";
  }
  for (const nodeId of checkpoint?.nextNodeIds ?? []) {
    if (!states[nodeId]) states[nodeId] = { status: "pending", attempts: 0 };
  }
  return states;
}

function parseCheckpointFile(file) {
  if (!existsSync(file)) return { ok: false, reason: "missing" };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (e) {
    return { ok: false, reason: `corrupt JSON: ${e.message}` };
  }
  const version = parsed?.version ?? 0;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 0) {
    return { ok: false, reason: "invalid checkpoint version" };
  }
  if (version > CHECKPOINT_VERSION) {
    return { ok: false, reason: `unsupported checkpoint version ${version} (max ${CHECKPOINT_VERSION})` };
  }
  if (!isValidCheckpointShape(parsed)) {
    return { ok: false, reason: "invalid checkpoint structure" };
  }
  return {
    ok: true,
    record: {
      ...parsed,
      version,
      workflowId: parsed.workflowId ?? WORKFLOW_ID,
      repo: parsed.repo ?? parsed.input?.repo ?? null,
      pass: Number.isInteger(parsed.pass) && parsed.pass >= 1 ? parsed.pass : null,
      stepStates: normalizeStepStates(parsed.stepStates, parsed.checkpoint),
    },
  };
}

export function inspectCheckpoint(dir) {
  const file = join(dir, "checkpoint.json");
  const primary = parseCheckpointFile(file);
  if (primary.ok) return { ...primary, file, recoveredFromBackup: false };
  if (primary.reason === "missing") {
    const backup = parseCheckpointFile(`${file}.bak`);
    if (backup.ok) return { ...backup, file, recoveredFromBackup: true, primaryError: primary.reason };
    return { ok: false, reason: "missing", file };
  }
  const backup = parseCheckpointFile(`${file}.bak`);
  if (backup.ok) {
    return { ...backup, file, recoveredFromBackup: true, primaryError: primary.reason };
  }
  return { ...primary, file };
}

export function loadCheckpoint(dir) {
  const inspected = inspectCheckpoint(dir);
  return inspected.ok ? inspected.record : null;
}

function isSameWorkflowIdentity(saved, input) {
  const savedRepo = saved?.repo ?? saved?.input?.repo ?? null;
  const savedDryRun = saved?.input?.dryRun ?? true;
  const targetRepo = input?.repo ?? null;
  const targetDryRun = input?.dryRun ?? true;
  return savedRepo === targetRepo && savedDryRun === targetDryRun;
}

function parsePassDirName(name) {
  if (!name.startsWith(OMEGA_PASS_PREFIX)) return null;
  const suffix = name.slice(OMEGA_PASS_PREFIX.length);
  if (!suffix) return null;
  for (let i = 0; i < suffix.length; i += 1) {
    const code = suffix.charCodeAt(i);
    if (code < 48 || code > 57) return null;
  }
  const n = Number(suffix);
  return Number.isInteger(n) && n >= 2 ? n : null;
}

export function checkpointDirForPass(baseDir, pass) {
  return pass <= 1 ? baseDir : join(baseDir, `${OMEGA_PASS_PREFIX}${pass}`);
}

export function discoverCheckpoints(baseDir, input = null) {
  const all = [];
  const invalid = [];
  if (!existsSync(baseDir)) {
    return { all, invalid, resumable: [], latestCompletedPass: 0, nextPass: 1 };
  }

  const candidates = [{ pass: 1, dir: baseDir }];
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pass = parsePassDirName(entry.name);
    if (pass !== null) candidates.push({ pass, dir: join(baseDir, entry.name) });
  }
  candidates.sort((a, b) => a.pass - b.pass);

  for (const c of candidates) {
    const inspected = inspectCheckpoint(c.dir);
    if (!inspected.ok) {
      if (inspected.reason !== "missing") {
        invalid.push({ pass: c.pass, dir: c.dir, file: inspected.file, reason: inspected.reason });
      }
      continue;
    }
    const record = inspected.record;
    if (input && !isSameWorkflowIdentity(record, input)) continue;
    all.push({
      pass: record.pass ?? c.pass,
      dir: c.dir,
      file: inspected.file,
      recoveredFromBackup: inspected.recoveredFromBackup,
      primaryError: inspected.primaryError ?? null,
      record,
    });
  }

  const resumable = all
    .filter((item) => item.record.checkpoint.phase !== "finished")
    .sort((a, b) => b.pass - a.pass);
  const completedPasses = all
    .filter((item) => item.record.checkpoint.phase === "finished")
    .map((item) => item.pass);
  const latestCompletedPass = completedPasses.length > 0 ? Math.max(...completedPasses) : 0;
  const nextPass = resumable.length > 0 ? resumable[0].pass : latestCompletedPass + 1;

  return { all, invalid, resumable, latestCompletedPass, nextPass };
}

function stableSignature(payload) {
  return JSON.stringify({
    workflowRunId: payload.workflowRunId,
    input: payload.input,
    checkpoint: payload.checkpoint,
    stepStates: payload.stepStates,
  });
}

// Checkpoint persistence: validates payload, skips unchanged writes, backs up
// the previous valid checkpoint, and writes atomically via temp file + rename.
export function saveCheckpoint(dir, workflowRunId, checkpoint, input, meta = {}) {
  if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) {
    throw new Error("Refusing to persist invalid checkpoint payload.");
  }
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "checkpoint.json");
  const safeInput = sanitizeInput(input);
  const stepStates = meta.stepStates && typeof meta.stepStates === "object"
    ? meta.stepStates
    : normalizeStepStates(null, checkpoint);

  const payload = {
    version: CHECKPOINT_VERSION,
    workflowId: meta.workflowId ?? WORKFLOW_ID,
    workflowRunId: workflowRunId ?? null,
    repo: safeInput?.repo ?? null,
    pass: Number.isInteger(meta.pass) && meta.pass >= 1 ? meta.pass : 1,
    updatedAt: meta.updatedAt ?? new Date().toISOString(),
    input: safeInput,
    stepStates,
    checkpoint,
  };

  if (existsSync(file)) {
    const existing = parseCheckpointFile(file);
    if (existing.ok) {
      if (stableSignature(existing.record) === stableSignature(payload)) {
        return file; // skip redundant identical write
      }
      const bakTmp = `${file}.bak.tmp`;
      copyFileSync(file, bakTmp);
      renameSync(bakTmp, `${file}.bak`);
    }
  }

  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(payload));
  renameSync(tmp, file);
  return file;
}

export function checkpointSaver(dir, input, meta = {}) {
  mkdirSync(dir, { recursive: true });
  const stepStates = meta.stepStates ? { ...meta.stepStates } : {};
  return (event) => {
    if (event.kind === "workflow.step.started" && event.nodeId) {
      const prev = stepStates[event.nodeId] ?? { attempts: 0 };
      stepStates[event.nodeId] = {
        ...prev,
        status: "running",
        attempts: (prev.attempts ?? 0) + 1,
        startedAt: new Date().toISOString(),
        error: null,
      };
      return;
    }
    if (event.kind === "workflow.step.finished" && event.nodeId) {
      const prev = stepStates[event.nodeId] ?? { attempts: 1 };
      stepStates[event.nodeId] = {
        ...prev,
        status: "succeeded",
        finishedAt: new Date().toISOString(),
        error: null,
      };
      return;
    }
    if (event.kind === "workflow.step.failed" && event.nodeId) {
      const prev = stepStates[event.nodeId] ?? { attempts: 1 };
      stepStates[event.nodeId] = {
        ...prev,
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: sanitizeErrorMessage(event.error),
      };
      return;
    }
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    saveCheckpoint(dir, event.workflowRunId, event.checkpoint, input, { ...meta, stepStates });
  };
}

function buildWorkflow() {
  const { defineWorkflow, tool, toolStep, agentStep, agent, inputStep, outputStep } = omega;
  const schema = { type: "object", additionalProperties: true };
  const omegaTools = [
    tool({
      name: "mine_promises",
      description: "Extract and classify promise statements from GitHub issues and PRs, or demo data when repo is null.",
      inputSchema: schema,
      annotations: { readOnly: true, idempotent: true },
      execute: tools.mine_promises,
    }),
    tool({
      name: "verify_promises",
      description: "Verify each mined promise against commit and merged PR evidence.",
      inputSchema: schema,
      annotations: { readOnly: true, idempotent: true },
      execute: tools.verify_promises,
    }),
    tool({
      name: "safe_fixes",
      description: "Propose Tirion fixes for safe broken promises (docs, quality, TODO). Dry run unless apply-fixes is on.",
      inputSchema: schema,
      annotations: { readOnly: false, idempotent: true },
      execute: tools.safe_fixes,
    }),
    tool({
      name: "morning_report",
      description: "Write the honest morning report: kept, broken, in progress, open, and failures.",
      inputSchema: schema,
      annotations: { readOnly: true, idempotent: true },
      execute: tools.morning_report,
    }),
  ];
  const byName = Object.fromEntries(omegaTools.map((t) => [t.name, t]));
  const reviewer = (id, name, instructions) =>
    agent({ id, name, instructions, model: "echo", tools: [] });
  const minerAgent = reviewer("miner", "Miner", "Review the mined promise statements and note anything odd.");
  const verifierAgent = reviewer("verifier", "Verifier", "Review the kept and broken verdicts and note anything uncertain.");
  const fixerAgent = reviewer("fixer", "Fixer", "Review the proposed safe fixes. Nothing merges on its own.");
  const reporterAgent = reviewer("reporter", "Morning Report", "Review the morning report before it is handed over.");

  return defineWorkflow({
    id: WORKFLOW_ID,
    name: "PromiseWatch night shift",
    description: "Mine, verify and take care of promise statements overnight, with checkpoint resume.",
    steps: [
      inputStep("input"),
      toolStep("mine", byName.mine_promises),
      agentStep("miner_agent", minerAgent),
      toolStep("verify", byName.verify_promises, { inputFrom: "nodes.mine" }),
      agentStep("verifier_agent", verifierAgent),
      toolStep("safe_fixes", byName.safe_fixes, { inputFrom: "nodes.verify" }),
      agentStep("fixer_agent", fixerAgent),
      toolStep("morning_report", byName.morning_report, { inputFrom: "nodes.safe_fixes" }),
      agentStep("reporter_agent", reporterAgent),
      outputStep("output"),
    ],
  });
}

let cachedBuiltWorkflow = null;
function getBuiltWorkflow() {
  if (!cachedBuiltWorkflow) cachedBuiltWorkflow = buildWorkflow();
  return cachedBuiltWorkflow;
}

export function createSonarStatusTool() {
  if (!omega) {
    throw new Error(`Omega package @future-agi/omega-core is not available: ${omegaImportError?.message ?? "import failed"}`);
  }
  const { tool } = omega;
  return tool({
    name: "sonar_status",
    description: "Fetch real SonarQube Cloud Quality Gate status, open issues, severity summary, and security hotspots.",
    inputSchema: { type: "object", additionalProperties: true },
    annotations: { readOnly: true, idempotent: true },
    execute: tools.sonar_status,
  });
}

function stepContent(output, nodeId) {
  const step = output.steps.find((s) => s.nodeId === nodeId);
  return unwrap(step?.output);
}

// Run one PromiseWatch pass on Omega. Resumes from checkpointDir/checkpoint.json
// when an unfinished checkpoint for the same workflow identity is present
// (pull-the-plug), unless fresh is set. A finished checkpoint starts a new pass.
export async function runOmegaPass({
  repo = null,
  dryRun = true,
  since = undefined,
  runId = undefined,
  timeoutMs = undefined,
  maxRetries = undefined,
  perPage = undefined,
  maxPages = undefined,
  pass = 1,
  checkpointDir = "runs",
  fresh = false,
  log = () => {},
} = {}) {
  if (!omega) {
    throw new Error(`Omega package @future-agi/omega-core is not available: ${omegaImportError?.message ?? "import failed"}`);
  }
  const { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, ProviderRegistry, echoModel } = omega;
  const built = getBuiltWorkflow();
  const baseInput = {
    repo,
    dryRun,
    ...(since ? { since } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(maxRetries !== undefined ? { maxRetries } : {}),
    ...(perPage !== undefined ? { perPage } : {}),
    ...(maxPages !== undefined ? { maxPages } : {}),
  };
  const checkpointPath = join(checkpointDir, "checkpoint.json");

  let resumeFrom = null;
  let initialStepStates = {};
  if (!fresh) {
    const inspected = inspectCheckpoint(checkpointDir);
    if (inspected.recoveredFromBackup) {
      await log(`omega checkpoint ${checkpointPath} was invalid (${inspected.primaryError}); recovered from backup ${checkpointPath}.bak`);
    } else if (!inspected.ok && inspected.reason !== "missing") {
      await log(`omega checkpoint ${checkpointPath} is unusable (${inspected.reason}); starting a fresh run`);
    }
    if (inspected.ok) {
      const saved = inspected.record;
      if (!isSameWorkflowIdentity(saved, baseInput)) {
        await log(`omega checkpoint in ${checkpointDir} is for a different input, starting a fresh run`);
      } else if (saved.checkpoint.phase === "finished") {
        await log(`omega checkpoint in ${checkpointDir} is finished, starting a fresh pass`);
      } else {
        resumeFrom = saved;
        initialStepStates = saved.stepStates ?? {};
      }
    }
  }

  // Preserve original runId when resuming; generate a new unique ID only for fresh runs.
  const effectiveRunId = resumeFrom
    ? (resumeFrom.input?.runId ?? resumeFrom.workflowRunId ?? runId ?? `pw-${randomUUID().slice(0, 8)}`)
    : (runId ?? `pw-${randomUUID().slice(0, 8)}`);
  const input = { ...baseInput, runId: effectiveRunId };

  const save = checkpointSaver(checkpointDir, input, { pass, stepStates: initialStepStates });
  const onEvent = async (event) => {
    save(event);
    if (event.kind === "workflow.step.started") await log(`omega step started: ${event.nodeId}`);
    if (event.kind === "workflow.step.finished") await log(`omega step finished: ${event.nodeId}`);
    if (event.kind === "workflow.step.failed") {
      await log(`omega step failed: ${event.nodeId}: ${sanitizeErrorMessage(event.error)}`);
    }
    if (event.kind === "workflow.checkpointed" && event.checkpoint) {
      await log(`omega checkpoint saved: superstep ${event.checkpoint.superstep}, phase ${event.checkpoint.phase}, next [${event.checkpoint.nextNodeIds.join(", ")}] -> ${checkpointPath}`);
    }
  };

  const toolRegistry = new ToolRegistry();
  for (const t of built.tools) toolRegistry.register(t);
  toolRegistry.register(createSonarStatusTool());
  const providerRegistry = new ProviderRegistry();
  providerRegistry.register(echoModel()); // keyless, free, never calls tools
  const runtime = new OmegaRuntime({ providers: providerRegistry, tools: toolRegistry });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: built.agents.map((a) => a.spec ?? a),
    journal: false,
    onEvent,
  });

  let output;
  let resumed = false;
  if (resumeFrom) {
    const resumeInput = resumeFrom.input ? { ...input, ...sanitizeInput(resumeFrom.input) } : input;
    await log(`omega resuming from checkpoint ${checkpointPath} (phase ${resumeFrom.checkpoint.phase}, completed [${resumeFrom.checkpoint.completedNodeIds.join(", ")}], next [${resumeFrom.checkpoint.nextNodeIds.join(", ")}])`);
    try {
      output = await runner.resume(built.workflow, { input: resumeInput }, { checkpoint: resumeFrom.checkpoint });
      resumed = true;
    } catch (e) {
      await log(`omega resume failed (${sanitizeErrorMessage(e)}), starting a fresh run instead`);
      output = await runner.run(built.workflow, { input });
    }
  } else {
    output = await runner.run(built.workflow, { input });
  }

  if (!output || typeof output !== "object" || !Array.isArray(output.steps)) {
    throw new Error("Omega workflow returned an unexpected response shape.");
  }

  const reportStep = stepContent(output, "morning_report");
  const verifyStep = stepContent(output, "verify");
  const fixesStep = stepContent(output, "safe_fixes");
  const mineStep = stepContent(output, "mine");
  const checked = dedupePromisesById(reportStep.checked ?? verifyStep.checked ?? []);
  const fixes = dedupeFixes(reportStep.fixes ?? fixesStep.fixes ?? []);
  const fetchedMeta = reportStep.fetchedMeta ?? fixesStep.fetchedMeta ?? verifyStep.fetchedMeta ?? mineStep.fetchedMeta ?? null;
  const reportedRunId = reportStep.runId ?? effectiveRunId;

  return {
    status: output.status,
    workflowId: output.workflowId,
    workflowRunId: output.id,
    runId: reportedRunId,
    pass,
    resumed,
    checkpointPath,
    checkpoints: output.checkpoints,
    steps: output.steps.map((s) => ({ nodeId: s.nodeId, kind: s.kind, status: s.status })),
    checked,
    fixes,
    fetchedMeta,
    failures: reportStep.failures ?? [],
    counts: countsOf(checked),
    report: reportStep.report ?? null,
  };
}
