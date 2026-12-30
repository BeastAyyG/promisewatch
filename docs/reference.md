# Reference: verification and troubleshooting

## Promise verification

PromiseWatch assigns one of five statuses deterministically:

| Status | Meaning |
|---|---|
| `kept` | Strong relevant evidence (`relevance >= 0.6`) with completion proof: merged PR with explicit completion/closing ref, commit with `completed: true` / `closesPromise: true` / closing ref, or other evidence with explicit completion metadata. |
| `in-progress` | Relevant partial evidence (`relevance >= 0.35`) without completion proof - including open PRs, bare commits, or body-only PR mentions. |
| `pending` | No qualifying evidence and either no explicit normalized deadline (`confidence 0.1`) or an explicit deadline still in the future (`confidence 0.2`). |
| `overdue` | No qualifying evidence and an explicit deadline passed by `<= 7` days (`confidence 0.65`). |
| `broken` | No qualifying evidence and an explicit deadline passed by `> 7` days (`confidence 0.7`). |

Verification details:
- **Explicit deadlines only:** `updatedAt` is never substituted for a deadline.
- **Confidence scores:** Values in `[0, 1]` derived deterministically from overlap and explicit completion signals - not calibrated probabilities and not proof.
- **Evidence filtering:** Docs-only changes are ignored for `quality`, `dependency`, `delivery`, and `todo` promises; test-only changes are ignored for `docs` and `dependency` promises. Ignored items are listed in the report.
- **Limitations:** Verification uses word-boundary token overlap, simple suffix normalization, explicit `#number` references, and file-pattern heuristics. It does not perform semantic AI understanding, so paraphrased fixes without matching terms or closing references may be missed.


## Troubleshooting

- **GitHub 401 (`AUTH_FAILED`, exit `3`):** Verify `GITHUB_TOKEN` is valid, not expired, and contains no whitespace or control characters. Remember to pass `--env-file=.env` if reading from `.env`.
- **GitHub 403/429 (`RATE_LIMITED`, exit `5`):** Set `GITHUB_TOKEN`, reduce `--max-pages` or `--per-page`, or wait until the logged `resetAt` timestamp.
- **GitHub 404 (`NOT_FOUND`, exit `4`):** Check `--repo owner/name` spelling and token repository access for private repos.
- **Invalid config (`INVALID_ARGS`, exit `2`):** Run `node src/runner.mjs --help` to check accepted flags, numeric ranges, and mutually exclusive options (`--omega`/`--no-omega`, `--apply-fixes`/`--dry-run`, `--demo`/`--repo`).
- **Corrupt checkpoint:** PromiseWatch tries `checkpoint.json.bak` automatically; if both are unusable, it logs a warning and starts fresh. Pass `--fresh` to ignore checkpoints intentionally.
- **Interrupted workflow (exit `130`):** On `SIGINT`/`SIGTERM`, PromiseWatch stops starting new passes, saves state, and resumes on the next run. Active network calls may finish or time out before exit.
- **Tirion unavailable or rejected:** Keep default `--dry-run` mode if `tirion` is not installed or signed in. If `--apply-fixes` fails with `NOT_A_GIT_REPO` or `INVALID_REPO_ROOT`, ensure the target directory is an existing Git repo.
- **Test failures:** Run `npm test` on Node.js `>=22.18` after `npm ci`. Tests mock external network calls and do not require `GITHUB_TOKEN` or Tirion.

