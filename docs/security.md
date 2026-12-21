# Security Model

PromiseWatch processes untrusted GitHub content and optionally invokes the Tirion CLI to prepare fix proposals. This document describes the trust boundaries, enforced safeguards, and remaining risks.

## Trust Boundaries

1. **GitHub API responses (untrusted):** Issue titles, issue bodies, PR titles, PR bodies, commit messages, URLs, usernames, and extracted promises can all contain attacker-controlled text, Markdown injection, or prompt-injection instructions.
2. **Environment & credentials (trusted/sensitive):** `GITHUB_TOKEN` and any optional model tokens are sensitive and must not appear in prompts, checkpoints, logs, exceptions, or reports.
3. **Target repository filesystem:** When `--apply-fixes` is enabled, operations must stay inside the validated canonical Git repository root.
4. **Generated proposals (untrusted output):** Tirion responses are validated before returning and always require human review.

## Prompt-Injection Defenses

In `src/fixer.mjs`:
- `tirionPrompt()` separates trusted instructions from `<untrusted_github_data>` delimiters.
- `sanitizeUntrustedText()` redacts secrets, strips control characters, normalizes CRLF, doubles leading `@` characters (preventing accidental `@file` inclusion directives), and truncates fields (`500` chars for promise text, `200` for evidence titles, `300` for source URLs, max `5` evidence items).
- Only the single eligible promise and its relevant evidence are included—full repo bodies and unrelated issues are omitted.
- **Limitation:** Delimiters and system instructions reduce risk but do not eliminate prompt injection. Never rely on prompt text as a security boundary by itself.

## Repository Isolation

- `validateRepoRoot()` resolves paths via `resolve()` and `realpathSync()`, rejects missing paths, NUL bytes, non-directories, directories without `.git`, and paths escaping `allowedBaseDir` (when supplied).
- `assertPathWithinRepo()` checks both logical resolution and `realpathSync()` of the target (or its nearest existing parent) to block `../` traversal and symlink escapes.
- Dry-run mode still validates `options.cwd` when explicitly passed.
- GitHub-sourced content never selects the working directory.

## Auto-Fix Eligibility

`isSafeToAutoFix()` (`src/verifier.mjs`) enforces a strict allowlist:
- Allowed categories (`SAFE_FIX_CATEGORIES`): `docs`, `quality`, `todo`.
- Allowed statuses: `broken`, `overdue`.
- Minimum confidence: `0.6`.
- Requires non-empty `evidence`.

Broken or overdue status alone does not authorize fix generation—note that in `src/verifier.mjs`, promises marked `broken`/`overdue` via expired deadline with `evidence: []` are intentionally ineligible unless supporting evidence is present.

## Tirion Execution Controls

Dry-run (`dryRun: true`) is the default; Tirion is never executed unless `--apply-fixes` is passed.

When `proposeFix()` runs with `dryRun: false`, it invokes `tirion` via `execFile` with `shell: false`, `env: buildSafeEnv(...)`, `timeout: 120000` ms, and `maxBuffer: 262144` bytes, passing:

- `-C <canonicalRepoRoot>`
- `--mode ask`
- `--access manual`
- `--shell-sandbox required`
- `--prompt-permission-mode fail-on-ask`
- `--no-subagents`
- `--no-memory-auto-save`
- `--ephemeral`
- `--in-process`
- `--timeout <seconds>`
- `--max-model-requests 10`
- `--prompt <prompt>`

`buildSafeEnv()` forwards only allowlisted OS variables (`PATH`, `HOME`, `USERPROFILE`, `SYSTEMROOT`, `WINDIR`, `COMSPEC`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_ALL`, `PATHEXT`, `APPDATA`, `LOCALAPPDATA`, `USER`, `USERNAME`, `SHELL`, `TERM`).

`scripts/tirion-worker.sh` is a separate shell wrapper retained for Omega subagent worker usage; it passes the read-only/sandbox flags with the task read from stdin as one quoted argument, but does not add `-C`, `--timeout`, or `--max-model-requests`. The main CLI path calls `tirion` directly from `src/fixer.mjs`, not via `scripts/tirion-worker.sh`.

## Output Validation & Report Safety

- `validateProposalOutput()` rejects empty/non-string responses and outputs exceeding `maxOutputBytes`, redacts secrets, extracts diff header paths (`--- a/`, `+++ b/`), blocks sensitive files (`.env`, `.env.*`, `.git`, `id_rsa`, `id_ed25519`, `*.pem`, `*.key`, `*.p12`, `*.pfx`), and enforces `assertPathWithinRepo()` (or traversal/absolute-path checks when `repoRoot` is `null`).
- Returned proposals always carry `requiresReview: true` and `autoCommitted: false`. Nothing is executed, committed, pushed, or merged.
- `src/report.mjs` escapes Markdown metacharacters (`\`, `*`, `_`, `` ` ``, `[`, `]`, `<`, `>`, `|`, `#`), strips newlines, restricts clickable links to `http:` and `https:` URLs (omitting malformed or `javascript:` URLs), and redacts secrets.

## Secret Handling

- `src/github.mjs` (`redactSecret`) replaces exact and URL-encoded secret values in network and JSON error messages and blocks redirects/pagination links outside the configured API origin.
- `src/fixer.mjs` (`redactSensitiveContent`) redacts `GITHUB_TOKEN`, `SONAR_TOKEN`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, PEM private keys, `gh*`/`github_pat_*`, `sq[up]_*`, `sk-*`, and `Bearer` tokens.
- `src/omega-workflow.mjs` (`sanitizeInput`) strips checkpoint input keys matching `/token|authorization|secret|password|apikey|api_key/i`.
- CI workflow (`.github/workflows/ci.yml`) sets `permissions: contents: read`, `persist-credentials: false`, `npm ci --ignore-scripts`, and pins all third-party actions to full 40-character commit SHAs.

## Residual Risks

- Prompt injection cannot be completely prevented by instruction formatting alone.
- Tirion's OS sandbox and network isolation rely on the host OS and installed Tirion binary behaving as documented by its flags; PromiseWatch cannot verify internal Tirion enforcement at runtime.
- `validateProposalOutput()` checks unified-diff headers (`--- a/`, `+++ b/`). Non-diff prose suggestions referencing arbitrary paths are not parsed as diffs and rely on human review.
- `src/fixer.mjs` redacts known token prefixes and specific env var names; custom secrets in unexpected env vars or formats may not match.
- `runCli()` logs are redacted via `redactSensitiveContent`, but users should still review generated files under `runs/` before sharing them publicly.
