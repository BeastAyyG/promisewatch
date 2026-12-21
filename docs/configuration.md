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

Optional environment variables used only by CI/SonarQube Cloud (not read by `src/runner.mjs`):
- `SONAR_TOKEN`: GitHub Actions secret passed to `SonarSource/sonarqube-scan-action`.

## CLI Options

Value options accept `--name value` or `--name=value`. Boolean flags reject `=value`. Positional arguments and unknown flags fail with exit code `2`.

### Value Options

| Option | Validation | Default | Description |
|---|---|---|---|
| `--repo <owner/name>` | Non-empty; validated as exact `owner/name` | `null` (demo mode) | GitHub repository to scan. Conflicts with `--demo`. |
| `--hours <n>` | Number in `[0, 168]` | `0` | Duration to loop passes (`0` runs a single pass). |
| `--interval-min <n>` | Number in `[0.01, 1440]` | `30` | Minutes to sleep between passes. |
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

## SonarQube Configuration

[sonar-project.properties](../sonar-project.properties) configures:
- `sonar.sources=src`
- `sonar.tests=test`
- `sonar.test.inclusions=test/**/*.test.mjs`
- `sonar.javascript.lcov.reportPaths=coverage/lcov.info`
- `sonar.exclusions=node_modules/**,runs/**,coverage/**,examples/**`

Update `sonar.organization` and `sonar.projectKey` if scanning under a different SonarQube Cloud organization or project.
