import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, rm, stat, utimes } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { cleanupOrphanTempArtifacts } from "../src/git.js";
import { readTaskStatus, startTask } from "../src/tasks.js";
import { startRunTask } from "../src/server.js";
import { makeTempDir } from "./helpers.js";

test("startTask returns immediately and persists completed result", async () => {
  const tasksDir = await makeTempDir("moatasks-");
  const startedAt = Date.now();

  const started = await startTask({
    tasksDir,
    kind: "test",
    run: async () => {
      await delay(50);
      return { ok: true, value: 42 };
    }
  });

  assert.equal(started.status, "running");
  assert.ok(started.taskId);
  assert.ok(Date.now() - startedAt < 100);

  const completed = await waitForTask(tasksDir, started.taskId);
  assert.equal(completed.status, "completed");
  assert.deepEqual(completed.result, { ok: true, value: 42 });
});

test("startTask writes heartbeat metadata and readTaskStatus reports elapsed and stale tasks", async () => {
  const tasksDir = await makeTempDir("moatasks-heartbeat-");

  const started = await startTask({
    tasksDir,
    kind: "test",
    heartbeatIntervalMs: 20,
    run: async () => {
      await delay(120);
      return { ok: true };
    }
  });

  const heartbeatRef = path.join(tasksDir, `${started.taskId}.heartbeat`);
  await waitForFile(heartbeatRef);
  const running = await readTaskStatus({ tasksDir, taskId: started.taskId, staleMs: 10_000 });
  assert.equal(running.status, "running");
  assert.equal(typeof running.elapsedMs, "number");
  assert.ok(running.elapsedMs >= 0);
  assert.equal(typeof running.pid, "number");
  assert.ok(running.lastHeartbeat);

  const old = new Date(Date.now() - 60_000);
  await utimes(heartbeatRef, old, old);
  const stale = await readTaskStatus({ tasksDir, taskId: started.taskId, staleMs: 1 });
  assert.equal(stale.status, "stale");
  assert.equal(stale.stale, true);

  const completed = await waitForTask(tasksDir, started.taskId);
  assert.equal(completed.status, "completed");
});

test("startTask marks ok:false worker results as failed", async () => {
  const tasksDir = await makeTempDir("moatasks-failed-result-");

  const started = await startTask({
    tasksDir,
    kind: "implement",
    run: async () => ({ ok: false, error: { code: "WORKER_TIMEOUT", message: "timed out" } })
  });

  const failed = await waitForTask(tasksDir, started.taskId);
  assert.equal(failed.status, "failed");
  assert.equal(failed.result.error.code, "WORKER_TIMEOUT");
});

test("startRunTask deduplicates concurrent runs for the same project", async () => {
  const tasksDir = await makeTempDir("moatasks-run-");
  const runsDir = await makeTempDir("moaruns-dedupe-");
  const config = {
    moa: { tasksDir, runsDir },
    limits: { workerTimeoutMs: 30000 }
  };

  const first = await startRunTask({
    input: { repoRoot: "C:/tmp/project-a", goal: "Run once" },
    config,
    runFn: async ({ input }) => {
      await delay(80);
      return { ok: true, runId: input.runId, archiveDir: runsDir };
    }
  });
  const second = await startRunTask({
    input: { repoRoot: "C:/tmp/project-a", goal: "Run twice" },
    config,
    runFn: async ({ input }) => ({ ok: true, runId: input.runId })
  });

  assert.equal(first.status, "running");
  assert.equal(second.status, "already_running");
  assert.equal(second.runId, first.runId);
  assert.deepEqual(second.taskIds, first.taskIds);

  await waitForTask(tasksDir, first.taskId);
});

test("cleanupOrphanTempArtifacts removes only MoA orphan temp prefixes", async () => {
  const tempRoot = await makeTempDir("moacleanup-root-");
  const worktree = await mkdtemp(path.join(tempRoot, "moawt-"));
  const message = await mkdtemp(path.join(tempRoot, "moacodexmsg-"));
  const unrelated = await mkdtemp(path.join(tempRoot, "other-"));

  const result = await cleanupOrphanTempArtifacts({ tempRoots: [tempRoot] });

  assert.equal(result.cleanedWorktrees, 1);
  assert.equal(result.cleanedMessageDirs, 1);
  await assert.rejects(() => access(worktree));
  await assert.rejects(() => access(message));
  await access(unrelated);

  await rm(tempRoot, { recursive: true, force: true });
});

async function waitForTask(tasksDir, taskId) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = await readTaskStatus({ tasksDir, taskId });
    if (status.status !== "running") {
      return status;
    }
    await delay(20);
  }
  throw new Error(`Task ${taskId} did not finish`);
}

async function waitForFile(file) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await stat(file);
      return;
    } catch {
      await delay(10);
    }
  }
  throw new Error(`File did not appear: ${file}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
