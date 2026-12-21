// Centralized CLI argument parsing, runtime configuration, exit codes, and help text.
// Zero external dependencies; reads version directly from package.json.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const PKG_PATH = new URL("../package.json", import.meta.url);
const WHITESPACE_OR_CTRL_RE = /[\s\x00-\x1f\x7f]/;

export const EXIT_CODES = Object.freeze({
  OK: 0,
  FAILURE: 1,
  INVALID_ARGS: 2,
  AUTH_FAILED: 3,
  NOT_FOUND: 4,
  RATE_LIMITED: 5,
  INTERRUPTED: 130,
});

const VALUE_OPTIONS = new Set([
  "repo",
  "hours",
  "interval-min",
  "state",
  "max-passes",
  "timeout-ms",
  "max-retries",
  "per-page",
  "max-pages",
  "report",
  "since",
  "model-mode",
  "model-type",
  "model",
  "provider-id",
  "max-output-tokens",
  "model-min-interval-ms",
  "journal",
  "lock-path",
]);

const BOOLEAN_OPTIONS = new Set([
  "demo",
  "omega",
  "no-omega",
  "fresh",
  "apply-fixes",
  "dry-run",
  "no-incremental",
  "enable-sonar",
  "no-sonar",
  "verbose",
  "help",
  "version",
]);

const SHORT_FLAGS = new Map([
  ["-h", "help"],
  ["-v", "version"],
]);

let cachedVersion = null;
export function getPackageVersion() {
  if (cachedVersion) return cachedVersion;
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8"));
  cachedVersion = pkg.version ?? "0.0.0";
  return cachedVersion;
}

export class CliUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "CliUsageError";
    this.code = "INVALID_ARGS";
  }
}

export function parseStructuredArgs(argv = process.argv.slice(2)) {
  const raw = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = String(argv[i] ?? "");
    if (!token) continue;

    if (SHORT_FLAGS.has(token)) {
      raw[SHORT_FLAGS.get(token)] = true;
      continue;
    }

    if (!token.startsWith("--")) {
      throw new CliUsageError(`Unexpected positional argument: ${token}. Use --help for usage.`);
    }

    const eqIndex = token.indexOf("=");
    const key = eqIndex === -1 ? token.slice(2) : token.slice(2, eqIndex);
    if (!key) {
      throw new CliUsageError("Empty option name. Use --help for usage.");
    }

    if (BOOLEAN_OPTIONS.has(key)) {
      if (eqIndex !== -1) {
        throw new CliUsageError(`Option --${key} does not accept a value.`);
      }
      raw[key] = true;
      continue;
    }

    if (!VALUE_OPTIONS.has(key)) {
      throw new CliUsageError(`Unknown option --${key}. Use --help for usage.`);
    }

    let value;
    if (eqIndex !== -1) {
      value = token.slice(eqIndex + 1);
    } else {
      const next = argv[i + 1];
      if (next === undefined || String(next).startsWith("--")) {
        throw new CliUsageError(`Option --${key} requires a value.`);
      }
      value = String(next);
      i += 1;
    }

    if (!value.trim()) {
      throw new CliUsageError(`Option --${key} cannot be empty.`);
    }
    raw[key] = value;
  }
  return raw;
}

function parseNumberOption(raw, name, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false, fallback } = {}) {
  if (raw === undefined) return fallback;
  const num = Number(raw);
  if (!Number.isFinite(num) || (integer && !Number.isInteger(num)) || num < min || num > max) {
    const kind = integer ? "integer" : "number";
    throw new CliUsageError(`Invalid --${name} value "${raw}": expected ${kind} in [${min}, ${max}].`);
  }
  return num;
}

function validateSafePath(value, name) {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw new CliUsageError(`Invalid --${name} path.`);
  }
  return value.trim();
}

export function loadRuntimeConfig(rawArgs, env = process.env) {
  if (rawArgs.omega && rawArgs["no-omega"]) {
    throw new CliUsageError("Conflicting options: --omega and --no-omega cannot be used together.");
  }
  if (rawArgs["apply-fixes"] && rawArgs["dry-run"]) {
    throw new CliUsageError("Conflicting options: --apply-fixes and --dry-run cannot be used together.");
  }
  if (rawArgs.demo && rawArgs.repo) {
    throw new CliUsageError("Conflicting options: --demo and --repo cannot be used together.");
  }
  if (rawArgs["enable-sonar"] && rawArgs["no-sonar"]) {
    throw new CliUsageError("Conflicting options: --enable-sonar and --no-sonar cannot be used together.");
  }

  const modelMode = rawArgs["model-mode"] ? String(rawArgs["model-mode"]).toLowerCase() : "auto";
  if (!["auto", "live", "echo"].includes(modelMode)) {
    throw new CliUsageError(`Invalid --model-mode "${rawArgs["model-mode"]}": expected auto, live, or echo.`);
  }

  const rawToken = env?.GITHUB_TOKEN;
  if (rawToken !== undefined && rawToken !== null && rawToken !== "") {
    if (typeof rawToken !== "string" || WHITESPACE_OR_CTRL_RE.test(rawToken.trim())) {
      throw new CliUsageError("Invalid GITHUB_TOKEN environment variable: contains whitespace or control characters.");
    }
  }

  const envTimeout = env?.PROMISEWATCH_TIMEOUT_MS;
  const envRetries = env?.PROMISEWATCH_MAX_RETRIES;
  const envInterval = env?.PROMISEWATCH_INTERVAL_MIN;

  const hours = parseNumberOption(rawArgs.hours, "hours", { min: 0, max: 168, fallback: 0 });
  const intervalMin = parseNumberOption(
    rawArgs["interval-min"] ?? (envInterval !== undefined && envInterval !== "" ? envInterval : undefined),
    "interval-min",
    { min: 0.01, max: 1440, fallback: 15 }
  );
  const maxPasses = parseNumberOption(rawArgs["max-passes"], "max-passes", { min: 1, max: 1000, integer: true, fallback: null });
  const timeoutMs = parseNumberOption(
    rawArgs["timeout-ms"] ?? (envTimeout !== undefined && envTimeout !== "" ? envTimeout : undefined),
    "timeout-ms",
    { min: 100, max: 300_000, integer: true, fallback: 10_000 }
  );
  const maxRetries = parseNumberOption(
    rawArgs["max-retries"] ?? (envRetries !== undefined && envRetries !== "" ? envRetries : undefined),
    "max-retries",
    { min: 0, max: 10, integer: true, fallback: 2 }
  );
  const perPage = parseNumberOption(rawArgs["per-page"], "per-page", { min: 1, max: 100, integer: true, fallback: 100 });
  const maxPages = parseNumberOption(rawArgs["max-pages"], "max-pages", { min: 1, max: 100, integer: true, fallback: 20 });

  const maxOutputTokens = parseNumberOption(
    rawArgs["max-output-tokens"] ?? env?.PROMISEWATCH_MODEL_MAX_OUTPUT_TOKENS,
    "max-output-tokens",
    { min: 64, max: 16_384, integer: true, fallback: 1_024 }
  );
  const modelMinIntervalMs = parseNumberOption(
    rawArgs["model-min-interval-ms"] ?? env?.PROMISEWATCH_MODEL_MIN_REQUEST_INTERVAL_MS,
    "model-min-interval-ms",
    { min: 0, max: 600_000, integer: true, fallback: 65_000 }
  );
  const statePath = validateSafePath(rawArgs.state ?? "runs/state.json", "state");
  const reportPath = validateSafePath(rawArgs.report ?? "runs/morning-report.md", "report");
  const journalPath = rawArgs.journal ? validateSafePath(rawArgs.journal, "journal") : null;
  const lockPath = rawArgs["lock-path"] ? validateSafePath(rawArgs["lock-path"], "lock-path") : "runs/promisewatch.lock";

  if (rawArgs.since !== undefined) {
    if (Number.isNaN(Date.parse(rawArgs.since))) {
      throw new CliUsageError(`Invalid --since timestamp "${rawArgs.since}": expected ISO-8601 date.`);
    }
  }

  return {
    repo: rawArgs.repo || null,
    demo: Boolean(rawArgs.demo || !rawArgs.repo),
    useOmega: !rawArgs["no-omega"],
    explicitOmega: Boolean(rawArgs.omega),
    dryRun: !rawArgs["apply-fixes"],
    fresh: Boolean(rawArgs.fresh),
    incremental: !rawArgs["no-incremental"],
    since: rawArgs.since ?? null,
    hours,
    intervalMin,
    maxPasses,
    timeoutMs,
    maxRetries,
    perPage,
    maxPages,
    statePath,
    reportPath,
    resolvedReportPath: resolve(reportPath),
    journalPath,
    lockPath,
    maxOutputTokens,
    modelMinIntervalMs,
    modelMode,
    modelType: rawArgs["model-type"] ?? null,
    model: rawArgs.model ?? null,
    providerId: rawArgs["provider-id"] ?? null,
    enableSonar: rawArgs["no-sonar"] ? false : (rawArgs["enable-sonar"] ? true : null),
    verbose: Boolean(rawArgs.verbose),
    help: Boolean(rawArgs.help),
    version: Boolean(rawArgs.version),
  };
}

export function classifyExitCode(errors, { interrupted = false } = {}) {
  if (interrupted) return EXIT_CODES.INTERRUPTED;
  if (!Array.isArray(errors) || errors.length === 0) return EXIT_CODES.OK;
  for (const err of errors) {
    const code = err?.code;
    if (code === "INVALID_ARGS" || code === "INVALID_CONFIG") return EXIT_CODES.INVALID_ARGS;
    if (code === "AUTH_FAILED") return EXIT_CODES.AUTH_FAILED;
    if (code === "NOT_FOUND") return EXIT_CODES.NOT_FOUND;
    if (code === "RATE_LIMITED") return EXIT_CODES.RATE_LIMITED;
  }
  return EXIT_CODES.FAILURE;
}

export function formatHelp() {
  return [
    `PromiseWatch v${getPackageVersion()}`,
    `Extract, verify, and report GitHub promise statements with Omega checkpoint recovery.`,
    ``,
    `Usage:`,
    `  node src/runner.mjs [options]`,
    ``,
    `Options:`,
    `  --demo                    Run on bundled demo data (default when --repo is omitted)`,
    `  --repo <owner/name>       GitHub repository to scan`,
    `  --omega                   Require Omega workflow execution (default mode)`,
    `  --no-omega                Use plain in-process fallback engine`,
    `  --dry-run                 Generate fix proposals only (default)`,
    `  --apply-fixes             Invoke hardened Tirion proposal mode (requires review)`,
    `  --fresh                   Ignore saved checkpoints and start fresh`,
    `  --hours <n>               Duration to loop passes (default: 0, single pass)`,
    `  --interval-min <n>        Minutes between passes (default: 15)`,
    `  --max-passes <n>          Maximum number of workflow passes`,
    `  --timeout-ms <n>          GitHub API request timeout in ms (default: 10000)`,
    `  --max-retries <n>         GitHub API max retries (default: 2)`,
    `  --per-page <n>            GitHub API page size, 1-100 (default: 100)`,
    `  --max-pages <n>           GitHub API max pages, 1-100 (default: 20)`,
    `  --since <iso>             Override incremental fetch timestamp`,
    `  --no-incremental          Disable incremental since-based GitHub fetching`,
    `  --model-mode <mode>       Agent model mode: auto, live, or echo (default: auto)`,
    `  --model-type <type>       Provider type: gateway, anthropic, openai-responses, ollama`,
    `  --model <name>            Override OMEGA_MODEL name`,
    `  --provider-id <id>        Override OMEGA_MODEL_PROVIDER_ID`,
    `  --max-output-tokens <n>   Per-agent LLM output token cap, 64-16384 (default: 1024)`,
    `  --model-min-interval-ms <n>  Min ms between live LLM calls (default: 65000)`,
    `  --enable-sonar            Run SonarQube sonar_status inside cycles`,
    `  --no-sonar                Disable automatic SonarQube sonar_status`,
    `  --journal <path>          JSONL execution journal output path`,
    `  --lock-path <path>        Lockfile path (default: runs/promisewatch.lock)`,
    `  --state <path>            State file path (default: runs/state.json)`,
    `  --report <path>           Report output path (default: runs/morning-report.md)`,
    `  --verbose                 Enable DEBUG log lines`,
    `  -h, --help                Show this help text`,
    `  -v, --version             Show version from package.json`,
    ``,
    `Examples:`,
    `  node src/runner.mjs --demo --omega`,
    `  node src/runner.mjs --repo=owner/name --max-passes=1 --timeout-ms=5000`,
    `  node src/runner.mjs --repo owner/name --hours 6 --interval-min 30`,
    `  node src/runner.mjs --demo --no-omega --report runs/custom.md`,
  ].join("\n");
}
