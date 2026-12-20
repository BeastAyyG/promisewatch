// Omega layer: the PromiseWatch agent team runs as a real Omega workflow.
//
// How it actually works, honestly:
// - Omega (Future AGI, @future-agi/omega-core) owns orchestration: defineWorkflow
//   builds the graph, AgentWorkflowRunner executes it one step per superstep,
//   and every superstep checkpoint is saved to disk synchronously in onEvent
//   (temp file plus rename, the cookbook 39 pattern). Restarting with a
//   checkpoint present resumes with runner.resume, so finished steps are
//   skipped, not repeated. That is the pull-the-plug path.
// - The work inside each step is deterministic code from promises.mjs,
//   verifier.mjs, fixer.mjs and report.mjs, exposed to Omega as tools
//   (mine_promises, verify_promises, safe_fixes, morning_report). Promise
//   extraction, classification and verification are regex and keyword rules,
//   not model calls.
// - Between tool steps, Omega agent steps (miner, verifier, fixer, reporter)
//   run on the keyless echo model with tools: []. The echo model only echoes
//   its input; it decides nothing and calls no tools. It exists so the agent
//   steps execute for real with no API key and no spend. Point the agents at
//   a real model later and they can summarize each step, but nothing in the
//   current results depends on a model.
import { readFileSync, renameSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { extractPromises, dedupe } from "./promises.mjs";
import { verify, isSafeToAutoFix } from "./verifier.mjs";
import { proposeFix } from "./fixer.mjs";
import { morningReport } from "./report.mjs";
import { fetchRepo } from "./github.mjs";
import { getSonarStatus } from "./sonar.mjs";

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

// Plain tool implementations. Each is idempotent: rerunning after a kill is
// safe because promise ids are stable (source id plus index) and fixes are
// proposals unless --apply-fixes was passed. State is carried forward in the
// return value so later steps (and a resumed run) have everything they need.
export const tools = {
  mine_promises: async (rawInput) => {
    const input = unwrap(rawInput);
    const repo = input.repo ?? null;
    const data = repo
      ? await fetchRepo(repo)
      : JSON.parse(readFileSync("examples/demo-repo.json", "utf8"));
    const promises = dedupe(data.sources.flatMap(extractPromises));
    return { repo, dryRun: input.dryRun !== false, promises, evidence: data.evidence ?? [] };
  },
  verify_promises: async (rawInput) => {
    const input = unwrap(rawInput);
    const checked = (input.promises ?? []).map((p) => verify(p, input.evidence ?? []));
    return { repo: input.repo ?? null, dryRun: input.dryRun !== false, checked, counts: countsOf(checked) };
  },
  safe_fixes: async (rawInput) => {
    const input = unwrap(rawInput);
    const checked = input.checked ?? [];
    const dryRun = input.dryRun !== false;
    const fixes = [];
    const failures = [];
    for (const p of checked.filter(isSafeToAutoFix)) {
      try {
        fixes.push(await proposeFix(p, { dryRun }));
      } catch (e) {
        failures.push(`Tirion fix failed for "${p.text}": ${e.message}`);
      }
    }
    return { repo: input.repo ?? null, dryRun, checked, counts: countsOf(checked), fixes, failures };
  },
  morning_report: async (rawInput) => {
    const input = unwrap(rawInput);
    const checked = input.checked ?? [];
    const report = morningReport(checked, {
      repo: input.repo ?? "demo",
      failures: input.failures ?? [],
    });
    return {
      repo: input.repo ?? null,
      checked,
      counts: countsOf(checked),
      fixes: input.fixes ?? [],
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
    id: "promisewatch-night",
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
    resume: "checkpoint.json saved after every superstep; restart resumes, finished steps never repeat",
    omegaAvailable,
  };
}

// Checkpoint persistence: synchronous temp file plus rename inside onEvent,
// so a kill between supersteps never leaves a torn checkpoint behind.
export function saveCheckpoint(dir, workflowRunId, checkpoint, input) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "checkpoint.json");
  writeFileSync(`${file}.tmp`, JSON.stringify({ workflowRunId, input: input ?? null, checkpoint }));
  renameSync(`${file}.tmp`, file);
  return file;
}

export function checkpointSaver(dir, input) {
  mkdirSync(dir, { recursive: true });
  return (event) => {
    if (event.kind !== "workflow.checkpointed" || !event.checkpoint) return;
    saveCheckpoint(dir, event.workflowRunId, event.checkpoint, input);
  };
}

export function loadCheckpoint(dir) {
  const file = join(dir, "checkpoint.json");
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8"));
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
  // Echo model, no tools: these agent steps execute on Omega for real, but
  // with the echo model they only echo the previous step output. They make
  // no decisions; the deterministic tools above do the work.
  const reviewer = (id, name, instructions) =>
    agent({ id, name, instructions, model: "echo", tools: [] });
  const minerAgent = reviewer("miner", "Miner", "Review the mined promise statements and note anything odd.");
  const verifierAgent = reviewer("verifier", "Verifier", "Review the kept and broken verdicts and note anything uncertain.");
  const fixerAgent = reviewer("fixer", "Fixer", "Review the proposed safe fixes. Nothing merges on its own.");
  const reporterAgent = reviewer("reporter", "Morning Report", "Review the morning report before it is handed over.");

  // Sequential graph, one step per superstep. Tool steps after an agent step
  // take their input from the earlier tool step (inputFrom), because the
  // agent step output is model text, not the structured tool result.
  return defineWorkflow({
    id: "promisewatch-night",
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
// when an unfinished checkpoint for the same input is present (pull-the-plug),
// unless fresh is set. A finished checkpoint starts a new pass, which is what
// repeated night-shift passes want.
export async function runOmegaPass({
  repo = null,
  dryRun = true,
  checkpointDir = "runs",
  fresh = false,
  log = () => {},
} = {}) {
  if (!omega) {
    throw new Error(`Omega package @future-agi/omega-core is not available: ${omegaImportError?.message ?? "import failed"}`);
  }
  const { AgentWorkflowRunner, OmegaRuntime, ToolRegistry, ProviderRegistry, echoModel } = omega;
  const built = buildWorkflow();
  const input = { repo, dryRun };
  const checkpointPath = join(checkpointDir, "checkpoint.json");

  const save = checkpointSaver(checkpointDir, input);
  // onEvent is awaited by the runner, so checkpoint writes and log lines
  // land in order before the next superstep starts.
  const onEvent = async (event) => {
    save(event);
    if (event.kind === "workflow.step.started") await log(`omega step started: ${event.nodeId}`);
    if (event.kind === "workflow.step.finished") await log(`omega step finished: ${event.nodeId}`);
    if (event.kind === "workflow.step.failed") await log(`omega step failed: ${event.nodeId}: ${event.error ?? "unknown error"}`);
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
    // No durable tool journal: completed steps are skipped via the workflow
    // checkpoint itself, and every tool here is idempotent if it does rerun.
    journal: false,
    onEvent,
  });

  let resumeFrom = null;
  if (!fresh) {
    const saved = loadCheckpoint(checkpointDir);
    if (saved?.checkpoint) {
      const sameInput = JSON.stringify(saved.input ?? null) === JSON.stringify(input);
      if (!sameInput) {
        await log(`omega checkpoint in ${checkpointDir} is for a different input, starting a fresh run`);
      } else if (saved.checkpoint.phase === "finished") {
        await log(`omega checkpoint in ${checkpointDir} is finished, starting a fresh pass`);
      } else {
        resumeFrom = saved;
      }
    }
  }

  let output;
  let resumed = false;
  if (resumeFrom) {
    await log(`omega resuming from checkpoint ${checkpointPath} (phase ${resumeFrom.checkpoint.phase}, completed [${resumeFrom.checkpoint.completedNodeIds.join(", ")}], next [${resumeFrom.checkpoint.nextNodeIds.join(", ")}])`);
    try {
      output = await runner.resume(built.workflow, { input }, { checkpoint: resumeFrom.checkpoint });
      resumed = true;
    } catch (e) {
      await log(`omega resume failed (${e.message}), starting a fresh run instead`);
      output = await runner.run(built.workflow, { input });
    }
  } else {
    output = await runner.run(built.workflow, { input });
  }

  const reportStep = stepContent(output, "morning_report");
  const checked = reportStep.checked ?? stepContent(output, "verify").checked ?? [];
  const fixes = reportStep.fixes ?? stepContent(output, "safe_fixes").fixes ?? [];
  return {
    status: output.status,
    workflowId: output.workflowId,
    workflowRunId: output.id,
    resumed,
    checkpointPath,
    checkpoints: output.checkpoints,
    steps: output.steps.map((s) => ({ nodeId: s.nodeId, kind: s.kind, status: s.status })),
    checked,
    fixes,
    failures: reportStep.failures ?? [],
    counts: countsOf(checked),
    report: reportStep.report ?? null,
  };
}
