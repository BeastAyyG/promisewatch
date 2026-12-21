// PromiseWatch night shift runner.
//
// Default path: the agent team runs on Omega (see src/omega-workflow.mjs).
// Omega executes mine -> verify -> safe_fixes -> morning_report tool steps
// with miner, verifier, fixer and reporter agent steps between them, and
// checkpoints after every superstep to runs/checkpoint.json. Kill the
// process mid-pass, restart, and discovery resumes the latest unfinished pass.
//
// Fallback: --no-omega runs the plain in-process path with runs/state.json
// checkpoints. Supports --help, --version, structured logging, centralized
// runtime config, graceful SIGINT/SIGTERM shutdown, and consistent exit codes.
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { extractPromises, dedupe } from "./promises.mjs";
import { verify, isSafeToAutoFix } from "./verifier.mjs";
import { proposeFix, redactSensitiveContent } from "./fixer.mjs";
import { morningReport } from "./report.mjs";
import { loadState, saveState, step, getRepoFetchState, recordRepoFetchSuccess } from "./state.mjs";
import { fetchRepo } from "./github.mjs";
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
    // Best-effort notice without blocking signal handler.
    console.error(`${new Date().toISOString()} [WARN] received ${sig}; stopping after active step and saving state`);
  };

  // Register signal handlers before async startup work so early SIGINT/SIGTERM are never missed.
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

  let logPath = null;
  let state = null;
  const failures = [];
  const errorObjects = [];
  let passesExecuted = 0;
  let lastRunId = null;

  async function writeLog(level, msg) {
    if (level === "DEBUG" && !config.verbose) return;
    const safeMsg = redactSensitiveContent(msg);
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

  async function oneOmegaPass(pass) {
    const checkpointDir = checkpointDirForPass("runs", pass);
    const prevFetch = repo && config.incremental ? getRepoFetchState(state, repo) : null;
    const effectiveSince = config.since ?? prevFetch?.lastSuccessfulFetchAt ?? undefined;
    await debug(`omega config pass=${pass} timeoutMs=${config.timeoutMs} maxRetries=${config.maxRetries} perPage=${config.perPage} maxPages=${config.maxPages}`);

    const result = await runOmegaPass({
      repo,
      dryRun,
      since: effectiveSince,
      timeoutMs: config.timeoutMs,
      maxRetries: config.maxRetries,
      perPage: config.perPage,
      maxPages: config.maxPages,
      pass,
      checkpointDir,
      fresh,
      log,
    });
    lastRunId = result.runId ?? result.workflowRunId ?? lastRunId;
    const c = result.counts;
    await log(
      `omega pass ${pass} ${result.status} (workflowRunId=${result.workflowRunId}, runId=${lastRunId}, resumed=${result.resumed}): ` +
      `mined ${c.mined} promises, kept ${c.kept}, broken ${c.broken}, in progress ${c.inProgress}, open ${c.open}`
    );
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
    return result.checked;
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
          const msg = `Tirion fix failed for "${p.text}": ${redactSensitiveContent(e.message)}`;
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
    return checked;
  }

  try {
    await mkdir("runs", { recursive: true });
    await mkdir(dirname(config.resolvedReportPath), { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    logPath = `runs/night-shift-${stamp}.log`;
    state = await loadState(config.statePath);
    lastRunId = state.runId;

    const deadline = Date.now() + config.hours * 3600_000;
    let pass = 1;
    if (useOmega && !fresh) {
      const discovered = discoverCheckpoints("runs", { repo, dryRun });
      for (const bad of discovered.invalid) {
        await warn(`ignoring invalid checkpoint ${bad.file}: ${bad.reason}`);
      }
      if (discovered.resumable.length > 0) {
        pass = discovered.resumable[0].pass;
        await log(`omega discovered unfinished checkpoint for pass ${pass} at ${discovered.resumable[0].file}`);
      } else if (discovered.latestCompletedPass > 0) {
        pass = discovered.nextPass;
      }
    }

    do {
      if (shuttingDown) break;
      await log(`night shift pass ${pass} starting (repo=${repo ?? "demo"}, engine=${useOmega ? "omega" : "plain-fallback"})`);
      try {
        if (useOmega) await oneOmegaPass(pass);
        else await onePlainPass(pass);
      } catch (e) {
        const msg = redactSensitiveContent(e?.message ?? String(e));
        failures.push(msg);
        errorObjects.push(e);
        await logError(`pass ${pass} failed: ${msg}`);
      }
      passesExecuted += 1;
      pass += 1;
      if (config.maxPasses !== null && passesExecuted >= config.maxPasses) break;
      if (!shuttingDown && Date.now() < deadline) {
        await log(`sleeping ${config.intervalMin} min, checkpoint saved`);
        await saveState(config.statePath, state);
        await sleep(config.intervalMin * 60_000);
      }
    } while (!shuttingDown && Date.now() < deadline);

    if (shuttingDown) {
      await saveState(config.statePath, state);
      await warn(`night shift interrupted by ${shutdownSignal}; state saved for resume`);
    } else {
      await log("night shift finished");
    }
  } finally {
    sleeper.abort();
    signalTarget.off?.("SIGINT", onShutdownSignal);
    signalTarget.off?.("SIGTERM", onShutdownSignal);
  }

  const exitCode = classifyExitCode(errorObjects, { interrupted: shuttingDown });
  return {
    exitCode,
    logPath,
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
