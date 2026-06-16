import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export async function startTask({ tasksDir, kind, input = {}, run, heartbeatIntervalMs = 30_000 }) {
  await mkdir(tasksDir, { recursive: true });
  const taskId = createTaskId(kind);
  const taskRef = path.join(tasksDir, `${taskId}.json`);
  const heartbeatRef = path.join(tasksDir, `${taskId}.heartbeat`);
  const started = new Date().toISOString();
  await writeTask(taskRef, {
    taskId,
    kind,
    status: "running",
    createdAt: started,
    updatedAt: started,
    heartbeatRef,
    pid: process.pid,
    input
  });
  await writeHeartbeat(heartbeatRef, { taskId, kind });
  const heartbeat = setInterval(() => {
    writeHeartbeat(heartbeatRef, { taskId, kind }).catch(() => {});
  }, heartbeatIntervalMs);
  heartbeat.unref?.();

  Promise.resolve()
    .then(run)
    .then((result) => {
      clearInterval(heartbeat);
      const failed = result?.ok === false;
      return writeTask(taskRef, {
        taskId,
        kind,
        status: failed ? "failed" : "completed",
        createdAt: started,
        updatedAt: new Date().toISOString(),
        heartbeatRef,
        pid: process.pid,
        input,
        result
      });
    })
    .catch((error) => {
      clearInterval(heartbeat);
      return writeTask(taskRef, {
        taskId,
        kind,
        status: "failed",
        createdAt: started,
        updatedAt: new Date().toISOString(),
        heartbeatRef,
        pid: process.pid,
        input,
        error: {
          message: error?.message ?? String(error),
          code: error?.code ?? "TASK_FAILED"
        }
      });
    });

  return {
    status: "running",
    taskId,
    taskRef,
    heartbeatRef,
    message: `${kind} task started`
  };
}

export async function readTaskStatus({ tasksDir, taskId, staleMs = 120_000 }) {
  const taskRef = path.join(tasksDir, `${taskId}.json`);
  const record = JSON.parse(await readFile(taskRef, "utf8"));
  const now = Date.now();
  const createdAtMs = Date.parse(record.createdAt);
  const heartbeat = await readHeartbeatStat(record.heartbeatRef ?? path.join(tasksDir, `${taskId}.heartbeat`));
  const elapsedMs = Number.isFinite(createdAtMs) ? Math.max(0, now - createdAtMs) : undefined;
  const lastHeartbeat = heartbeat ? heartbeat.mtime.toISOString() : undefined;
  const heartbeatAgeMs = heartbeat ? now - heartbeat.mtime.getTime() : undefined;
  const stale = record.status === "running" && (heartbeatAgeMs === undefined || heartbeatAgeMs > staleMs);
  return {
    ...record,
    status: stale ? "stale" : record.status,
    stale,
    elapsedMs,
    lastHeartbeat,
    pid: record.pid
  };
}

async function writeTask(taskRef, record) {
  const tempRef = `${taskRef}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  await writeFile(tempRef, JSON.stringify(record, null, 2), "utf8");
  await rename(tempRef, taskRef);
}

async function writeHeartbeat(heartbeatRef, { taskId, kind }) {
  await writeFile(
    heartbeatRef,
    JSON.stringify({ taskId, kind, pid: process.pid, updatedAt: new Date().toISOString() }, null, 2),
    "utf8"
  );
}

async function readHeartbeatStat(heartbeatRef) {
  try {
    return await stat(heartbeatRef);
  } catch {
    return undefined;
  }
}

function createTaskId(kind) {
  return `${safeId(kind)}-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

function safeId(value) {
  return String(value).replace(/[^A-Za-z0-9_-]/g, "_");
}
