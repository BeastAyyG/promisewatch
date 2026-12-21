// PID/lockfile guard preventing concurrent PromiseWatch supervisors on the same runs directory.
// Uses atomic exclusive file creation ("wx"), safely detects stale locks via process.kill(pid, 0),
// and never deletes a lock held by another running process.
import { mkdir, open, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { hostname } from "node:os";

export const DEFAULT_LOCK_PATH = "runs/promisewatch.lock";

export class LockHeldError extends Error {
  constructor(message, { pid = null, startedAt = null, lockPath = DEFAULT_LOCK_PATH } = {}) {
    super(message);
    this.name = "LockHeldError";
    this.code = "LOCK_HELD";
    this.pid = pid;
    this.startedAt = startedAt;
    this.lockPath = lockPath;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to another user.
    return err?.code === "EPERM";
  }
}

async function readLockRecord(lockPath) {
  try {
    const raw = await readFile(lockPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function acquireRunLock(lockPath = DEFAULT_LOCK_PATH, options = {}) {
  const pid = options.pid ?? process.pid;
  const nowFn = options.nowFn ?? (() => new Date().toISOString());
  const checkAlive = options.isAlive ?? isProcessAlive;
  await mkdir(dirname(lockPath), { recursive: true });

  const payload = JSON.stringify({
    pid,
    startedAt: nowFn(),
    hostname: hostname(),
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await open(lockPath, "wx");
      try {
        await handle.writeFile(payload, "utf8");
      } finally {
        await handle.close();
      }
      let released = false;
      return {
        lockPath,
        pid,
        async release() {
          if (released) return false;
          released = true;
          const current = await readLockRecord(lockPath);
          // Never remove a lock belonging to a different process.
          if (current && Number.isInteger(current.pid) && current.pid !== pid) {
            return false;
          }
          try {
            await unlink(lockPath);
            return true;
          } catch (err) {
            if (err?.code === "ENOENT") return false;
            throw err;
          }
        },
      };
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
      const existing = await readLockRecord(lockPath);
      const existingPid = existing?.pid ?? null;
      if (existingPid !== null && checkAlive(existingPid)) {
        throw new LockHeldError(
          `Another PromiseWatch process (PID ${existingPid}, started ${existing?.startedAt ?? "unknown"}) holds ${lockPath}.`,
          { pid: existingPid, startedAt: existing?.startedAt ?? null, lockPath }
        );
      }
      // Stale or corrupt lockfile: remove and retry atomic acquisition once.
      try {
        await unlink(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
      }
    }
  }

  throw new LockHeldError(`Could not acquire lockfile ${lockPath} due to concurrent startup.`, { lockPath });
}
