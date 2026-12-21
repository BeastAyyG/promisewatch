import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockHeldError, acquireRunLock } from "../src/lock.mjs";

test("lockfile acquires, rejects live holder, and releases cleanly", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-lock-"));
  try {
    const lockPath = join(dir, "promisewatch.lock");
    const lock = await acquireRunLock(lockPath, { pid: 12345, isAlive: () => true });
    const record = JSON.parse(await readFile(lockPath, "utf8"));
    assert.equal(record.pid, 12345);
    assert.ok(record.startedAt);

    await assert.rejects(
      () => acquireRunLock(lockPath, { pid: 67890, isAlive: () => true }),
      (e) => e instanceof LockHeldError && e.code === "LOCK_HELD" && e.pid === 12345
    );

    assert.equal(await lock.release(), true);
    assert.equal(await lock.release(), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("lockfile recovers stale and corrupt locks without removing another live PID's lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pw-lock-stale-"));
  try {
    const lockPath = join(dir, "promisewatch.lock");
    await writeFile(lockPath, JSON.stringify({ pid: 99999, startedAt: "2026-01-01T00:00:00Z" }));

    const recovered = await acquireRunLock(lockPath, { pid: 11111, isAlive: () => false });
    const record = JSON.parse(await readFile(lockPath, "utf8"));
    assert.equal(record.pid, 11111);

    // Overwrite lockfile to simulate another process owning it: release must refuse to unlink it.
    await writeFile(lockPath, JSON.stringify({ pid: 22222, startedAt: "2026-01-01T00:00:00Z" }));
    assert.equal(await recovered.release(), false);
    assert.equal(JSON.parse(await readFile(lockPath, "utf8")).pid, 22222);

    // Corrupt lockfile is safely recovered.
    await writeFile(lockPath, "{not-json");
    const fromCorrupt = await acquireRunLock(lockPath, { pid: 33333, isAlive: () => true });
    assert.equal(await fromCorrupt.release(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
