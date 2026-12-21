# Contributing to PromiseWatch

## Workflow

1. Fork the repository and create a feature branch from `main`.
2. Install dependencies with `npm ci` (requires Node.js `>=22.18`).
3. Make focused changes matching existing module boundaries and ES module conventions (`src/*.mjs`, `test/*.test.mjs`).
4. Run validation before opening a pull request:

```bash
npm test
npm run test:coverage
git diff --check
npm audit --omit=dev
```

5. Open a pull request describing the change, tests added, and any configuration or security implications.

## Code & Test Conventions

- **No unnecessary dependencies:** The runtime uses Node.js built-ins and the `@future-agi/omega-*` packages.
- **Deterministic tests:** Mock external network calls (`fetchImpl` / `globalThis.fetch`) and Tirion (`execFileFn`), inject clocks (`now`) and sleeps (`sleepFn`), and clean up temporary directories in `try ... finally`.
- **Coverage thresholds:** `npm run test:coverage` enforces at least `85%` line, `75%` branch, and `85%` function coverage and writes `coverage/lcov.info`.
- **Security:** Never commit `.env` files, tokens, or private keys. Treat all GitHub-sourced text as untrusted input. Keep third-party GitHub Actions pinned to full 40-character commit SHAs.
- **Honest docs:** Keep `README.md` and `docs/` aligned with actual behavior; do not describe deterministic lexical matching or Omega's echo model as autonomous AI reasoning.
