<div align="center">

# PromiseWatch

Night Shift agents that check the promises made in a GitHub repo and write a morning report.

[![CI](https://img.shields.io/github/actions/workflow/status/BeastAyyG/promisewatch/ci.yml?style=flat-square&label=CI)](https://github.com/BeastAyyG/promisewatch/actions/workflows/ci.yml)
![License](https://img.shields.io/github/license/BeastAyyG/promisewatch?style=flat-square)
![Node.js](https://img.shields.io/badge/node-%3E%3D22.18-339933?style=flat-square&logo=nodedotjs&logoColor=white)
![Status](https://img.shields.io/badge/status-in%20development-orange?style=flat-square)

</div>

## About

Teams write promises in issues and pull requests: "we will add tests by Friday", "I'll update the docs". Many are forgotten. PromiseWatch finds these statements, checks them against commits and merged pull requests, and writes a Markdown morning report that says which promises were kept, which are late, and which are broken.

It runs on Node.js with rule-based extraction and verification. A [Future AGI Omega](https://www.npmjs.com/package/@future-agi/omega-core) workflow runs the steps and saves checkpoints so a crashed run can resume.

## Features

- **Promise extraction:** reads issue and PR titles, bodies and lists. It skips code blocks, quotes, questions, negations and already-completed items.
- **Deadlines:** keeps the original deadline text and an ISO date (`by Friday`, `this month`, ISO and month-first dates).
- **Evidence-based verification:** five statuses: `kept`, `in-progress`, `pending`, `overdue`, `broken`.
- **GitHub client:** pagination, timeouts, retries, rate-limit handling, secret redaction, incremental fetch with `since`.
- **Crash-safe runs:** atomic checkpoints with `.bak` recovery and multi-pass resume.
- **Review-only fix proposals:** dry-run by default. It never commits, pushes or merges.
- **Morning report:** health is `HEALTHY`, `NEEDS ATTENTION` or `CRITICAL`.

Not implemented: applying patches, committing, pushing or merging fixes automatically.

## Quick start

Needs Node.js 22.18 or newer.

```bash
git clone https://github.com/BeastAyyG/promisewatch.git
cd promisewatch
npm ci
npm run demo
```

The demo uses bundled data in `examples/demo-repo.json` and writes `runs/morning-report.md`.

## Usage

```bash
# Help and version
node src/runner.mjs --help
node src/runner.mjs --version

# Demo, with and without the Omega workflow
node src/runner.mjs --demo --omega
node src/runner.mjs --demo --no-omega

# Scan a public repository once (dry-run proposals)
node src/runner.mjs --repo owner/name --max-passes 1

# Use a token from .env for higher rate limits or private repos
cp .env.example .env
node --env-file=.env src/runner.mjs --repo owner/name

# Run for 6 hours, every 30 minutes, with a custom report path
node src/runner.mjs --repo owner/name --hours 6 --interval-min 30 --max-passes 12 --dry-run --report runs/custom-report.md --verbose
```

PromiseWatch does not read `.env` by itself. Pass `--env-file=.env` to Node.

| Variable | Purpose | Default |
|---|---|---|
| `GITHUB_TOKEN` | Optional. Higher rate limits and private repos. | unset |
| `PROMISEWATCH_TIMEOUT_MS` | GitHub request timeout in ms (100 to 300000). | `10000` |
| `PROMISEWATCH_MAX_RETRIES` | GitHub retry count (0 to 10). | `2` |

All flags, exit codes and SonarQube settings are in [docs/configuration.md](docs/configuration.md).

## How it works

```mermaid
flowchart LR
  GH["GitHub API or demo JSON"] --> MINE["Extract promises"]
  MINE --> VER["Verify against evidence"]
  VER --> FIX["Propose fixes (review only)"]
  FIX --> REP["Morning report"]
```

Each step is a deterministic module in `src/`. When model credentials are set (or `--model-mode live` is passed), the miner, verifier and reporter agents also call a model. Without credentials, PromiseWatch runs in offline `echo` mode with no model calls.

More detail: [architecture](docs/architecture.md), [security model](docs/security.md), [verification rules and troubleshooting](docs/reference.md).

## Testing

```bash
npm test
npm run test:coverage
```

Tests mock the network and need no token. Coverage thresholds (lines 85%, branches 75%, functions 85%) are set in [package.json](package.json).

## Roadmap

- [x] Extraction, verification and morning reports
- [x] Omega workflow with checkpoint recovery
- [x] Review-only fix proposals
- [ ] Applying approved fixes automatically (planned, not implemented)

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT (see [LICENSE](LICENSE)).
