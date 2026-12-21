# Configuration Reference

All CLI options and environment variables are parsed and validated in [src/config.mjs](../src/config.mjs).

## Environment Variables

PromiseWatch does not automatically parse `.env` files. Load `.env` explicitly with Node.js when needed:

```bash
node --env-file=.env src/runner.mjs --repo owner/name
```

| Variable | Validation | Default | Notes |
|---|---|---|---|
| `GITHUB_TOKEN` | String without whitespace or control characters | Unset | Optional. Raises GitHub API rate limits and grants access to private repositories. Never logged or stored in checkpoints. |
| `PROMISEWATCH_TIMEOUT_MS` | Integer in `[100, 300000]` | `10000` | Overridden by `--timeout-ms`. |
| `PROMISEWATCH_MAX_RETRIES` | Integer in `[0, 10]` | `2` | Overridden by `--max-retries`. |
| `PROMISEWATCH_INTERVAL_MIN` | Number in `[0.01, 1440]` | `15` | Overridden by `--interval-min`. |
| `OMEGA_MODEL_TYPE` | `gateway`, `anthropic`, `openai-responses`, or `ollama` | `gateway` | Overridden by `--model-type`. |
| `OMEGA_MODEL_PROVIDER_ID` | Non-empty string | `<type>` | Overridden by `--provider-id`. |
| `OMEGA_MODEL` | Non-empty model name | Unset | Required for `--model-mode live`. |
| `OMEGA_MODEL_BASE_URL` | `http://` or `https://` URL | Provider default | Required for `gateway` live mode. |
| `OMEGA_MODEL_API_KEY` | Non-whitespace secret | Unset | Required for live mode except `ollama`. Never logged or checkpointed. |
| `OMEGA_MODEL_CONTEXT_WINDOW` | Integer in `[512, 2000000]` | Unset | Optional context limit metadata. |
| `PROMISEWATCH_MODEL_TIMEOUT_MS` | Integer in `[1000, 180000]` | `30000` | Per-call LLM timeout. |
| `PROMISEWATCH_MODEL_MAX_RETRIES` | Integer in `[0, 5]` | `2` | Bounded retry count on HTTP `429`. |
| `PROMISEWATCH_MAX_MODEL_CALLS_PER_CYCLE` | Integer in `[1, 100]` | `12` | Per-cycle LLM call cap. |
| `PROMISEWATCH_MODEL_MAX_OUTPUT_TOKENS` | Integer in `[64, 16384]` | `1024` | Overridden by `--max-output-tokens`. Reasoning models (e.g., `openai/gpt-oss-20b`) may need `2048–4096` on populated repos. |
| `PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS` | Integer in `[0, 600000]` | `65000` | Minimum spacing between consecutive live LLM requests across Miner, Verifier, and Reporter. Overridden by `--model-min-interval-ms`. |
| `SONAR_TOKEN` | Secret string | Unset | Required for `sonar_status` and SonarQube Cloud CI scan. |
| `SONAR_ORG` | Organization key | Unset | Required for `sonar_status`. |
| `SONAR_PROJECT_KEY` | Project key | Unset | Required for `sonar_status`. |
| `SONAR_HOST_URL` | `http://` or `https://` URL | `https://sonarcloud.io` | Optional SonarQube endpoint. |

## CLI Options

Value options accept `--name value` or `--name=value`. Boolean flags reject `=value`. Positional arguments and unknown flags fail with exit code `2`.

### Value Options

| Option | Validation | Default | Description |
|---|---|---|---|
| `--repo <owner/name>` | Non-empty; validated as exact `owner/name` | `null` (demo mode) | GitHub repository to scan. Conflicts with `--demo`. |
| `--hours <n>` | Number in `[0, 168]` | `0` | Duration to loop passes (`0` runs a single pass). |
| `--interval-min <n>` | Number in `[0.01, 1440]` | `15` | Minutes to sleep between passes. |
| `--model-mode <mode>` | `auto`, `live`, or `echo` | `auto` | Agent model mode (`live` fails fast without creds; `echo` is explicitly offline). |
| `--model-type <type>` | `gateway`, `anthropic`, `openai-responses`, `ollama` | `gateway` | Overrides `OMEGA_MODEL_TYPE`. |
| `--model <name>` | Non-empty string | Unset | Overrides `OMEGA_MODEL`. |
| `--provider-id <id>` | Non-empty string | Unset | Overrides `OMEGA_MODEL_PROVIDER_ID`. |
| `--max-output-tokens <n>` | Integer in `[64, 16384]` | `1024` | Per-agent output token cap. |
| `--model-min-interval-ms <n>` | Integer in `[0, 600000]` | `65000` | Minimum ms between consecutive live LLM calls. |
| `--journal <path>` | Non-empty, no NUL bytes | Unset | Optional append-only JSONL execution journal path. |
| `--max-passes <n>` | Integer in `[1, 1000]` | `null` (no cap) | Maximum number of passes to execute. |
| `--timeout-ms <n>` | Integer in `[100, 300000]` | `10000` | Per-request GitHub API timeout in milliseconds. |
| `--max-retries <n>` | Integer in `[0, 10]` | `2` | Max retries for transient GitHub API failures. |
| `--per-page <n>` | Integer in `[1, 100]` | `100` | GitHub API page size. |
| `--max-pages <n>` | Integer in `[1, 100]` | `20` | Max pages fetched per endpoint (`issues`, `pulls`, `commits`). |
| `--since <iso>` | Valid ISO-8601 date (`Date.parse`) | `null` | Overrides stored incremental `since` timestamp. |
| `--state <path>` | Non-empty, no NUL bytes | `runs/state.json` | Plain-mode state and `githubFetch` metadata path. |
| `--report <path>` | Non-empty, no NUL bytes | `runs/morning-report.md` | Output path for the Markdown morning report. |

### Boolean Flags

| Flag | Description |
|---|---|
| `--demo` | Run against bundled `examples/demo-repo.json` (default when `--repo` is omitted). Conflicts with `--repo`. |
| `--omega` | Require Omega workflow execution (fails instead of falling back if import fails). Conflicts with `--no-omega`. |
| `--no-omega` | Run the in-process plain fallback path (`runs/state.json`). Conflicts with `--omega`. |
| `--dry-run` | Prepare proposals only without invoking Tirion (default). Conflicts with `--apply-fixes`. |
| `--apply-fixes` | Invoke hardened Tirion proposal mode for eligible promises. Conflicts with `--dry-run`. |
| `--fresh` | Ignore saved checkpoints and start a fresh pass. |
| `--no-incremental` | Disable `since`-based incremental fetching for GitHub runs. |
| `--enable-sonar` | Run SonarQube `sonar_status` inside cycles. Conflicts with `--no-sonar`. |
| `--no-sonar` | Disable automatic `sonar_status` even when `SONAR_*` env vars are set. |
| `--verbose` | Emit `[DEBUG]` operational log lines. |
| `-h`, `--help` | Print help text and exit `0`. |
| `-v`, `--version` | Print version from `package.json` and exit `0`. |

## Exit Codes

Defined in `EXIT_CODES` (`src/config.mjs`):

| Code | Name | Meaning |
|---:|---|---|
| `0` | `OK` | Execution succeeded (including `--help` and `--version`). |
| `1` | `FAILURE` | General runtime, Omega, Tirion, or server failure. |
| `2` | `INVALID_ARGS` | Invalid/conflicting CLI arguments, invalid env var, or `INVALID_CONFIG` error. |
| `3` | `AUTH_FAILED` | GitHub HTTP `401` authentication failure. |
| `4` | `NOT_FOUND` | GitHub HTTP `404` repository or resource not found. |
| `5` | `RATE_LIMITED` | GitHub rate limit exhausted (`403` with `remaining: 0` or `429`). |
| `130` | `INTERRUPTED` | Process interrupted by `SIGINT` or `SIGTERM` (state saved for resume). |

## Groq Free Tier Limitations & Long-Running Sessions

- **Token-per-minute (TPM) limit:** Groq Free Tier enforces `8,000 TPM` for `openai/gpt-oss-20b`. Because each cycle makes 3 live calls (`miner_agent`, `verifier_agent`, `reporter_agent`; `fixer_agent` is skipped), `PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS` defaults to `65000` ms so consecutive calls do not collide inside the same 60-second TPM window (~2.2 minutes per cycle).
- **Rate-limit recovery:** HTTP `429` responses parse `Retry-After`, `x-ratelimit-reset-tokens`, `x-ratelimit-reset-requests`, and Groq's `"try again in ..."` message hint, fall back to bounded exponential backoff, clamp waits to the remaining run deadline, and persist `rateLimitResetAt` in `runs/supervisor-state.json` so restarts honor the cooldown.
- **No guaranteed availability:** Free-tier quotas and daily token limits can change or exhaust at any time. Set `GITHUB_TOKEN` for multi-hour runs to avoid unauthenticated GitHub `60 req/hr` limits.
- **Recommended 6-hour configuration:** `PROMISEWATCH_INTERVAL_MIN=15`, `PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS=65000`, `PROMISEWATCH_MODEL_MAX_OUTPUT_TOKENS=2048` (or a higher-TPM / non-reasoning model if scanning large repositories).

## SonarQube Configuration

[sonar-project.properties](../sonar-project.properties) configures:
- `sonar.sources=src`
- `sonar.tests=test`
- `sonar.test.inclusions=test/**/*.test.mjs`
- `sonar.javascript.lcov.reportPaths=coverage/lcov.info`
- `sonar.exclusions=node_modules/**,runs/**,coverage/**,examples/**`

Update `sonar.organization` and `sonar.projectKey` if scanning under a different SonarQube Cloud organization or project.
