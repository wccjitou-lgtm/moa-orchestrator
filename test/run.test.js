import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { listRuns, readRunStatus, retryNodeTask, runMoA, savePlanRecord, startRunTask } from "../src/server.js";
import { makeTempDir } from "./helpers.js";

test("runMoA plans once, implements nodes by dependency layer, and does not auto apply", async () => {
  let planCalls = 0;
  let active = 0;
  let peak = 0;
  const order = [];

  const result = await runMoA({
    input: { repoRoot: "C:/tmp/repo", goal: "Build three nodes", autoApply: false },
    config: {
      limits: { maxClaudeCallsPerRun: 1, maxParallelWorkers: 2, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: "gpt-5.3-codex" }
    },
    planFn: async ({ budget }) => {
      planCalls += 1;
      budget.consumeClaudeCall();
      return {
        summary: "three nodes",
        architecture: [],
        nodes: [
          node("n1", []),
          node("n2", ["n1"]),
          node("n3", ["n1"])
        ],
        risks: [],
        validation: []
      };
    },
    implementFn: async ({ input }) => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(input.node.id);
      await new Promise((resolve) => setTimeout(resolve, input.node.id === "n1" ? 20 : 10));
      active -= 1;
      return {
        ok: true,
        nodeId: input.node.id,
        patchRef: `C:/tmp/${input.node.id}.patch`,
        diff: `diff ${input.node.id}`,
        worktreeCleaned: true,
        codex: { exitCode: 0 }
      };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(planCalls, 1);
  assert.equal(peak <= 2, true);
  assert.equal(order[0], "n1");
  assert.deepEqual(new Set(order.slice(1)), new Set(["n2", "n3"]));
  assert.equal(result.autoApply, false);
  assert.equal(result.applied, false);
  assert.equal(result.implementations.length, 3);
});

test("runMoA refuses autoApply instead of bypassing confirmation", async () => {
  const result = await runMoA({
    input: { repoRoot: "C:/tmp/repo", goal: "Build", autoApply: true },
    config: {
      limits: { maxClaudeCallsPerRun: 1, maxParallelWorkers: 1, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: "gpt-5.3-codex" }
    },
    planFn: async ({ budget }) => {
      budget.consumeClaudeCall();
      return {
        summary: "one node",
        architecture: [],
        nodes: [node("n1", [])],
        risks: [],
        validation: []
      };
    },
    implementFn: async ({ input }) => ({
      ok: true,
      nodeId: input.node.id,
      patchRef: `C:/tmp/${input.node.id}.patch`,
      diff: `diff ${input.node.id}`,
      worktreeCleaned: true,
      codex: { exitCode: 0 }
    })
  });

  assert.equal(result.autoApply, true);
  assert.equal(result.applied, false);
  assert.match(result.note, /not applied/);
});

test("runMoA archives runs and reports partial worker failures", async () => {
  const runsDir = await makeTempDir("moaruns-");
  const result = await runMoA({
    input: { repoRoot: "C:/tmp/repo", goal: "Build", autoApply: false },
    config: {
      moa: { runsDir },
      limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 2, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: null }
    },
    planFn: async ({ budget }) => {
      budget.consumeClaudeCall();
      budget.recordClaudeUsage({ inputTokens: 5, outputTokens: 7, totalTokens: 12 });
      return {
        summary: "two independent nodes",
        architecture: [],
        nodes: [node("ok-node", []), node("failed-node", [])],
        risks: [],
        validation: [],
        usage: { inputTokens: 5, outputTokens: 7, totalTokens: 12 }
      };
    },
    implementFn: async ({ input }) => {
      if (input.node.id === "failed-node") {
        return {
          ok: false,
          nodeId: input.node.id,
          worktreeCleaned: true,
          codex: { exitCode: 1, timedOut: false, stderr: "worker failed" }
        };
      }
      return {
        ok: true,
        nodeId: input.node.id,
        patchRef: "C:/tmp/ok-node.patch",
        diff: "diff ok-node",
        worktreeCleaned: true,
        codex: { exitCode: 0, timedOut: false }
      };
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.summary.ok, 1);
  assert.equal(result.summary.failed, 1);
  assert.equal(result.summary.timeout, 0);
  assert.equal(result.usage.claudeCalls, 1);
  assert.equal(result.usage.claudeTokens, 12);
  assert.match(result.runId, /^run-/);
  assert.equal(result.archiveDir, path.join(runsDir, result.runId));

  const manifest = JSON.parse(await readFile(path.join(result.archiveDir, "manifest.json"), "utf8"));
  assert.equal(manifest.summary.failed, 1);
  assert.equal(manifest.nodes["ok-node"].status, "ok");
  assert.equal(manifest.nodes["failed-node"].status, "failed");
  assert.equal(await readFile(path.join(result.archiveDir, "ok-node.diff"), "utf8"), "diff ok-node");
});

test("startRunTask returns quickly and readRunStatus summarizes the whole run", async () => {
  const runsDir = await makeTempDir("moaruns-status-");
  const tasksDir = await makeTempDir("moatasks-status-");
  const startedAt = Date.now();
  const started = await startRunTask({
    input: { repoRoot: "C:/tmp/repo", goal: "Build async run", autoApply: false },
    config: {
      moa: { runsDir, tasksDir },
      limits: { workerTimeoutMs: 30000, maxParallelWorkers: 1 }
    },
    runFn: async ({ runId, config }) => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return runMoA({
        input: { repoRoot: "C:/tmp/repo", goal: "Build async run", autoApply: false },
        runId,
        config: {
          ...config,
          limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1, workerTimeoutMs: 30000 },
          claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
          codex: { command: "codex", model: null }
        },
        planFn: async ({ budget }) => {
          budget.consumeClaudeCall();
          return {
            summary: "two nodes",
            architecture: [],
            nodes: [node("a", []), node("b", ["a"])],
            risks: [],
            validation: []
          };
        },
        implementFn: async ({ input }) => ({
          ok: true,
          nodeId: input.node.id,
          patchRef: `C:/tmp/${input.node.id}.patch`,
          diff: `diff ${input.node.id}`,
          changedFiles: [`${input.node.id}.txt`],
          worktreeCleaned: true,
          codex: { exitCode: 0, timedOut: false }
        })
      });
    }
  });

  assert.equal(started.status, "running");
  assert.match(started.runId, /^run-/);
  assert.ok(Date.now() - startedAt < 10_000);

  const completed = await waitForRun(runsDir, started.runId);
  assert.equal(completed.status, "completed");
  assert.equal(completed.completedNodes, 2);
  assert.equal(completed.totalNodes, 2);
  assert.equal(completed.failedNodes, 0);
  assert.deepEqual(completed.results.map((item) => item.nodeId), ["a", "b"]);
});

test("runMoA passes transitive dependency patches to dependent nodes", async () => {
  const seen = {};
  const result = await runMoA({
    input: { repoRoot: "C:/tmp/repo", goal: "Build dependency chain", autoApply: false },
    config: {
      limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 2, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: null },
      moa: { runsDir: await makeTempDir("moaruns-") }
    },
    planFn: async ({ budget }) => {
      budget.consumeClaudeCall();
      return {
        summary: "chain",
        architecture: [],
        nodes: [
          node("core", []),
          node("tests", ["core"]),
          node("docs", ["tests"])
        ],
        risks: [],
        validation: []
      };
    },
    implementFn: async ({ input }) => {
      seen[input.node.id] = input.dependencyPatchRefs ?? [];
      return {
        ok: true,
        nodeId: input.node.id,
        patchRef: `C:/tmp/${input.node.id}.patch`,
        diff: `diff ${input.node.id}`,
        worktreeCleaned: true,
        codex: { exitCode: 0, timedOut: false }
      };
    }
  });

  assert.equal(result.ok, true);
  assert.deepEqual(seen.core, []);
  assert.deepEqual(seen.tests, ["C:/tmp/core.patch"]);
  assert.deepEqual(seen.docs, ["C:/tmp/core.patch", "C:/tmp/tests.patch"]);
});

test("runMoA serializes ready nodes that declare overlapping files", async () => {
  let active = 0;
  let peak = 0;
  const order = [];
  const result = await runMoA({
    input: { repoRoot: "C:/tmp/repo", goal: "Edit one shared file", autoApply: false },
    config: {
      limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 2, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: null },
      moa: { runsDir: await makeTempDir("moaruns-overlap-") }
    },
    planFn: async ({ budget }) => {
      budget.consumeClaudeCall();
      return {
        summary: "two overlap nodes",
        architecture: [],
        nodes: [
          { ...node("a", []), files: ["src/shared.js"] },
          { ...node("b", []), files: ["src/shared.js"] }
        ],
        risks: [],
        validation: []
      };
    },
    implementFn: async ({ input }) => {
      active += 1;
      peak = Math.max(peak, active);
      order.push(input.node.id);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
      return {
        ok: true,
        nodeId: input.node.id,
        patchRef: `C:/tmp/${input.node.id}.patch`,
        diff: `diff ${input.node.id}`,
        worktreeCleaned: true,
        codex: { exitCode: 0, timedOut: false }
      };
    }
  });

  assert.equal(result.ok, true);
  assert.equal(peak, 1);
  assert.deepEqual(order, ["a", "b"]);
  assert.equal(result.warnings.some((warning) => warning.code === "FILE_OVERLAP_SERIALIZED"), true);
});

test("runMoA forwards contextFiles into project planning", async () => {
  let plannedInput;
  await runMoA({
    input: {
      repoRoot: "C:/tmp/repo",
      goal: "Modify calc",
      contextFiles: ["src/calc.js", "test/calc.test.js"],
      autoApply: false
    },
    config: {
      limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: null },
      moa: { runsDir: await makeTempDir("moaruns-") }
    },
    planFn: async ({ input, budget }) => {
      plannedInput = input;
      budget.consumeClaudeCall();
      return {
        summary: "one node",
        architecture: [],
        nodes: [node("n1", [])],
        risks: [],
        validation: []
      };
    },
    implementFn: async ({ input }) => ({
      ok: true,
      nodeId: input.node.id,
      patchRef: `C:/tmp/${input.node.id}.patch`,
      diff: `diff ${input.node.id}`,
      worktreeCleaned: true,
      codex: { exitCode: 0, timedOut: false }
    })
  });

  assert.deepEqual(plannedInput.context.contextFiles, ["src/calc.js", "test/calc.test.js"]);
});

test("runMoA reuses a persisted planId without calling the planner", async () => {
  const runsDir = await makeTempDir("moaruns-planid-");
  const plansDir = await makeTempDir("moaplans-");
  const planRecord = await savePlanRecord({
    plansDir,
    input: { goal: "Use saved plan", scope: "project", context: { repoRoot: "C:/tmp/repo" } },
    plan: {
      summary: "saved plan",
      architecture: [],
      nodes: [node("saved-node", [])],
      risks: [],
      validation: []
    }
  });
  let planCalls = 0;

  const result = await runMoA({
    input: { planId: planRecord.planId, autoApply: false },
    config: {
      moa: { runsDir, plansDir },
      limits: { maxClaudeCallsPerRun: 0, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: null }
    },
    planFn: async () => {
      planCalls += 1;
      throw new Error("planner should not be called");
    },
    implementFn: async ({ input }) => ({
      ok: true,
      nodeId: input.node.id,
      patchRef: "C:/tmp/saved-node.patch",
      diff: "diff saved-node",
      worktreeCleaned: true,
      codex: { exitCode: 0, timedOut: false }
    })
  });

  assert.equal(result.ok, true);
  assert.equal(planCalls, 0);
  assert.equal(result.planId, planRecord.planId);
  assert.equal(result.usage.claudeCalls, 0);
  assert.equal(result.implementations[0].nodeId, "saved-node");
});

test("runMoA emits progress updates while planning and implementing nodes", async () => {
  const progressEvents = [];
  const result = await runMoA({
    input: { repoRoot: "C:/tmp/repo", goal: "Build two nodes", autoApply: false },
    config: {
      limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1, workerTimeoutMs: 30000 },
      claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
      codex: { command: "codex", model: null },
      moa: { runsDir: await makeTempDir("moaruns-") }
    },
    progress: async (event) => progressEvents.push(event),
    planFn: async ({ budget }) => {
      budget.consumeClaudeCall();
      return {
        summary: "two nodes",
        architecture: [],
        nodes: [node("n1", []), node("n2", ["n1"])],
        risks: [],
        validation: []
      };
    },
    implementFn: async ({ input }) => ({
      ok: true,
      nodeId: input.node.id,
      patchRef: `C:/tmp/${input.node.id}.patch`,
      diff: `diff ${input.node.id}`,
      worktreeCleaned: true,
      codex: { exitCode: 0, timedOut: false }
    })
  });

  assert.equal(result.ok, true);
  assert.deepEqual(
    progressEvents.map((event) => event.stage),
    ["planning", "planned", "implementing", "implemented", "implementing", "implemented", "archived"]
  );
  assert.equal(progressEvents.find((event) => event.stage === "implementing" && event.nodeId === "n2").completed, 1);
});

test("runMoA concurrent runs use distinct run IDs and archives", async () => {
  const runsDir = await makeTempDir("moaruns-concurrent-");
  const config = {
    limits: { maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1, workerTimeoutMs: 30000 },
    claude: { apiKey: "test", baseUrl: "https://api.anthropic.com", model: "claude-opus-4-8", maxTokens: 128 },
    codex: { command: "codex", model: null },
    moa: { runsDir }
  };
  const planFn = async ({ budget }) => {
    budget.consumeClaudeCall();
    return {
      summary: "one node",
      architecture: [],
      nodes: [node("n1", [])],
      risks: [],
      validation: []
    };
  };
  const implementFn = async ({ input }) => ({
    ok: true,
    nodeId: input.node.id,
    patchRef: `C:/tmp/${input.node.id}.patch`,
    diff: `diff ${input.node.id}`,
    worktreeCleaned: true,
    codex: { exitCode: 0, timedOut: false }
  });

  const [first, second] = await Promise.all([
    runMoA({ input: { repoRoot: "C:/tmp/repo", goal: "Run A" }, config, planFn, implementFn }),
    runMoA({ input: { repoRoot: "C:/tmp/repo", goal: "Run B" }, config, planFn, implementFn })
  ]);

  assert.notEqual(first.runId, second.runId);
  assert.notEqual(first.archiveDir, second.archiveDir);
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
});

test("listRuns returns recent run summaries newest first and can filter by project", async () => {
  const runsDir = await makeTempDir("moaruns-list-");
  await writeFakeManifest(runsDir, "run-old", {
    createdAt: "2026-01-01T00:00:00.000Z",
    project: "C:/repo-a",
    goal: "old",
    status: "completed",
    nodeCount: 1
  });
  await writeFakeManifest(runsDir, "run-new", {
    createdAt: "2026-01-02T00:00:00.000Z",
    project: "C:/repo-a",
    goal: "new",
    status: "partial_failure",
    nodeCount: 2
  });
  await writeFakeManifest(runsDir, "run-other", {
    createdAt: "2026-01-03T00:00:00.000Z",
    project: "C:/repo-b",
    goal: "other",
    status: "completed",
    nodeCount: 1
  });

  const all = await listRuns({ runsDir, limit: 2 });
  assert.deepEqual(all.runs.map((item) => item.runId), ["run-other", "run-new"]);

  const filtered = await listRuns({ runsDir, project: "C:/repo-a" });
  assert.deepEqual(filtered.runs.map((item) => item.runId), ["run-new", "run-old"]);
});

test("retryNodeTask re-runs a failed node from the archived plan and updates the run", async () => {
  const runsDir = await makeTempDir("moaruns-retry-");
  const runId = "run-retry";
  const archiveDir = path.join(runsDir, runId);
  const plan = {
    summary: "retry plan",
    architecture: [],
    nodes: [node("core", []), node("tests", ["core"])],
    risks: [],
    validation: []
  };
  await writeFakeRunArchive({
    archiveDir,
    runId,
    project: "C:/tmp/repo",
    goal: "Retry tests",
    plan,
    manifestNodes: {
      core: { status: "ok", ok: true, patchRef: "C:/tmp/core.patch", changedFiles: ["src/core.js"] },
      tests: { status: "failed", ok: false, changedFiles: [] }
    }
  });

  const result = await retryNodeTask({
    input: { runId, nodeId: "tests" },
    config: {
      moa: { runsDir },
      limits: { workerTimeoutMs: 30000 },
      codex: { command: "codex", model: null }
    },
    implementFn: async ({ input }) => {
      assert.deepEqual(input.dependencyPatchRefs, ["C:/tmp/core.patch"]);
      return {
        ok: true,
        nodeId: input.node.id,
        patchRef: "C:/tmp/tests.patch",
        diff: "diff tests",
        changedFiles: ["test/core.test.js"],
        worktreeCleaned: true,
        codex: { exitCode: 0, timedOut: false }
      };
    }
  });

  assert.equal(result.ok, true);
  const status = await readRunStatus({ runsDir, runId });
  assert.equal(status.status, "completed");
  assert.equal(status.completedNodes, 2);
  assert.equal(status.failedNodes, 0);
  assert.equal(status.results.find((item) => item.nodeId === "tests").patchRef, path.join(archiveDir, "tests.diff"));
});

function node(id, dependsOn) {
  return {
    id,
    goal: `Goal ${id}`,
    dependsOn,
    interfaces: [],
    route: [],
    acceptance: []
  };
}

async function waitForRun(runsDir, runId) {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const status = await readRunStatus({ runsDir, runId });
    if (status.status !== "running") {
      return status;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Run ${runId} did not finish`);
}

async function writeFakeManifest(runsDir, runId, manifest) {
  const dir = path.join(runsDir, runId);
  await import("node:fs/promises").then(({ mkdir }) => mkdir(dir, { recursive: true }));
  await writeFile(
    path.join(dir, "manifest.json"),
    JSON.stringify({ runId, generatedAt: manifest.createdAt, ...manifest }, null, 2),
    "utf8"
  );
}

async function writeFakeRunArchive({ archiveDir, runId, project, goal, plan, manifestNodes }) {
  await import("node:fs/promises").then(({ mkdir }) => mkdir(archiveDir, { recursive: true }));
  await writeFile(path.join(archiveDir, "plan.json"), JSON.stringify(plan, null, 2), "utf8");
  await writeFile(
    path.join(archiveDir, "manifest.json"),
    JSON.stringify(
      {
        runId,
        createdAt: "2026-01-01T00:00:00.000Z",
        generatedAt: "2026-01-01T00:00:00.000Z",
        project,
        goal,
        status: "partial_failure",
        nodeCount: plan.nodes.length,
        completedNodes: 1,
        failedNodes: 1,
        summary: { ok: 1, failed: 1, timeout: 0 },
        usage: { claudeCalls: 1, claudeTokens: 0 },
        nodes: manifestNodes
      },
      null,
      2
    ),
    "utf8"
  );
}
