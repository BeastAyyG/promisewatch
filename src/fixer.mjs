// Fixer agent: hands safe broken promises to Tirion (Sonar's coding agent).
// Nothing merges on its own: a fix is only proposed, and SonarQube must pass it.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export function tirionPrompt(promise) {
  return [
    `Fix this broken promise from the repo: "${promise.text}"`,
    `Source: ${promise.sourceUrl ?? "local"}`,
    `Make the smallest safe change, add or update tests, keep the SonarQube quality gate green.`,
    `Do not change unrelated code. Explain what you changed and why.`,
  ].join("\n");
}

export async function proposeFix(promise, { dryRun = true, cwd = process.cwd() } = {}) {
  const prompt = tirionPrompt(promise);
  if (dryRun) return { promiseId: promise.id, dryRun: true, prompt };
  const { stdout } = await run("tirion", ["--prompt", prompt], { cwd, timeout: 30 * 60_000 });
  return { promiseId: promise.id, dryRun: false, output: stdout.slice(-4000) };
}
