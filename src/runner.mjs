// PromiseWatch night shift runner.
//
// Default path: the agent team runs on Omega (see src/omega-workflow.mjs).
// Omega executes mine -> verify -> safe_fixes -> morning_report tool steps
// with miner, verifier, fixer and reporter agent steps between them, and
// checkpoints after every superstep to runs/checkpoint.json. Kill the
// process mid-pass, restart the same command, and the pass resumes from the
// checkpoint instead of repeating finished steps (pull-the-plug).
//
// The agent model is Omega's keyless echo model: it only echoes its input,
// decides nothing, and costs nothing. Extraction, classification and
// verification are deterministic tools. Fixes are Tirion proposals, dry run
// unless --apply-fixes is passed.
//
// Fallback: --no-omega runs the plain in-process path with runs/state.json
// checkpoints. If the Omega package cannot be imported, the runner logs the
// exact import error and falls back to that path, unless --omega was passed
// explicitly, in which case it fails loudly instead of pretending.
//
// Usage:
//   node src/runner.mjs --demo --omega         one Omega pass on demo data
//   node src/runner.mjs --demo                 same (Omega is the default)
//   node src/runner.mjs --repo owner/name      one Omega pass on a GitHub repo
//   node src/runner.mjs --repo owner/name --hours 6 --interval-min 30
//                                              unattended night shift on Omega,
//                                              timestamped log in runs/
//   node src/runner.mjs --demo --no-omega      plain fallback path, no Omega
//   node src/runner.mjs --demo --fresh         ignore any saved checkpoint
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { extractPromises, dedupe } from "./promises.mjs";
import { verify, isSafeToAutoFix } from "./verifier.mjs";
import { proposeFix } from "./fixer.mjs";
import { morningReport } from "./report.mjs";
import { loadState, saveState, step, getRepoFetchState, recordRepoFetchSuccess } from "./state.mjs";
import { fetchRepo } from "./github.mjs";
import {
  omegaAvailable,
  omegaImportError,
  runOmegaPass,
  discoverCheckpoints,
  checkpointDirForPass,
} from "./omega-workflow.mjs";

export function parseArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(
    argv.join(" ").split("--").filter(Boolean)
      .map((s) => { const [k, ...v] = s.trim().split(/\s+/); return [k, v.join(" ") || true]; })
  );
}

export async function runCli(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const repo = args.repo || null;
  const hours = Number(args.hours || 0);
  const intervalMin = Number(args["interval-min"] || 30);
  const dryRun = !args["apply-fixes"];
  const fresh = Boolean(args.fresh);

  let useOmega = !args["no-omega"];
  if (useOmega && !omegaAvailable) {
    const msg = `Omega package @future-agi/omega-core failed to import: ${omegaImportError?.message ?? "unknown error"}`;
    if (args.omega) {
      console.error(`${msg}\n--omega was requested explicitly, so not falling back. Run npm install first.`);
      process.exit(1);
    }
    console.error(`${msg}\nFalling back to the plain (non-Omega) path. This run does NOT run on Omega.`);
    useOmega = false;
  }

  await mkdir("runs", { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logPath = `runs/night-shift-${stamp}.log`;
  const statePath = args.state || "runs/state.json";
  const state = await loadState(statePath);
  const failures = [];

  async function log(msg) {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    await appendFile(logPath, line + "\n");
  }

  // One pass on Omega. Pass 1 checkpoints to runs/checkpoint.json, later
  // passes to runs/omega-pass-<n>/checkpoint.json. On restart, discovery finds
  // any unfinished pass so we resume it instead of restarting at pass 1.
  async function oneOmegaPass(pass) {
    const checkpointDir = checkpointDirForPass("runs", pass);
    const prevFetch = repo ? getRepoFetchState(state, repo) : null;
    const result = await runOmegaPass({
      repo,
      dryRun,
      since: prevFetch?.lastSuccessfulFetchAt ?? undefined,
      pass,
      checkpointDir,
      fresh,
      log,
    });
    const c = result.counts;
    await log(
      `omega pass ${pass} ${result.status} (workflowRunId=${result.workflowRunId}, resumed=${result.resumed}): ` +
      `mined ${c.mined} promises, kept ${c.kept}, broken ${c.broken}, in progress ${c.inProgress}, open ${c.open}`
    );
    for (const p of result.checked) await log(`[${p.status}] [${p.kind}] ${p.text}`);
    await log(`fix proposals: ${result.fixes.length} (dryRun=${dryRun})`);
    for (const f of result.failures) failures.push(f);
    if (result.report) {
      await writeFile("runs/morning-report.md", result.report);
      await log("morning report written to runs/morning-report.md");
    }
    await log(`omega checkpoint evidence: ${result.checkpointPath}`);
    if (result.status !== "succeeded") {
      throw new Error(`omega workflow ended with status ${result.status}`);
    }
    if (repo && result.fetchedMeta?.fetchedAt) {
      const prevMs = prevFetch?.lastSuccessfulFetchAt ? Date.parse(prevFetch.lastSuccessfulFetchAt) : NaN;
      const nextMs = Date.parse(result.fetchedMeta.fetchedAt);
      if (!Number.isFinite(prevMs) || (Number.isFinite(nextMs) && nextMs >= prevMs)) {
        recordRepoFetchSuccess(state, repo, result.fetchedMeta);
        await saveState(statePath, state);
      }
    }
    return result.checked;
  }

  // Plain fallback path (no Omega), kept for machines without the package.
  async function onePlainPass(pass) {
    const prefix = `pass-${pass}`;
    const data = await step(state, statePath, `${prefix}:fetch`, async () => {
      if (repo) {
        const prevFetch = getRepoFetchState(state, repo);
        const result = await fetchRepo(repo, {
          since: prevFetch?.lastSuccessfulFetchAt ?? undefined,
        });
        // Recorded only after fetchRepo succeeds; step() persists state atomically.
        recordRepoFetchSuccess(state, repo, result.meta);
        return result;
      }
      return JSON.parse(await readFile("examples/demo-repo.json", "utf8"));
    }, log);

    const promises = await step(state, statePath, `${prefix}:mine`, async () =>
      dedupe(data.sources.flatMap(extractPromises)), log);
    await log(`mined ${promises.length} promise statements`);

    const checked = await step(state, statePath, `${prefix}:verify`, async () =>
      promises.map((p) => verify(p, data.evidence)), log);
    for (const p of checked) await log(`[${p.status}] [${p.kind}] ${p.text}`);

    const fixes = await step(state, statePath, `${prefix}:fix`, async () => {
      const safe = checked.filter(isSafeToAutoFix);
      const out = [];
      for (const p of safe) {
        try { out.push(await proposeFix(p, { dryRun })); }
        catch (e) { failures.push(`Tirion fix failed for "${p.text}": ${e.message}`); }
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
    await writeFile("runs/morning-report.md", report);
    await log("morning report written to runs/morning-report.md");
    return checked;
  }

  const deadline = Date.now() + hours * 3600_000;
  let pass = 1;
  if (useOmega && !fresh) {
    const discovered = discoverCheckpoints("runs", { repo, dryRun });
    for (const bad of discovered.invalid) {
      await log(`ignoring invalid checkpoint ${bad.file}: ${bad.reason}`);
    }
    if (discovered.resumable.length > 0) {
      pass = discovered.resumable[0].pass;
      await log(`omega discovered unfinished checkpoint for pass ${pass} at ${discovered.resumable[0].file}`);
    } else if (discovered.latestCompletedPass > 0) {
      pass = discovered.nextPass;
    }
  }
  do {
    await log(`night shift pass ${pass} starting (repo=${repo ?? "demo"}, engine=${useOmega ? "omega" : "plain-fallback"})`);
    try {
      if (useOmega) await oneOmegaPass(pass);
      else await onePlainPass(pass);
    } catch (e) { failures.push(e.message); await log(`pass ${pass} failed: ${e.message}`); }
    pass += 1;
    if (Date.now() < deadline) {
      await log(`sleeping ${intervalMin} min, checkpoint saved`);
      await saveState(statePath, state);
      await new Promise((r) => setTimeout(r, intervalMin * 60_000));
    }
  } while (Date.now() < deadline);
  await log("night shift finished");
}

const isMainModule =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMainModule) {
  await runCli(process.argv.slice(2));
}
