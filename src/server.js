#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import path from "node:path";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { RunBudget } from "./budget.js";
import { loadConfig } from "./config.js";
import { applyPatchTool, cleanupActiveWorktrees, cleanupOrphanTempArtifacts } from "./git.js";
import { implementNode } from "./implementer.js";
import { planWithClaude } from "./planner.js";
import { runProcess } from "./proc.js";
import { toolSchemas, validateToolInput } from "./schema.js";
import { toolFailure, workerFailure } from "./errors.js";
import { readTaskStatus, startTask } from "./tasks.js";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const activeRunsByProject = new Map();

export async function health(config = loadConfig()) {
  const [git, codex] = await Promise.all([
    checkCommand("git", ["--version"], { shell: false }),
    checkCommand(config.codex.command, ["--help"], { shell: true })
  ]);

  return {
    ok: git.ok && codex.ok,
    dependencies: {
      node: { ok: true, detail: process.version },
      git,
      codex
    },
    config: config.safeSummary()
  };
}

export function createServer(config = loadConfig()) {
  const server = new Server(
    {
      name: "moa",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      }
    }
  );

  const handlers = {
    "moa.health": {
      description: "Check local MoA dependencies and safe config summary.",
      handler: async (input) => {
        validateToolInput("moa.health", input);
        return health(config);
      }
    },
    "moa.plan": {
      description: "Plan a project or node using Claude via Anthropic Messages API.",
      handler: async (input, extra) => {
        const validated = validateToolInput("moa.plan", input);
        const budget = new RunBudget(config.limits);
        const plan = await planWithClaude({ input: validated, config, budget, progress: progressReporter(extra) });
        const saved = await savePlanRecord({ plansDir: config.moa.plansDir, input: validated, plan });
        return { ...plan, planId: saved.planId, planRef: saved.planRef };
      }
    },
    "moa.implement": {
      description: "Run a Codex implementation worker in an isolated worktree.",
      handler: async (input, extra) => {
        validateToolInput("moa.implement", input);
        return startImplementTask({ input, config, progress: progressReporter(extra) });
      }
    },
    "moa.apply": {
      description: "Preview or apply a patch to the main workspace.",
      handler: async (input) => {
        const validated = validateToolInput("moa.apply", input);
        return applyPatchTool({ ...validated, runsDir: config.moa.runsDir });
      }
    },
    "moa.run": {
      description: "Plan and implement nodes with bounded Claude and Codex workers.",
      handler: async (input, extra) => {
        const validated = validateToolInput("moa.run", input);
        return startRunTask({ input: validated, config, progress: progressReporter(extra) });
      }
    },
    "moa.taskStatus": {
      description: "Look up an asynchronous MoA task by id.",
      handler: async (input) => {
        const validated = validateToolInput("moa.taskStatus", input);
        if (validated.runId) {
          return readRunStatus({ runsDir: config.moa.runsDir, runId: validated.runId });
        }
        return readTaskStatus({ tasksDir: config.moa.tasksDir, taskId: validated.taskId });
      }
    },
    "moa.listRuns": {
      description: "List recent MoA run summaries.",
      handler: async (input) => {
        const validated = validateToolInput("moa.listRuns", input);
        return listRuns({ runsDir: config.moa.runsDir, ...validated });
      }
    },
    "moa.retryNode": {
      description: "Retry a failed node from an archived run without re-planning.",
      handler: async (input) => {
        const validated = validateToolInput("moa.retryNode", input);
        return startRetryNodeTask({ input: validated, config });
      }
    },
    "moa.cleanup": {
      description: "Clean orphaned MoA worker temp directories.",
      handler: async (input) => {
        validateToolInput("moa.cleanup", input);
        return cleanupOrphanTempArtifacts();
      }
    }
  };

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: Object.entries(handlers).map(([name, handler]) => ({
      name,
      description: handler.description,
      inputSchema: toolSchemas[name]
    }))
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const name = request.params.name;
    const entry = handlers[name];
    try {
      if (!entry) {
        throw new Error(`Unknown tool: ${name}`);
      }
      const result = await entry.handler(request.params.arguments ?? {}, extra);
      return {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result
      };
    } catch (error) {
      const result = toolFailure(error);
      return {
        isError: true,
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result
      };
    }
  });

  return server;
}

export async function startImplementTask({ input, config, progress, implementFn = implementNode }) {
  const validated = validateToolInput("moa.implement", input);
  return startTask({
    tasksDir: config.moa.tasksDir,
    kind: "implement",
    input: { repoRoot: validated.repoRoot, nodeId: validated.node.id },
    run: () => implementFn({ input: validated, config, progress })
  });
}

export async function startRunTask({ input, config, progress, runFn = runMoA }) {
  const validated = validateToolInput("moa.run", input);
  const repoRoot = await resolveRunRepoRoot({ input: validated, config });
  const goal = await resolveRunGoal({ input: validated, config });
  const projectKey = path.resolve(repoRoot).toLowerCase();
  const existing = activeRunsByProject.get(projectKey);
  if (existing) {
    const status = await readTaskStatus({ tasksDir: config.moa.tasksDir, taskId: existing.taskId }).catch(() => null);
    if (!status || status.status === "running") {
      return {
        status: "already_running",
        runId: existing.runId,
        taskId: existing.taskId,
        taskIds: [existing.taskId],
        message: `Run already active for ${validated.repoRoot}`
      };
    }
    activeRunsByProject.delete(projectKey);
  }

  const runId = createRunId();
  let task;
  const taskIds = [];
  task = await startTask({
    tasksDir: config.moa.tasksDir,
    kind: "run",
    input: { repoRoot, goal, planId: validated.planId, runId },
    run: async () => {
      try {
        return await runFn({ input: { ...validated, repoRoot, goal }, config, progress, runId, taskIds });
      } finally {
        activeRunsByProject.delete(projectKey);
      }
    }
  });
  taskIds.push(task.taskId);
  await writeRunArchiveState({
    runsDir: config.moa.runsDir,
    runId,
    repoRoot,
    goal,
    planId: validated.planId,
    status: "running",
    taskIds
  });
  activeRunsByProject.set(projectKey, { runId, taskId: task.taskId });
  return {
    ...task,
    runId,
    taskIds: [task.taskId],
    message: "Run task started"
  };
}

export async function runMoA({
  input,
  config,
  planFn = planWithClaude,
  implementFn = implementNode,
  progress,
  runId: providedRunId,
  taskIds = []
}) {
  const validated = validateToolInput("moa.run", input);
  const budget = new RunBudget(config.limits);
  const runId = providedRunId ?? createRunId();
  const { plan, planId, repoRoot, goal } = await loadOrCreateRunPlan({
    input: validated,
    config,
    budget,
    planFn,
    progress,
    runId
  });
  await writeRunArchiveState({
    runsDir: config.moa?.runsDir,
    runId,
    repoRoot,
    goal,
    planId,
    plan,
    usage: budget.snapshot(),
    status: "running",
    taskIds
  });
  await emitProgress(progress, { stage: "planning", runId, completed: 0, total: 0, message: "Planning nodes" });
  await emitProgress(progress, {
    stage: "planned",
    runId,
    completed: 0,
    total: plan.nodes.length,
    message: `Planned ${plan.nodes.length} node(s)`
  });
  const implementations = [];
  const completed = new Set();
  const failed = new Set();
  const patchRefsByNode = new Map();
  const pending = new Map(plan.nodes.map((node) => [node.id, node]));
  const warnings = [];

  while (pending.size > 0) {
    const ready = [...pending.values()].filter((node) => node.dependsOn.every((id) => completed.has(id)));
    if (ready.length === 0) {
      for (const node of pending.values()) {
        const blockedBy = node.dependsOn.filter((id) => failed.has(id) || !completed.has(id));
        implementations.push({
          ok: false,
          status: "failed",
          nodeId: node.id,
          error: workerFailure(
            "DEPENDENCY_NOT_COMPLETED",
            `Skipped because dependencies did not complete: ${blockedBy.join(", ") || "unknown"}`,
            { blockedBy }
          )
        });
      }
      pending.clear();
      break;
    }

    const batches = batchReadyNodesByFileOverlap(ready);
    if (batches.length > 1) {
      warnings.push(overlapWarning(ready));
    }
    const layerPairs = [];
    for (const batch of batches) {
      const batchResults = await Promise.all(
        batch.map(async (node) => {
          const completedBefore = implementations.filter((item) => item.ok).length + layerPairs.filter((item) => item.result.ok).length;
          await emitProgress(progress, {
            stage: "implementing",
            runId,
            nodeId: node.id,
            completed: completedBefore,
            total: plan.nodes.length,
            message: `Implementing ${node.id}`
          });
          return budget.withWorkerSlot(() =>
            runWorkerSafely({
              node,
              validated: { ...validated, repoRoot, goal },
              plan,
              config,
              implementFn,
              dependencyPatchRefs: dependencyPatchRefsFor(node, plan.nodes, patchRefsByNode)
            })
          );
        })
      );
      for (const [index, node] of batch.entries()) {
        layerPairs.push({ node, result: batchResults[index] });
      }
    }
    const layerResults = layerPairs.map((item) => item.result);

    implementations.push(...layerResults);
    for (const { node, result } of layerPairs) {
      await emitProgress(progress, {
        stage: "implemented",
        runId,
        nodeId: node.id,
        completed: implementations.filter((item) => item.ok).length,
        total: plan.nodes.length,
        message: `Finished ${node.id} with status ${result.status ?? classifyWorkerStatus(result)}`
      });
      pending.delete(node.id);
      if (result.ok) {
        completed.add(node.id);
        if (result.patchRef) {
          patchRefsByNode.set(node.id, result.patchRef);
        }
      } else {
        failed.add(node.id);
      }
    }
    await writeRunArchiveState({
      runsDir: config.moa?.runsDir,
      runId,
      repoRoot,
      goal,
      planId,
      plan,
      implementations,
      summary: summarizeImplementations(implementations),
      usage: budget.snapshot(),
      warnings,
      status: "running",
      taskIds
    });
  }
  const summary = summarizeImplementations(implementations);
  const usage = budget.snapshot();
  const finalStatus = implementations.every((item) => item.ok) ? "completed" : "partial_failure";
  const archiveDir = await archiveRun({
    runsDir: config.moa?.runsDir,
    runId,
    repoRoot,
    goal,
    planId,
    plan,
    implementations,
    summary,
    usage,
    warnings,
    status: finalStatus,
    taskIds
  });
  await emitProgress(progress, {
    stage: "archived",
    runId,
    completed: summary.ok,
    total: implementations.length,
    message: `Archived run ${runId}`
  });

  return {
    ok: implementations.every((item) => item.ok),
    runId,
    planId,
    archiveDir,
    autoApply: validated.autoApply === true,
    applied: false,
    note: validated.autoApply === true ? "autoApply requested but patches were not applied; call moa.apply with confirm:true." : undefined,
    summary,
    usage,
    warnings,
    plan,
    implementations
  };
}

async function loadOrCreateRunPlan({ input, config, budget, planFn, progress, runId }) {
  if (input.planId) {
    const record = await readPlanRecord({ plansDir: config.moa.plansDir, planId: input.planId });
    const repoRoot = input.repoRoot ?? record.input?.context?.repoRoot;
    if (!repoRoot) {
      throw new Error(`Plan ${input.planId} does not include context.repoRoot; pass repoRoot to moa.run`);
    }
    return {
      plan: record.plan,
      planId: input.planId,
      repoRoot,
      goal: input.goal ?? record.input?.goal ?? record.plan.summary
    };
  }

  const repoRoot = input.repoRoot;
  const goal = input.goal;
  const plan = await planFn({
    input: {
      goal,
      scope: "project",
      context: {
        repoRoot,
        contextFiles: input.contextFiles ?? []
      }
    },
    config,
    budget,
    progress
  });
  return { plan, planId: undefined, repoRoot, goal };
}

export async function savePlanRecord({ plansDir, input, plan }) {
  const planId = createPlanId();
  await mkdir(plansDir, { recursive: true });
  const planRef = path.join(plansDir, `${planId}.json`);
  const record = {
    planId,
    planRef,
    createdAt: new Date().toISOString(),
    input: redactPlanInput(input),
    plan
  };
  await writeFile(planRef, JSON.stringify(record, null, 2), "utf8");
  return record;
}

async function readPlanRecord({ plansDir, planId }) {
  return JSON.parse(await readFile(path.join(plansDir, `${planId}.json`), "utf8"));
}

function redactPlanInput(input) {
  return {
    goal: input.goal,
    scope: input.scope,
    node: input.node,
    context: input.context
  };
}

async function resolveRunRepoRoot({ input, config }) {
  if (input.repoRoot) {
    return input.repoRoot;
  }
  if (input.planId) {
    const record = await readPlanRecord({ plansDir: config.moa.plansDir, planId: input.planId });
    if (record.input?.context?.repoRoot) {
      return record.input.context.repoRoot;
    }
  }
  throw new Error("moa.run.repoRoot is required when the persisted plan does not include context.repoRoot");
}

async function resolveRunGoal({ input, config }) {
  if (input.goal) {
    return input.goal;
  }
  if (input.planId) {
    const record = await readPlanRecord({ plansDir: config.moa.plansDir, planId: input.planId });
    return record.input?.goal ?? record.plan?.summary ?? `Run ${input.planId}`;
  }
  return input.goal;
}

export async function readRunStatus({ runsDir, runId }) {
  const manifest = await readRunManifest({ runsDir, runId });
  return runStatusFromManifest(manifest);
}

export async function listRuns({ runsDir, limit = 10, project } = {}) {
  let entries = [];
  try {
    entries = await readdir(runsDir, { withFileTypes: true });
  } catch {
    return { runs: [] };
  }
  const runs = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) {
      continue;
    }
    try {
      const manifest = await readRunManifest({ runsDir, runId: entry.name });
      const summary = runSummaryFromManifest(manifest);
      if (!project || path.resolve(summary.project).toLowerCase() === path.resolve(project).toLowerCase()) {
        runs.push(summary);
      }
    } catch {
      // Ignore incomplete archives while a run is being created.
    }
  }
  runs.sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
  return { runs: runs.slice(0, limit) };
}

export async function startRetryNodeTask({ input, config, implementFn = implementNode }) {
  const validated = validateToolInput("moa.retryNode", input);
  return startTask({
    tasksDir: config.moa.tasksDir,
    kind: "retryNode",
    input: validated,
    run: () => retryNodeTask({ input: validated, config, implementFn })
  });
}

export async function retryNodeTask({ input, config, implementFn = implementNode }) {
  const validated = validateToolInput("moa.retryNode", input);
  const manifest = await readRunManifest({ runsDir: config.moa.runsDir, runId: validated.runId });
  const archiveDir = path.join(config.moa.runsDir, validated.runId);
  const plan = JSON.parse(await readFile(path.join(archiveDir, "plan.json"), "utf8"));
  const node = plan.nodes.find((item) => item.id === validated.nodeId);
  if (!node) {
    throw new Error(`Run ${validated.runId} does not include node ${validated.nodeId}`);
  }
  const dependencyPatchRefs = dependencyPatchRefsFromManifest(node, plan.nodes, manifest);
  const result = await implementFn({
    input: {
      repoRoot: manifest.project,
      dependencyPatchRefs,
      planSummary: plan.summary,
      node,
      timeoutMs: config.limits.workerTimeoutMs
    },
    config
  });
  await updateRunNodeResult({ runsDir: config.moa.runsDir, runId: validated.runId, manifest, plan, result });
  return result;
}

function progressReporter(extra) {
  return async (event) => {
    const progressToken = extra?._meta?.progressToken;
    if (progressToken === undefined || !extra?.sendNotification) {
      return;
    }
    await extra.sendNotification({
      method: "notifications/progress",
      params: {
        progressToken,
        progress: event.completed,
        total: event.total,
        message: `${event.stage}${event.nodeId ? ` ${event.nodeId}` : ""}: ${event.message}`
      }
    });
  };
}

async function emitProgress(progress, event) {
  if (progress) {
    await progress(event);
  }
}

async function runWorkerSafely({ node, validated, plan, config, implementFn, dependencyPatchRefs = [] }) {
  try {
    const result = await implementFn({
      input: {
        repoRoot: validated.repoRoot,
        dependencyPatchRefs,
        planSummary: plan.summary,
        node,
        timeoutMs: config.limits.workerTimeoutMs
      },
      config
    });
    return {
      ...result,
      nodeId: result.nodeId ?? node.id,
      status: classifyWorkerStatus(result)
    };
  } catch (error) {
    return {
      ok: false,
      nodeId: node.id,
      status: "failed",
      error: workerFailure("WORKER_EXCEPTION", error.message, { cause: error.message })
    };
  }
}

function dependencyPatchRefsFor(node, nodes, patchRefsByNode) {
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const refs = [];
  const seenNodes = new Set();
  const seenRefs = new Set();

  const visit = (nodeId) => {
    if (seenNodes.has(nodeId)) {
      return;
    }
    seenNodes.add(nodeId);
    const dependency = byId.get(nodeId);
    for (const parentId of dependency?.dependsOn ?? []) {
      visit(parentId);
    }
    const patchRef = patchRefsByNode.get(nodeId);
    if (patchRef && !seenRefs.has(patchRef)) {
      seenRefs.add(patchRef);
      refs.push(patchRef);
    }
  };

  for (const nodeId of node.dependsOn) {
    visit(nodeId);
  }
  return refs;
}

function batchReadyNodesByFileOverlap(nodes) {
  const batches = [];
  for (const node of nodes) {
    let placed = false;
    for (const batch of batches) {
      if (!nodeOverlapsBatch(node, batch)) {
        batch.push(node);
        placed = true;
        break;
      }
    }
    if (!placed) {
      batches.push([node]);
    }
  }
  return batches;
}

function nodeOverlapsBatch(node, batch) {
  const nodeFiles = normalizedNodeFiles(node);
  if (nodeFiles.size === 0) {
    return false;
  }
  for (const other of batch) {
    for (const file of normalizedNodeFiles(other)) {
      if (nodeFiles.has(file)) {
        return true;
      }
    }
  }
  return false;
}

function overlapWarning(nodes) {
  const filesByNode = new Map(nodes.map((node) => [node.id, normalizedNodeFiles(node)]));
  const files = new Set();
  const nodeIds = new Set();
  for (let i = 0; i < nodes.length; i += 1) {
    for (let j = i + 1; j < nodes.length; j += 1) {
      for (const file of filesByNode.get(nodes[i].id)) {
        if (filesByNode.get(nodes[j].id).has(file)) {
          files.add(file);
          nodeIds.add(nodes[i].id);
          nodeIds.add(nodes[j].id);
        }
      }
    }
  }
  return {
    code: "FILE_OVERLAP_SERIALIZED",
    message: "Ready nodes declared overlapping files and were serialized within the dependency layer.",
    nodes: [...nodeIds],
    files: [...files]
  };
}

function normalizedNodeFiles(node) {
  return new Set((node.files ?? []).map((file) => file.replace(/\\/g, "/").replace(/^\/+/, "")));
}

function classifyWorkerStatus(result) {
  if (result.ok) {
    return "ok";
  }
  return result.codex?.timedOut ? "timeout" : "failed";
}

function summarizeImplementations(implementations) {
  const summary = { ok: 0, failed: 0, timeout: 0 };
  for (const item of implementations) {
    const status = item.status ?? classifyWorkerStatus(item);
    if (status === "ok") {
      summary.ok += 1;
    } else if (status === "timeout") {
      summary.timeout += 1;
    } else {
      summary.failed += 1;
    }
  }
  return summary;
}

async function archiveRun({
  runsDir,
  runId,
  repoRoot,
  goal,
  planId,
  plan,
  implementations,
  summary,
  usage,
  warnings = [],
  status,
  taskIds = []
}) {
  return writeRunArchiveState({
    runsDir,
    runId,
    repoRoot,
    goal,
    planId,
    plan,
    implementations,
    summary,
    usage,
    warnings,
    status,
    taskIds
  });
}

async function writeRunArchiveState({
  runsDir,
  runId,
  repoRoot,
  goal,
  planId,
  plan,
  implementations = [],
  summary = summarizeImplementations(implementations),
  usage,
  warnings = [],
  status = "running",
  taskIds = []
}) {
  const archiveDir = path.join(runsDir ?? path.join(PROJECT_ROOT, ".moa", "runs"), runId);
  await mkdir(archiveDir, { recursive: true });
  if (plan) {
    await writeFile(path.join(archiveDir, "plan.json"), JSON.stringify(plan, null, 2), "utf8");
  }
  const createdAt = await existingRunCreatedAt(archiveDir);
  const manifest = {
    runId,
    createdAt,
    generatedAt: new Date().toISOString(),
    project: repoRoot,
    goal,
    planId,
    status,
    taskIds,
    nodeCount: plan?.nodes?.length ?? 0,
    completedNodes: summary.ok,
    failedNodes: summary.failed + summary.timeout,
    summary,
    usage,
    warnings,
    nodes: {}
  };

  for (const item of implementations) {
    const safeId = safeFileId(item.nodeId ?? "node");
    const status = item.status ?? classifyWorkerStatus(item);
    let archivedPatchRef;
    const diffForArchive = item.diffTruncated && item.patchRef ? await readFile(item.patchRef, "utf8") : item.diff;
    if (diffForArchive) {
      archivedPatchRef = path.join(archiveDir, `${safeId}.diff`);
      await writeFile(archivedPatchRef, diffForArchive, "utf8");
    }
    await writeFile(
      path.join(archiveDir, `${safeId}.summary.json`),
      JSON.stringify({ nodeId: item.nodeId, status, ok: item.ok, patchRef: archivedPatchRef }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(archiveDir, `${safeId}.log.json`),
      JSON.stringify(item.codex ?? item.error ?? {}, null, 2),
      "utf8"
    );
    manifest.nodes[item.nodeId] = {
      status,
      ok: item.ok === true,
      patchRef: archivedPatchRef,
      originalPatchRef: item.patchRef,
      changedFiles: item.changedFiles ?? [],
      diffBytes: item.diffBytes,
      diffTruncated: item.diffTruncated === true,
      exitCode: item.codex?.exitCode,
      timedOut: item.codex?.timedOut === true
    };
  }

  await writeFile(path.join(archiveDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return archiveDir;
}

async function existingRunCreatedAt(archiveDir) {
  try {
    const existing = JSON.parse(await readFile(path.join(archiveDir, "manifest.json"), "utf8"));
    return existing.createdAt ?? existing.generatedAt ?? new Date().toISOString();
  } catch {
    return new Date().toISOString();
  }
}

async function readRunManifest({ runsDir, runId }) {
  return JSON.parse(await readFile(path.join(runsDir, runId, "manifest.json"), "utf8"));
}

function runStatusFromManifest(manifest) {
  const results = Object.entries(manifest.nodes ?? {}).map(([nodeId, entry]) => ({ nodeId, ...entry }));
  return {
    runId: manifest.runId,
    status: manifest.status ?? inferRunStatus(manifest),
    project: manifest.project,
    goal: manifest.goal,
    planId: manifest.planId,
    createdAt: manifest.createdAt,
    updatedAt: manifest.generatedAt,
    completedNodes: manifest.completedNodes ?? results.filter((item) => item.status === "ok").length,
    totalNodes: manifest.nodeCount ?? results.length,
    failedNodes:
      manifest.failedNodes ??
      results.filter((item) => item.status === "failed" || item.status === "timeout").length,
    summary: manifest.summary,
    usage: manifest.usage,
    warnings: manifest.warnings ?? [],
    results
  };
}

function runSummaryFromManifest(manifest) {
  return {
    runId: manifest.runId,
    project: manifest.project,
    goal: manifest.goal,
    status: manifest.status ?? inferRunStatus(manifest),
    nodeCount: manifest.nodeCount ?? Object.keys(manifest.nodes ?? {}).length,
    createdAt: manifest.createdAt ?? manifest.generatedAt
  };
}

function inferRunStatus(manifest) {
  const failed = manifest.summary?.failed ?? 0;
  const timeout = manifest.summary?.timeout ?? 0;
  if (failed + timeout > 0) {
    return "partial_failure";
  }
  return "completed";
}

function dependencyPatchRefsFromManifest(node, nodes, manifest) {
  const refs = [];
  const seen = new Set();
  const byId = new Map(nodes.map((item) => [item.id, item]));
  const visit = (nodeId) => {
    if (seen.has(nodeId)) {
      return;
    }
    seen.add(nodeId);
    const dependency = byId.get(nodeId);
    for (const parentId of dependency?.dependsOn ?? []) {
      visit(parentId);
    }
    const entry = manifest.nodes?.[nodeId];
    if (entry?.status === "ok" && entry.patchRef) {
      refs.push(entry.patchRef);
    }
  };
  for (const nodeId of node.dependsOn) {
    visit(nodeId);
  }
  return refs;
}

async function updateRunNodeResult({ runsDir, runId, manifest, plan, result }) {
  const archiveDir = path.join(runsDir, runId);
  const safeId = safeFileId(result.nodeId);
  const status = classifyWorkerStatus(result);
  let archivedPatchRef = result.patchRef;
  const diffForArchive = result.diffTruncated && result.patchRef ? await readFile(result.patchRef, "utf8") : result.diff;
  if (diffForArchive) {
    archivedPatchRef = path.join(archiveDir, `${safeId}.diff`);
    await writeFile(archivedPatchRef, diffForArchive, "utf8");
  }
  await writeFile(
    path.join(archiveDir, `${safeId}.summary.json`),
    JSON.stringify({ nodeId: result.nodeId, status, ok: result.ok, patchRef: archivedPatchRef }, null, 2),
    "utf8"
  );
  await writeFile(
    path.join(archiveDir, `${safeId}.log.json`),
    JSON.stringify(result.codex ?? result.error ?? {}, null, 2),
    "utf8"
  );
  manifest.nodes[result.nodeId] = {
    status,
    ok: result.ok === true,
    patchRef: archivedPatchRef,
    originalPatchRef: result.patchRef,
    changedFiles: result.changedFiles ?? [],
    diffBytes: result.diffBytes,
    diffTruncated: result.diffTruncated === true,
    exitCode: result.codex?.exitCode,
    timedOut: result.codex?.timedOut === true
  };
  const entries = Object.values(manifest.nodes);
  const summary = {
    ok: entries.filter((item) => item.status === "ok").length,
    failed: entries.filter((item) => item.status === "failed").length,
    timeout: entries.filter((item) => item.status === "timeout").length
  };
  manifest.summary = summary;
  manifest.completedNodes = summary.ok;
  manifest.failedNodes = summary.failed + summary.timeout;
  manifest.status = manifest.failedNodes === 0 && summary.ok === plan.nodes.length ? "completed" : "partial_failure";
  manifest.generatedAt = new Date().toISOString();
  await writeFile(path.join(archiveDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

function createRunId() {
  return `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

function createPlanId() {
  return `plan-${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
}

function safeFileId(value) {
  return value.replace(/[^A-Za-z0-9_-]/g, "_");
}

async function checkCommand(command, args, options) {
  try {
    const result = await runProcess(command, args, {
      timeoutMs: 10000,
      shell: options.shell
    });
    const detail = firstLine(result.stdout) || firstLine(result.stderr) || `exit ${result.exitCode}`;
    return {
      ok: result.exitCode === 0,
      detail
    };
  } catch (error) {
    return {
      ok: false,
      detail: error.message
    };
  }
}

function firstLine(text) {
  return text.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
}

async function main() {
  const transport = new StdioServerTransport();
  installShutdownCleanup();
  await createServer().connect(transport);
}

function installShutdownCleanup() {
  let cleaning = false;
  const cleanup = async () => {
    if (cleaning) {
      return;
    }
    cleaning = true;
    try {
      await cleanupActiveWorktrees();
    } catch (error) {
      console.error(`Failed to clean MoA worktrees: ${error.message}`);
    }
  };
  process.once("SIGINT", () => {
    cleanup().finally(() => process.exit(130));
  });
  process.once("SIGTERM", () => {
    cleanup().finally(() => process.exit(143));
  });
  process.once("disconnect", () => {
    cleanup().finally(() => process.exit(0));
  });
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
