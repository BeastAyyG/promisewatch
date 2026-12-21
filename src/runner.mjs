// PromiseWatch night shift runner.
//
// Single scheduler: runSupervisedCycles() in src/supervisor.mjs owns multi-cycle
// execution, drift-compensated intervals, persistent supervisor state, bounded
// retries, rate-limit pauses, circuit breaker, and automatic JSONL journaling.
//
// Default path: each cycle runs on Omega (src/omega-workflow.mjs) with atomic
// checkpointing and resume. Fallback: --no-omega runs the plain in-process path
// with runs/state.json checkpoints.
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { extractPromises, dedupe } from "./promises.mjs";
import { verify, isSafeToAutoFix } from "./verifier.mjs";
import { proposeFix, redactSensitiveContent } from "./fixer.mjs";
import { morningReport } from "./report.mjs";
import { loadState, saveState, step, getRepoFetchState, recordRepoFetchSuccess } from "./state.mjs";
import { fetchRepo } from "./github.mjs";
import { hasLiveModelEnv, resolveModelProvider } from "./model-provider.mjs";
import { createRunJournal, defaultJournalPath } from "./journal.mjs";
import { acquireRunLock } from "./lock.mjs";
import { loadSupervisorState, runSupervisedCycles } from "./supervisor.mjs";
import {
  EXIT_CODES,
  classifyExitCode,
  formatHelp,
  getPackageVersion,
  loadRuntimeConfig,
  parseStructuredArgs,
} from "./config.mjs";
import {
  omegaAvailable,
  omegaImportError,
  runOmegaPass,
  discoverCheckpoints,
  checkpointDirForPass,
} from "./omega-workflow.mjs";

export { EXIT_CODES, getPackageVersion, formatHelp, loadRuntimeConfig };

// Backward-compatible export preserving the prior return shape for callers/tests.
export function parseArgs(argv = process.argv.slice(2)) {
  return parseStructuredArgs(argv);
}

function createAbortableSleep() {
  let timer = null;
  let cancel = null;
  return {
    sleep(ms) {
      return new Promise((resolveSleep) => {
        cancel = () => {
          if (timer) clearTimeout(timer);
          timer = null;
          resolveSleep();
        };
        timer = setTimeout(() => {
          timer = null;
          cancel = null;
          resolveSleep();
        }, ms);
      });
    },
    abort() {
      if (cancel) cancel();
    },
  };
}

export async function runCli(argv = process.argv.slice(2), options = {}) {
  const signalTarget = options.signalTarget ?? process;
  let config;
  try {
    const rawArgs = parseStructuredArgs(argv);
    config = loadRuntimeConfig(rawArgs, options.env ?? process.env);
  } catch (err) {
    const msg = redactSensitiveContent(err?.message ?? "Invalid arguments");
    console.error(`Error: ${msg}`);
    return { exitCode: EXIT_CODES.INVALID_ARGS, error: msg, interrupted: false };
  }

  if (config.help) {
    console.log(formatHelp());
    return { exitCode: EXIT_CODES.OK, interrupted: false };
  }
  if (config.version) {
    console.log(getPackageVersion());
    return { exitCode: EXIT_CODES.OK, interrupted: false };
  }

  const sleeper = createAbortableSleep();
  const sleep = options.sleepFn ?? ((ms) => sleeper.sleep(ms));
  let shuttingDown = false;
  let shutdownSignal = null;

  const onShutdownSignal = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownSignal = sig;
    sleeper.abort();
    console.error(`${new Date().toISOString()} [WARN] received ${sig}; stopping after active step and saving state`);
  };

  signalTarget.on("SIGINT", onShutdownSignal);
  signalTarget.on("SIGTERM", onShutdownSignal);

  let useOmega = config.useOmega;
  if (useOmega && !omegaAvailable) {
    signalTarget.off?.("SIGINT", onShutdownSignal);
    signalTarget.off?.("SIGTERM", onShutdownSignal);
    const msg = `Omega package @future-agi/omega-core failed to import: ${omegaImportError?.message ?? "unknown error"}`;
    if (config.explicitOmega) {
      console.error(`${msg}\n--omega was requested explicitly, so not falling back. Run npm install first.`);
      return { exitCode: EXIT_CODES.FAILURE, error: msg, interrupted: false };
    }
    console.error(`${msg}\nFalling back to the plain (non-Omega) path. This run does NOT run on Omega.`);
    useOmega = false;
    signalTarget.on("SIGINT", onShutdownSignal);
    signalTarget.on("SIGTERM", onShutdownSignal);
  }

  const env = options.env ?? process.env;
  let modelMode = config.modelMode;
  let modelId = "echo";
  if (useOmega) {
    if (modelMode === "live") {
      try {
        const probe = resolveModelProvider({
          mode: "live",
          env,
          modelType: config.modelType ?? undefined,
          model: config.model ?? undefined,
          providerId: config.providerId ?? undefined,
          maxOutputTokens: config.maxOutputTokens,
          customProvider: options.modelProvider,
        });
        modelId = probe.modelName;
      } catch (err) {
        signalTarget.off?.("SIGINT", onShutdownSignal);
        signalTarget.off?.("SIGTERM", onShutdownSignal);
        const msg = redactSensitiveContent(err?.message ?? "Invalid model configuration", env);
        console.error(`Error: ${msg}`);
        return { exitCode: EXIT_CODES.INVALID_ARGS, error: msg, interrupted: false };
      }
    } else if (modelMode === "auto") {
      if (options.modelProvider || hasLiveModelEnv(env)) {
        modelMode = "live";
        modelId = options.modelProvider?.id ?? config.model ?? env.OMEGA_MODEL ?? "live";
      } else {
        modelMode = "echo";
      }
    }
  }

  let logPath = null;
  let journal = null;
  let lock = null;
  let state = null;
  const failures = [];
  const errorObjects = [];
  let passesExecuted = 0;
  let lastRunId = null;

  async function writeLog(level, msg) {
    if (level === "DEBUG" && !config.verbose) return;
    const safeMsg = redactSensitiveContent(msg, env);
    const prefix = level === "INFO" ? "" : `[${level}] `;
    const line = `${new Date().toISOString()} ${prefix}${safeMsg}`;
    if (level === "ERROR") console.error(line);
    else console.log(line);
    if (logPath) await appendFile(logPath, `${line}\n`);
  }
  const log = (msg) => writeLog("INFO", msg);
  const warn = (msg) => writeLog("WARN", msg);
  const logError = (msg) => writeLog("ERROR", msg);
  const debug = (msg) => writeLog("DEBUG", msg);

  const { repo, dryRun, fresh } = config;
  const enableSonar = config.enableSonar !== null
    ? config.enableSonar
    : Boolean(env.SONAR_TOKEN && env.SONAR_ORG && env.SONAR_PROJECT_KEY);

  async function oneOmegaPass(pass, cycleCtx = {}) {
    const checkpointDir = checkpointDirForPass("runs", pass);
    const prevFetch = repo && config.incremental ? getRepoFetchState(state, repo) : null;
    const effectiveSince = config.since ?? prevFetch?.lastSuccessfulFetchAt ?? undefined;
    await debug(`omega config pass=${pass} modelMode=${modelMode} modelId=${modelId} maxOutputTokens=${config.maxOutputTokens} timeoutMs=${config.timeoutMs} maxRetries=${config.maxRetries} perPage=${config.perPage} maxPages=${config.maxPages}`);

    const result = await runOmegaPass({
      repo,
      dryRun,
      since: effectiveSince,
      runId: cycleCtx.runId ?? lastRunId ?? undefined,
      cycleId: cycleCtx.cycleId ?? null,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      perPage: config.perPage,
      maxPages: config.maxPages,
      pass,
      checkpointDir,
      fresh,
      modelMode,
      modelProvider: options.modelProvider ?? null,
      modelOptions: {
        modelType: config.modelType ?? undefined,
        model: config.model ?? undefined,
        providerId: config.providerId ?? undefined,
        maxOutputTokens: config.maxOutputTokens,
        minRequestIntervalMs: config.modelMinIntervalMs,
      },
      enableSonar,
      previousSnapshot: cycleCtx.previousSnapshot ?? null,
      deadlineMs: cycleCtx.deadlineMs ?? Infinity,
      lastModelCallAtMs: cycleCtx.lastModelCallAtMs ?? null,
      sleepFn: sleep,
      isShuttingDown: () => shuttingDown,
      journal: cycleCtx.journal ?? journal,
      env,
      log,
    });
    lastRunId = result.runId ?? result.workflowRunId ?? lastRunId;
    const c = result.counts;
    await log(
      `omega pass ${pass} ${result.status} (workflowRunId=${result.workflowRunId}, runId=${lastRunId}, modelMode=${result.modelMode}, resumed=${result.resumed}): ` +
      `mined ${c.mined} promises, kept ${c.kept}, broken ${c.broken}, in progress ${c.inProgress}, open ${c.open}`
    );
    for (const w of result.agentWarnings ?? []) await warn(`agent validation: ${w}`);
    for (const p of result.checked) await log(`[${p.status}] [${p.kind}] ${p.text}`);
    await log(`fix proposals: ${result.fixes.length} (dryRun=${dryRun})`);
    for (const f of result.failures) {
      failures.push(f);
      errorObjects.push({ code: "FAILURE", message: f });
    }
    if (result.report) {
      await writeFile(config.reportPath, result.report);
      await log(`morning report written to ${config.reportPath}`);
    }
    await log(`omega checkpoint evidence: ${result.checkpointPath}`);
    if (result.status !== "succeeded") {
      throw new Error(`omega workflow ended with status ${result.status}`);
    }
    if (repo && result.fetchedMeta?.fetchedAt) {
      const prevMs = prevFetch?.lastSuccessfulFetchAt ? Date.parse(prevFetch.lastSuccessfulFetchAt) : Number.NaN;
      const nextMs = Date.parse(result.fetchedMeta.fetchedAt);
      if (!Number.isFinite(prevMs) || (Number.isFinite(nextMs) && nextMs >= prevMs)) {
        recordRepoFetchSuccess(state, repo, result.fetchedMeta);
        await saveState(config.statePath, state);
      }
    }
    return {
      checked: result.checked,
      counts: result.detailedCounts ?? result.counts,
      tokenUsage: result.tokenUsage ?? null,
      lastModelCallAtMs: result.lastModelCallAtMs ?? null,
    };
  }

  async function onePlainPass(pass) {
    const prefix = `pass-${pass}`;
    const data = await step(state, config.statePath, `${prefix}:fetch`, async () => {
      if (repo) {
        const prevFetch = config.incremental ? getRepoFetchState(state, repo) : null;
        const effectiveSince = config.since ?? prevFetch?.lastSuccessfulFetchAt ?? undefined;
        const result = await fetchRepo(repo, {
          since: effectiveSince,
          timeoutMs: config.timeoutMs,
          maxRetries: config.maxRetries,
          perPage: config.perPage,
          maxPages: config.maxPages,
        });
        recordRepoFetchSuccess(state, repo, result.meta);
        return result;
      }
      return JSON.parse(await readFile("examples/demo-repo.json", "utf8"));
    }, log);

    const promises = await step(state, config.statePath, `${prefix}:mine`, async () =>
      dedupe(data.sources.flatMap(extractPromises)), log);
    await log(`mined ${promises.length} promise statements`);

    const checked = await step(state, config.statePath, `${prefix}:verify`, async () =>
      promises.map((p) => verify(p, data.evidence)), log);
    for (const p of checked) await log(`[${p.status}] [${p.kind}] ${p.text}`);

    const fixes = await step(state, config.statePath, `${prefix}:fix`, async () => {
      const safe = checked.filter(isSafeToAutoFix);
      const out = [];
      for (const p of safe) {
        try { out.push(await proposeFix(p, { dryRun })); }
        catch (e) {
          const msg = `Tirion fix failed for "${p.text}": ${redactSensitiveContent(e.message, env)}`;
          failures.push(msg);
          errorObjects.push(e);
        }
      }
      return out;
    }, log);
    await log(`fix proposals: ${fixes.length} (dryRun=${dryRun})`);

    const report = morningReport(checked, {
      runId: state.runId,
      repo: repo ?? "demo",
      fixes,
      failures,
    });
    await writeFile(config.reportPath, report);
    await log(`morning report written to ${config.reportPath}`);
    return {
      checked,
      counts: { mined: checked.length },
      tokenUsage: null,
    };
  }

  let resolvedJournalPath = null;
  try {
    await mkdir("runs", { recursive: true });
    await mkdir(dirname(config.resolvedReportPath), { recursive: true });
    lock = await acquireRunLock(config.lockPath);

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    logPath = `runs/night-shift-${stamp}.log`;
    state = await loadState(config.statePath);
    const supervisorStatePath = options.supervisorStatePath ?? join("runs", "supervisor-state.json");
    const existingSupervisor = fresh ? null : await loadSupervisorState(supervisorStatePath);

    let initialNextCycleNumber = null;
    let resumableRunId = null;
    if (useOmega && !fresh) {
      const discovered = discoverCheckpoints("runs", { repo, dryRun });
      for (const bad of discovered.invalid) {
        await warn(`ignoring invalid checkpoint ${bad.file}: ${bad.reason}`);
      }
      if (discovered.resumable.length > 0) {
        initialNextCycleNumber = discovered.resumable[0].pass;
        const cpRec = discovered.resumable[0].record;
        resumableRunId = cpRec?.input?.runId ?? cpRec?.workflowRunId ?? null;
        await log(`omega discovered unfinished checkpoint for pass ${initialNextCycleNumber} at ${discovered.resumable[0].file}`);
      } else if (discovered.latestCompletedPass > 0) {
        initialNextCycleNumber = discovered.nextPass;
      }
    } else if (!useOmega && !fresh && config.hours <= 0) {
      // Preserve single-pass plain-mode step resume via runs/state.json (pass-1:*).
      initialNextCycleNumber = 1;
    }

    // Mint a fresh unique runId for non-resumed sessions; preserve only when genuinely resuming.
    const hasPlainResume = !useOmega && !fresh && Object.keys(state?.done ?? {}).length > 0;
    const isResumingSession = Boolean(existingSupervisor) || Boolean(resumableRunId) || hasPlainResume;
    const sessionRunId = isResumingSession
      ? (resumableRunId ?? existingSupervisor?.runId ?? state.runId)
      : `pw-${randomUUID().slice(0, 8)}`;

    lastRunId = sessionRunId;
    resolvedJournalPath = config.journalPath ?? defaultJournalPath("runs", lastRunId);
    journal = createRunJournal({ path: resolvedJournalPath, runId: lastRunId, env });

    if (useOmega && modelMode === "echo") {
      await warn("running Omega agents in explicit offline-echo mode (deterministic tools only, no LLM reasoning)");
    }

    const runResult = await runSupervisedCycles({
      repo,
      hours: config.hours,
      intervalMin: config.intervalMin,
      maxPasses: config.maxPasses,
      maxCycleRetries: options.maxCycleRetries ?? 0,
      statePath: supervisorStatePath,
      journal,
      runId: lastRunId,
      modelMode,
      modelId,
      fresh,
      initialNextCycleNumber,
      minCooldownMs: 0,
      sleepFn: async (ms) => {
        await log(`sleeping ${Math.round(ms / 60_000)} min, checkpoint saved`);
        await saveState(config.statePath, state);
        await sleep(ms);
      },
      isShuttingDown: () => shuttingDown,
      env,
      onLog: log,
      runCycle: async (cycleCtx) => {
        await log(`night shift pass ${cycleCtx.cycleNumber} starting (repo=${repo ?? "demo"}, engine=${useOmega ? "omega" : "plain-fallback"})`);
        try {
          return useOmega
            ? await oneOmegaPass(cycleCtx.cycleNumber, cycleCtx)
            : await onePlainPass(cycleCtx.cycleNumber);
        } catch (e) {
          const msg = redactSensitiveContent(e?.message ?? String(e), env);
          failures.push(msg);
          errorObjects.push(e);
          await logError(`pass ${cycleCtx.cycleNumber} failed: ${msg}`);
          throw e;
        }
      },
    });

    passesExecuted = runResult.cyclesRun;
    lastRunId = runResult.runId ?? lastRunId;
    if (runResult.interrupted || shuttingDown) {
      shuttingDown = true;
      await saveState(config.statePath, state);
      await warn(`night shift interrupted by ${shutdownSignal ?? "signal"}; state saved for resume`);
    } else {
      await log("night shift finished");
    }
    await journal.flush();
  } catch (err) {
    const msg = redactSensitiveContent(err?.message ?? String(err), env);
    failures.push(msg);
    errorObjects.push(err);
    await logError(msg);
  } finally {
    sleeper.abort();
    signalTarget.off?.("SIGINT", onShutdownSignal);
    signalTarget.off?.("SIGTERM", onShutdownSignal);
    if (lock) await lock.release();
  }

  const exitCode = classifyExitCode(errorObjects, { interrupted: shuttingDown });
  return {
    exitCode,
    logPath,
    journalPath: resolvedJournalPath,
    reportPath: config.reportPath,
    runId: lastRunId,
    passes: passesExecuted,
    failures,
    interrupted: shuttingDown,
  };
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  const result = await runCli(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
