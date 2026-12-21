# Architecture

PromiseWatch separates deterministic promise-monitoring tools from workflow orchestration and CLI lifecycle management.

## Execution Flow

```mermaid
flowchart TB
  CLI["src/runner.mjs<br/>CLI + signals + loop"] --> CFG["src/config.mjs<br/>args, env, EXIT_CODES"]
  CLI --> STATE["src/state.mjs<br/>runs/state.json"]
  CLI --> OMEGA["src/omega-workflow.mjs<br/>AgentWorkflowRunner"]
  CLI -. "--no-omega or<br/>import fallback" .-> PLAIN["In-process plain path<br/>step() checkpoints"]
  OMEGA --> T1["mine_promises"]
  T1 --> T2["verify_promises"]
  T2 --> T3["safe_fixes"]
  T3 --> T4["morning_report"]
  T1 --> GH["src/github.mjs"]
  T1 --> PR["src/promises.mjs"]
  T2 --> VER["src/verifier.mjs"]
  T3 --> FIX["src/fixer.mjs"]
  T4 --> REP["src/report.mjs"]
  PLAIN --> GH
  PLAIN --> PR
  PLAIN --> VER
  PLAIN --> FIX
  PLAIN --> REP
```

## Module Responsibilities

### `src/config.mjs`
- Parses CLI flags with zero external dependencies (`parseStructuredArgs`).
- Rejects positional arguments, unknown options, empty values, boolean flags with `=`, and conflicting flag pairs (`--omega`/`--no-omega`, `--apply-fixes`/`--dry-run`, `--demo`/`--repo`).
- Validates numeric bounds (`hours`, `interval-min`, `max-passes`, `timeout-ms`, `max-retries`, `per-page`, `max-pages`), ISO-8601 `--since`, safe paths (no NUL bytes), and `GITHUB_TOKEN` characters.
- Exports `EXIT_CODES`, `classifyExitCode()`, `formatHelp()`, and `getPackageVersion()` (read from `package.json`).

### `src/runner.mjs`
- Registers `SIGINT` and `SIGTERM` handlers before async startup work so early interrupts are captured.
- Supports injectable `options.sleepFn` and `options.signalTarget` for deterministic testing while preserving the production interval sleep.
- Uses Omega by default; if `@future-agi/omega-core` fails to import, exits `1` when `--omega` was explicit or falls back to the plain path otherwise.
- Discovers unfinished Omega checkpoints before starting the pass loop (unless `--fresh`).
- Writes redacted logs with levels `INFO`, `WARN`, `ERROR`, and `--verbose`-gated `DEBUG` to stdout/stderr and `runs/night-shift-<timestamp>.log`.
- Updates `state.githubFetch[repo]` only after a successful pass whose `fetchedMeta.fetchedAt` is not older than the stored timestamp.

### `src/omega-workflow.mjs`
- Builds a cached `defineWorkflow` graph (`id: "promisewatch-night"`):
  `input -> mine -> miner_agent -> verify -> verifier_agent -> safe_fixes -> fixer_agent -> morning_report -> reporter_agent -> output`.
- Each tool step wraps deterministic module functions and propagates `runId`, `repo`, `dryRun`, and `fetchedMeta` forward.
- `morning_report` resolves `runId` from `input.runId ?? input.workflowRunId ?? "demo"`. On resume, `runOmegaPass` preserves the checkpoint's original `input.runId` (or `workflowRunId`) rather than minting a new ID.
- The four agent steps use Omega's keyless `echo` model with `tools: []`. They run inside Omega but only echo input; they do not classify promises, verify evidence, or generate fixes.
- **Note on `countsOf()`:** `countsOf()` returns `{ mined, kept, broken, inProgress, open }` to preserve compatibility with existing callers/tests (see `test/omega.test.mjs`). The verifier emits `pending` and `overdue` statuses rather than `open`, so `result.report` (built by `src/report.mjs`) reports all five current statuses while `result.counts.open` remains `0` for newly verified promises.

### `src/github.mjs`
- Fetches `/repos/{owner}/{name}/issues`, `/pulls`, and `/commits` concurrently via `Promise.all`.
- Filters pull-request entries out of `/issues` responses so PRs are not double-counted as issues.
- Supports `Link: <...>; rel="next"` pagination with `per_page`/`page` fallback, visited-URL loop protection, item deduplication, `maxPages` bounding, and same-origin URL enforcement (`ensureApiUrl`).
- Uses `AbortController` timeouts per request, retries transient failures (`TIMEOUT`, `NETWORK_ERROR`, `500`, `502`, `503`, `504`, and retryable `429` with `Retry-After`) with exponential backoff + jitter, and refuses to retry `400`, `401`, `403`, `404`, or exhausted `429`.
- Incremental fetching passes `since` to `/issues` and `/commits`, and fetches `/pulls?sort=updated&direction=desc` stopping once a page contains PRs older than `since`.

### `src/promises.mjs`
- Splits Markdown bodies into candidate statements while skipping fenced blocks (` ``` ` / `~~~`), indented code (4 spaces or tab), blockquotes (`>`), HTML comments, and checked task items (`- [x]`).
- Joins soft-wrapped multiline continuation lines unless the previous line ended a sentence and the next starts a standalone commitment or `TODO`/`FIXME`/`XXX` marker.
- Filters questions, negations, suggestions, historical descriptions, and already-completed verbs/prefixes.
- Classifies into `deadline`, `delivery`, `quality`, `docs`, `dependency`, `review`, or `todo` (first matching pattern wins).
- Generates stable IDs as `<sourceId>:<sha256-12>` (appending `:<occurrence>` for duplicate statements inside the same source) and extracts `deadlineText` and `deadlineAt` independently.

### `src/verifier.mjs`
- Deterministic lexical, structural, and temporal scorer (no LLM calls).
- Scores word-boundary token overlap across title (`0.85`), files (`0.35`), and body (`0.45`), plus explicit closing references (`>= 0.85`) and mention references (`>= 0.5`).
- Caps body-only matches without a closing reference below `0.6`, so they cannot mark a promise `kept`.
- Ignores docs-only evidence for `quality`/`dependency`/`delivery`/`todo` promises and test-only evidence for `docs`/`dependency` promises.
- Open PRs never establish `kept`; bare commits without `completed`, `closesPromise`, or a closing ref yield `in-progress`.
- Without qualifying evidence, evaluates only explicit normalized `deadlineAt` (`> 7` days past → `broken`, `<= 7` days past → `overdue`, otherwise `pending`). Never uses `updatedAt`.

### `src/fixer.mjs`
- Validates target repo roots, sanitizes untrusted GitHub fields, restricts Tirion's environment and CLI flags, enforces timeouts and output-size limits, and validates diff header paths before returning proposals. See [docs/security.md](security.md).

### `src/report.mjs`
- Reuses verifier fields without re-verifying or mutating caller inputs.
- Deduplicates promises and fixes, maps legacy `open`/missing statuses to `pending`, calculates `daysOverdue` strictly from valid explicit `deadlineAt` values, escapes Markdown control characters, filters URLs to `http:`/`https:`, and redacts secrets.

### `src/state.mjs`
- Provides atomic JSON persistence (`writeFile` to `<path>.tmp`, then `rename`), plain-mode `step()` skipping, and `getRepoFetchState()` / `recordRepoFetchSuccess()`.

## Checkpoint Format & Recovery

Omega checkpoints (`CHECKPOINT_VERSION = 1`) are stored in:
- Pass 1: `runs/checkpoint.json` (backup: `runs/checkpoint.json.bak`)
- Pass `n >= 2`: `runs/omega-pass-<n>/checkpoint.json`

Each record contains: `version`, `workflowId`, `workflowRunId`, `repo`, `pass`, `updatedAt`, sanitized `input` (sensitive keys matching `/token|authorization|secret|password|apikey|api_key/i` stripped), `stepStates` (persisted `running` normalized to `interrupted` on load), and Omega's `checkpoint` object.

Persistence rules:
1. Invalid/non-object checkpoint payloads are rejected.
2. Identical state signatures skip disk writes.
3. Prior valid `checkpoint.json` is atomically copied to `checkpoint.json.bak` before replacing the primary via `.tmp` + rename.
4. `inspectCheckpoint()` falls back to `.bak` if primary is missing, corrupt, or has an unsupported version.
5. `discoverCheckpoints()` matches workflow identity (`repo` and `dryRun`), collects invalid directories in `.invalid`, and selects the highest unfinished pass to resume.
6. If `runner.resume()` throws, `runOmegaPass()` logs the redacted error and starts a fresh run instead of crashing without output.
