# PromiseWatch

Night Shift hackathon project (WeMakeDevs, Dec 17 to 23, 2026, closes Dec 23, 11:59 PM IST).

Every repo is full of promise statements: "will fix by Friday", "add tests before release",
"update the docs", "upgrade Node this month". Nobody checks whether they were kept.
PromiseWatch is a small team of agents that takes care of those promises overnight:
mine them, verify them against real evidence, propose safe fixes, and leave an honest
morning report.

## How it actually works

The agent team runs on **Omega** (Future AGI, `@future-agi/omega-core`). One pass is a real
Omega workflow built with `defineWorkflow` and executed by `AgentWorkflowRunner`
(`src/omega-workflow.mjs`), one step per superstep:

```
input
  -> mine            (Omega tool step: mine_promises)
  -> miner_agent     (Omega agent step)
  -> verify          (Omega tool step: verify_promises)
  -> verifier_agent  (Omega agent step)
  -> safe_fixes      (Omega tool step: safe_fixes, Tirion fix proposals)
  -> fixer_agent     (Omega agent step)
  -> morning_report  (Omega tool step: morning_report)
  -> reporter_agent  (Omega agent step)
  -> output
```

Honest split of the work:

- **Omega owns orchestration and crash safety.** Every superstep checkpoint is saved
  synchronously to `runs/checkpoint.json` (temp file plus rename) inside the runner's
  `onEvent` handler. Kill the process mid-pass, restart the same command, and the pass
  resumes with `runner.resume` from that checkpoint: finished steps are skipped, not
  repeated. That is the pull-the-plug path, and a test covers it.
- **The tools do the deterministic work.** Promise extraction and classification are regex
  rules (`src/promises.mjs`), verification is keyword matching against commit and merged
  PR evidence (`src/verifier.mjs`), fix proposals come from `src/fixer.mjs`, and the
  report from `src/report.mjs`. No model decides kept versus broken.
- **The agent steps run on Omega's keyless echo model** with `tools: []`. The echo model
  only echoes its input, calls no tools, and costs nothing. The agent steps execute for
  real on Omega, but with the echo model they review nothing and decide nothing. Point
  them at a real model later and they can summarize each step; no current result depends
  on a model, and no API key is needed or used.

Agents, in plain terms:

1. **Miner** reads GitHub issues and PRs and extracts promise statements, classified as
   deadline, delivery, quality, docs, dependency, review, or TODO.
2. **Verifier** checks evidence (commits, merged PRs) and marks each promise kept,
   broken, in progress, or open.
3. **Fixer** turns safe broken promises (docs, quality, TODO) into fix proposals for
   Tirion, Sonar's coding agent. Nothing merges on its own. Without `--apply-fixes`
   every fix is a dry-run proposal and Tirion is never invoked.
4. **Morning Report** writes an honest handover: kept, broken, in progress, open, and
   what went wrong.

## Run it

Needs Node.js 22.18 or newer.

```bash
npm install
npm test                                                   # unit tests plus the Omega end-to-end test
node src/runner.mjs --demo --omega                         # one Omega pass on demo data
node src/runner.mjs --demo                                 # same, Omega is the default engine
node src/runner.mjs --repo owner/name                      # one Omega pass on a GitHub repo
node src/runner.mjs --repo owner/name --hours 6 --interval-min 30   # unattended night shift on Omega
node src/runner.mjs --demo --no-omega                      # plain fallback path, no Omega
node src/runner.mjs --demo --fresh                         # ignore any saved checkpoint
```

Demo result on the bundled data: 4 promises mined, 2 kept, 2 broken, 1 dry-run fix
proposal. Logs land in `runs/night-shift-<timestamp>.log` with one line per Omega step
and checkpoint, the report in `runs/morning-report.md`, and the Omega checkpoint in
`runs/checkpoint.json` (later night-shift passes use `runs/omega-pass-<n>/checkpoint.json`).

If the Omega package cannot be imported, the runner logs the exact import error and
falls back to the plain in-process path (`runs/state.json` checkpoints), saying clearly
that the run is not on Omega. With `--omega` passed explicitly it fails instead of
falling back. Optional: `GITHUB_TOKEN` raises GitHub API rate limits for `--repo` runs
(see `.env.example`). `--apply-fixes` lets the Fixer actually call `tirion --prompt`;
without it, fixes are dry-run proposals.

## Current state, exactly (2026-12-20)

What is true today:

- Omega execution is real and wired into the runner default path, including the
  `--hours` night-shift path. Demo pass and checkpoint resume both verified by running
  them, and covered by `test/omega.test.mjs`.
- Tirion 0.5.0 is installed on the build machine, but **no model is connected to it and
  Tirion has not built any part of this project yet.** The Fixer only prepares Tirion
  prompts; `--apply-fixes` has not been run against a signed-in Tirion.
- **SonarQube has not been set up and no quality gate has passed.** Nothing in this repo
  should be read as claiming a green SonarQube gate.
- This repo is local only. No public GitHub repo exists yet.
- Night Shift registration status is unconfirmed, and no 6 hour unattended run or demo
  video exists yet.

## Remaining Night Shift qualification checklist

Per the official Night Shift page, qualifying needs all of: project built with Tirion,
agents running on Omega, a 6 hour unattended run log, the pull-the-plug test, a passing
SonarQube quality gate, and a demo video of 3 minutes or less showing Tirion building
the project, the agents at work, and pull-the-plug. Closes Dec 23, 11:59 PM IST.

- [x] Agents run on Omega (workflow, agent steps, checkpoint resume; echo model, no key)
- [x] Pull-the-plug resume implemented and tested locally
- [ ] Public repo (needs explicit approval before creating or pushing anything)
- [ ] Tirion model sign-in, then a real visible commit built by Tirion in a Tirion session
- [ ] SonarQube project set up and quality gate passing on main
- [ ] 6 hour unattended run with timestamped log in `runs/`
- [ ] Demo video, 3 minutes or less: Tirion building, agents at work, pull-the-plug
- [ ] Night Shift registration confirmed, and feedback form submitted

## Built with

- Omega (Future AGI) for the long-running agent team: workflow, agent steps, checkpoints
- Tirion (Sonar coding agent) as the intended fix worker; installed, not yet signed in,
  and not yet used to build this project (see Current state above)
- Node.js 22.18+, deterministic core with no model calls
