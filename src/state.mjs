// Crash-safe checkpointing: every finished step is saved before the next starts.
// Pull the plug mid-job, restart, and finished steps are skipped, not repeated.
import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";

export async function loadState(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return { runId: new Date().toISOString(), done: {}, promises: [], log: [] };
  }
}

export async function saveState(path, state) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, path); // atomic: a crash mid-write never corrupts the checkpoint
}

export async function step(state, path, name, fn, log) {
  if (state.done[name]) {
    log(`skip ${name} (already done before restart)`);
    return state.done[name];
  }
  log(`start ${name}`);
  const result = await fn();
  state.done[name] = result ?? true;
  await saveState(path, state);
  log(`done ${name}`);
  return result;
}
