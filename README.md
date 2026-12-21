# PromiseWatch

PromiseWatch extracts commitment statements from GitHub issues, pull requests, and bundled demo data, checks them against repository evidence (commits and merged PRs), optionally prepares review-only Tirion fix proposals, and writes a Markdown morning report.

It runs on Node.js 22.18+ with deterministic extraction, verification, and reporting modules, orchestrated by a Future AGI Omega workflow (`@future-agi/omega-core`) with crash-safe checkpoint recovery.

## Key Features

- **Promise extraction (`src/promises.mjs`):** Parses issue and PR titles, bodies, Markdown lists, and soft-wrapped multiline statements while filtering fenced code blocks, indented code, blockquotes, HTML comments, checked tasks, questions, negations, suggestions, historical descriptions, and already-completed statements.
- **Explicit deadline extraction:** Preserves original deadline text (`deadlineText`) separately from normalized ISO dates (`deadlineAt`), supporting ISO dates, month-first/day-first dates, and relative phrases (`by Friday`, `this month`, etc.).
- **Evidence-based verification (`src/verifier.mjs`):** Evaluates evidence relevance, completion state, file/category alignment, explicit closing references (`fixes #12`, `closes #12`), and explicit deadlines without treating `updatedAt` as a deadline.
- **Five promise statuses:** `kept`, `in-progress`, `pending`, `overdue`, and `broken` (legacy `open` is mapped to `pending` in reports).
- **Reliable GitHub API client (`src/github.mjs`):** Pagination via `Link` headers and `per_page`/`page`, deduplication across pages, configurable timeouts, bounded retries with jitter, `Retry-After` and `X-RateLimit-*` handling, secret redaction, and incremental fetching via `since`.
- **Omega orchestration and recovery (`src/omega-workflow.mjs`):** Multi-step workflow with atomic `checkpoint.json` persistence, `.bak` backup recovery, version validation, and multi-pass discovery across `runs/` and `runs/omega-pass-<n>/`.
- **Hardened fix proposals (`src/fixer.mjs`):** Dry-run by default; when `--apply-fixes` is enabled, validates canonical repository paths, restricts environment variables, enforces read-only Tirion ask mode with a required OS shell sandbox, validates output paths, and never auto-commits or pushes changes.
- **Evidence-rich reports (`src/report.mjs`):** Deterministic Markdown handover with Executive Summary, health classification (`HEALTHY`, `NEEDS ATTENTION`, `CRITICAL`), escaped untrusted text, clickable `http`/`https` links, separated `AWAITING REVIEW` proposals, and recommended actions.
- **CLI and lifecycle handling (`src/config.mjs`, `src/runner.mjs`):** Validated CLI flags (`--help`, `--version`, conflict detection), centralized runtime configuration, structured logging with `--verbose`, graceful `SIGINT`/`SIGTERM` shutdown, and distinct exit codes.

**Not currently implemented:**
- Automatic patch application, committing, pushing, or PR merging of generated fix proposals.
- Built-in `.env` file loading (use Node's `--env-file=.env` flag when needed).

## Architecture

```mermaid
flowchart LR
  GH["GitHub REST API<br/>(or demo JSON)"] --> GHM["src/github.mjs<br/>paginate, retry, since"]
  GHM --> MINE["mine_promises<br/>src/promises.mjs"]
  MINE --> MA["miner_agent<br/>(Omega echo)"]
  MA --> VER["verify_promises<br/>src/verifier.mjs"]
  VER --> VA["verifier_agent<br/>(Omega echo)"]
  VA --> FIX["safe_fixes<br/>src/fixer.mjs"]
  FIX --> FA["fixer_agent<br/>(Omega echo)"]
  FA --> REP["morning_report<br/>src/report.mjs"]
  REP --> RA["reporter_agent<br/>(Omega echo)"]
  RA --> OUT["Markdown report &<br/>runs/checkpoint.json"]
```

| Module | Responsibility |
|---|---|
| `src/config.mjs` | Structured CLI flag parsing, runtime config validation, `EXIT_CODES`, help text, and version lookup from `package.json`. |
| `src/runner.mjs` | CLI entrypoint, `SIGINT`/`SIGTERM` shutdown, structured logging, Omega/plain mode dispatch, multi-pass loop, and incremental state persistence. |
| `src/omega-workflow.mjs` | Omega `defineWorkflow` graph, deterministic tool wrappers, versioned atomic checkpoints (`.bak` backup), and multi-pass checkpoint discovery/resume. |
| `src/github.mjs` | Paginated GitHub REST client (`issues`, `pulls`, `commits`), timeouts, retries with jitter, rate-limit handling, secret redaction, and `since` filtering. |
| `src/promises.mjs` | Rule-based promise extraction, filtering, classification (`deadline`, `delivery`, `quality`, `docs`, `dependency`, `review`, `todo`), SHA-256 promise IDs, deadlines, and deduplication. |
| `src/verifier.mjs` | Deterministic lexical, structural, and temporal evidence scorer; assigns `kept`, `in-progress`, `pending`, `overdue`, or `broken` with confidence `0–1`, plus `isSafeToAutoFix`. |
| `src/fixer.mjs` | Repository isolation, untrusted-data sanitization, secret redaction, hardened Tirion invocation arguments, and proposal output validation. |
| `src/report.mjs` | Deterministic Markdown morning report builder with health classification, Markdown escaping, safe URL filtering, and secret redaction. |
| `src/model-provider.mjs` | Omega LLM provider factory (`gatewayModel`, `AnthropicMessagesProvider`, `OpenAIResponsesAdaptiveProvider`, `OllamaChatProvider`), timeout/retry/call-cap guards, and fail-fast config validation (no silent fallback to echo). |
| `src/agents.mjs` | Miner, Verifier, and Reporter agent instructions, untrusted-data prompt builders, strict JSON schema validators, evidence citation guardrails, and cycle-delta computation. |
| `src/journal.mjs` | Append-only secret-redacted JSONL execution journal (`runId`, `cycleId`, `agentExecutionId`, `modelId`, durations, token usage, statuses). |
| `src/supervisor.mjs` | Drift-compensated 6-hour scheduler (`15`-min default), bounded retries, rate-limit pauses, circuit breaker, and persistent `runs/supervisor-state.json`. |
| `src/sonar.mjs` | Standalone SonarQube Cloud API client (Quality Gate, paginated open issues, security hotspots, retries, secret redaction). |
| `src/state.mjs` | Atomic JSON state persistence (`runs/state.json`), step-level resume for plain mode, and `state.githubFetch[repo]` incremental fetch metadata. |

**Model-backed vs. offline-echo mode:** When `OMEGA_MODEL_*` credentials are configured (or `--model-mode live` is passed), `miner_agent`, `verifier_agent`, and `reporter_agent` execute real model calls through Omega's `AgentWorkflowRunner` with a shared request scheduler (`PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS`, default `65000` ms to stay clear of Groq Free Tier's `8,000 TPM` window). `fixer_agent` stays review-only (`echo`, zero LLM calls). Every live output is schema-validated and grounded against tool evidence before affecting results. Without credentials (or with `--model-mode echo`), PromiseWatch runs in explicitly labeled `offline-echo` mode (deterministic tools only, zero LLM reasoning). Passing `--model-mode live` without credentials fails fast with exit code `2`. Free-tier model quotas and availability are not guaranteed.

For deeper details, see [docs/architecture.md](docs/architecture.md).

## Installation

**Prerequisites:**
- Node.js `>=22.18`
- Git
- npm
- Optional: `GITHUB_TOKEN` to raise GitHub REST API rate limits for `--repo` scans (public repositories work without it)
- Optional: `tirion` CLI installed and configured if you explicitly run `--apply-fixes`
- Optional: Future AGI Omega packages are already declared in `package.json` (`@future-agi/omega-core`, `@future-agi/omega-memory`, `@future-agi/omega-sdk`) and require no API key in the default echo-model configuration

```bash
git clone <repository-url>
cd promisewatch
npm ci
```

## Configuration

PromiseWatch does **not** automatically read `.env`. Pass `--env-file=.env` to Node if you store settings there:

```bash
cp .env.example .env
node --env-file=.env src/runner.mjs --repo owner/name
```

Key environment variables:

| Variable | Purpose | Default |
|---|---|---|
| `GITHUB_TOKEN` | Optional GitHub token for higher API rate limits and private repos. | Unset |
| `PROMISEWATCH_TIMEOUT_MS` | GitHub API request timeout in ms (`100–300000`). | `10000` |
| `PROMISEWATCH_MAX_RETRIES` | GitHub API retry count (`0–10`). | `2` |

See [docs/configuration.md](docs/configuration.md) for the complete CLI flag, validation, exit-code, and SonarQube configuration reference.

## CLI Usage

Both `--option value` and `--option=value` forms are accepted for value options.

```bash
# Help and version (version is read from package.json)
node src/runner.mjs --help
node src/runner.mjs --version

# Bundled demo data (Omega default) and plain fallback
node src/runner.mjs --demo --omega
node src/runner.mjs --demo --no-omega

# Public repository scan (single pass, dry-run proposals)
node src/runner.mjs --repo owner/name --max-passes 1

# Authenticated repository scan using .env
node --env-file=.env src/runner.mjs --repo owner/name --timeout-ms=5000 --max-retries=2

# Multi-pass loop with explicit dry-run, custom report path, and verbose logs
node src/runner.mjs --repo owner/name --hours 6 --interval-min 30 --max-passes 12 --dry-run --report runs/custom-report.md --verbose

# Ignore saved checkpoints and start fresh
node src/runner.mjs --demo --fresh
```

npm scripts defined in [package.json](package.json):

```bash
npm run demo        # node src/runner.mjs --demo --omega
npm run demo:plain  # node src/runner.mjs --demo --no-omega
npm start           # node src/runner.mjs
npm test            # node --test "test/*.test.mjs"
npm run test:coverage
```

## Promise Verification

PromiseWatch assigns one of five statuses deterministically:

| Status | Meaning |
|---|---|
| `kept` | Strong relevant evidence (`relevance >= 0.6`) with completion proof: merged PR with explicit completion/closing ref, commit with `completed: true` / `closesPromise: true` / closing ref, or other evidence with explicit completion metadata. |
| `in-progress` | Relevant partial evidence (`relevance >= 0.35`) without completion proof—including open PRs, bare commits, or body-only PR mentions. |
| `pending` | No qualifying evidence and either no explicit normalized deadline (`confidence 0.1`) or an explicit deadline still in the future (`confidence 0.2`). |
| `overdue` | No qualifying evidence and an explicit deadline passed by `<= 7` days (`confidence 0.65`). |
| `broken` | No qualifying evidence and an explicit deadline passed by `> 7` days (`confidence 0.7`). |

Verification details:
- **Explicit deadlines only:** `updatedAt` is never substituted for a deadline.
- **Confidence scores:** Values in `[0, 1]` derived deterministically from overlap and explicit completion signals—not calibrated probabilities and not proof.
- **Evidence filtering:** Docs-only changes are ignored for `quality`, `dependency`, `delivery`, and `todo` promises; test-only changes are ignored for `docs` and `dependency` promises. Ignored items are listed in the report.
- **Limitations:** Verification uses word-boundary token overlap, simple suffix normalization, explicit `#number` references, and file-pattern heuristics. It does not perform semantic AI understanding, so paraphrased fixes without matching terms or closing references may be missed.

## Security Model

- All GitHub titles, bodies, URLs, commit messages, and extracted promises are treated as untrusted data, wrapped inside `<untrusted_github_data>` delimiters in Tirion prompts, truncated, control-character stripped, and secret-redacted.
- Dry-run mode is the default; Tirion is never invoked unless `--apply-fixes` is passed.
- Even with `--apply-fixes`, only `docs`, `quality`, and `todo` promises with status `broken` or `overdue`, confidence `>= 0.6`, and non-empty evidence are eligible.
- Fixer validates an explicit canonical Git repository path (`realpathSync`), blocks path traversal and symlink escapes, strips non-allowlisted environment variables (`buildSafeEnv`), invokes `tirion` with `shell: false`, `--mode ask`, `--access manual`, `--shell-sandbox required`, and `--prompt-permission-mode fail-on-ask`, and rejects diffs touching sensitive files (`.env`, `.git`, keys/certs).
- Generated output stays a proposal requiring human review; PromiseWatch never auto-commits, pushes, or merges fixes.
- **Residual risks:** Prompt delimiters do not guarantee elimination of prompt injection against an LLM; Tirion's OS sandbox depends on the host platform and installed Tirion version; `src/fixer.mjs` checks diff header paths (`--- a/`, `+++ b/`) rather than sandboxing prose output. See [docs/security.md](docs/security.md).

## State and Checkpoint Recovery

- **Omega checkpoints:** Versioned (`CHECKPOINT_VERSION = 1`) JSON written atomically via temp file + rename to `runs/checkpoint.json` (pass 1) and `runs/omega-pass-<n>/checkpoint.json` (pass 2+), preserving the previous valid snapshot as `checkpoint.json.bak`. Identical writes are skipped.
- **Multi-pass discovery:** On restart (unless `--fresh`), `discoverCheckpoints` scans `runs/` and `runs/omega-pass-<n>/`, filters by matching repository and `dryRun` identity, ignores corrupt/unsupported files with a warning, and resumes the highest unfinished pass so finished steps are skipped.
- **Incremental fetching:** After a successful `--repo` pass, `state.githubFetch[repo]` records `lastSuccessfulFetchAt`, `counts`, and `truncated` in `runs/state.json`. Failed passes never advance the timestamp.
- **Plain fallback state:** `runs/state.json` records step results atomically via `step()` so finished steps are skipped on restart.

## Morning Reports

Reports are written to `runs/morning-report.md` (or `--report <path>`). Health classification is deterministic:
- **`CRITICAL`:** Any `broken` promise exists.
- **`NEEDS ATTENTION`:** Zero `broken`, one or more `overdue` promises exist.
- **`HEALTHY`:** Zero `broken` and zero `overdue` promises exist.

Illustrative example (synthetic data):

```markdown
# PromiseWatch morning report
Run: pw-1234abcd  Repo: owner/example  Finished: 2026-12-21T06:00:00.000Z

## Executive Summary
| Metric | Value |
| --- | --- |
| Repository | owner/example |
| Generated | 2026-12-21T06:00:00.000Z |
| Total monitored | 2 |
| KEPT | 1 |
| IN PROGRESS | 0 |
| PENDING | 0 |
| OVERDUE | 0 |
| BROKEN | 1 |
| AWAITING REVIEW (proposed fixes) | 1 |

## Overall Promise Health
Status: **CRITICAL** — 1 broken promise(s) found (rule: any broken > 0 => CRITICAL).

## Kept (1)
- [KEPT] [docs] Update README install steps [confidence 0.89] (https://example.invalid/issues/1)
  reason: Merged PR "Add install docs" provides strong relevant completion evidence (relevance 0.85).
  evidence: PR (merged): [Add install docs](https://example.invalid/pull/4) [direct_reference, rel 0.85, explicit completion]

## Overdue (0)
- none

## Broken, needs you (1)
- [BROKEN] [quality] Add parser unit tests [due 2026-12-01] [confidence 0.7] (https://example.invalid/issues/2)
  reason: Explicit deadline 2026-12-01 passed 20 days ago with no qualifying evidence.
  evidence: none

## Proposed Fixes (1)
- [AWAITING REVIEW] (dry-run proposal) Promise: Add parser unit tests
  repo: owner/example | human review required: yes | status: not applied, not committed, not pushed
  files: none specified
  summary: TRUSTED SYSTEM INSTRUCTIONS: ...
```

## Testing and Coverage

```bash
npm test
npm run test:coverage
npm audit --omit=dev
```

`npm run test:coverage` uses Node's built-in test runner and coverage collector, writes `coverage/lcov.info`, and enforces minimum thresholds configured in [package.json](package.json):
- Lines: `85%`
- Branches: `75%`
- Functions: `85%`

## Troubleshooting

- **GitHub 401 (`AUTH_FAILED`, exit `3`):** Verify `GITHUB_TOKEN` is valid, not expired, and contains no whitespace or control characters. Remember to pass `--env-file=.env` if reading from `.env`.
- **GitHub 403/429 (`RATE_LIMITED`, exit `5`):** Set `GITHUB_TOKEN`, reduce `--max-pages` or `--per-page`, or wait until the logged `resetAt` timestamp.
- **GitHub 404 (`NOT_FOUND`, exit `4`):** Check `--repo owner/name` spelling and token repository access for private repos.
- **Invalid config (`INVALID_ARGS`, exit `2`):** Run `node src/runner.mjs --help` to check accepted flags, numeric ranges, and mutually exclusive options (`--omega`/`--no-omega`, `--apply-fixes`/`--dry-run`, `--demo`/`--repo`).
- **Corrupt checkpoint:** PromiseWatch tries `checkpoint.json.bak` automatically; if both are unusable, it logs a warning and starts fresh. Pass `--fresh` to ignore checkpoints intentionally.
- **Interrupted workflow (exit `130`):** On `SIGINT`/`SIGTERM`, PromiseWatch stops starting new passes, saves state, and resumes on the next run. Active network calls may finish or time out before exit.
- **Tirion unavailable or rejected:** Keep default `--dry-run` mode if `tirion` is not installed or signed in. If `--apply-fixes` fails with `NOT_A_GIT_REPO` or `INVALID_REPO_ROOT`, ensure the target directory is an existing Git repo.
- **Test failures:** Run `npm test` on Node.js `>=22.18` after `npm ci`. Tests mock external network calls and do not require `GITHUB_TOKEN` or Tirion.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for the fork/branch workflow, test requirements, and coding conventions.

## License

MIT License — see [LICENSE](LICENSE) (Copyright (c) 2026 Agastya Pandey).
