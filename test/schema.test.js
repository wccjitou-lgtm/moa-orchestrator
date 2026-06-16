import test from "node:test";
import assert from "node:assert/strict";

import { validatePlannerOutput, validateToolInput, toolSchemas } from "../src/schema.js";

function makeNode(overrides = {}) {
  return {
    id: "node-1",
    goal: "Do node 1",
    dependsOn: [],
    interfaces: [],
    route: [],
    acceptance: [],
    ...overrides
  };
}

function makePlannerOutput(overrides = {}) {
  return {
    summary: "Plan summary",
    architecture: [],
    nodes: [makeNode()],
    risks: [],
    validation: [],
    ...overrides
  };
}

test("health accepts an empty object", () => {
  assert.deepEqual(validateToolInput("moa.health", {}), {});
});

test("plan rejects invalid scope with a clear error", () => {
  assert.throws(
    () => validateToolInput("moa.plan", { goal: "Build", scope: "bad" }),
    /moa\.plan\.scope must be one of/
  );
});

test("implement requires repoRoot and node fields", () => {
  assert.throws(
    () => validateToolInput("moa.implement", { repoRoot: "C:/tmp/repo" }),
    /moa\.implement\.planSummary is required/
  );
});

test("all expected tool schemas are exported", () => {
  assert.deepEqual(Object.keys(toolSchemas).sort(), [
    "moa.apply",
    "moa.cleanup",
    "moa.health",
    "moa.implement",
    "moa.listRuns",
    "moa.plan",
    "moa.retryNode",
    "moa.run",
    "moa.taskStatus"
  ]);
});

test("taskStatus accepts either taskId or runId", () => {
  assert.deepEqual(validateToolInput("moa.taskStatus", { taskId: "task-1" }), { taskId: "task-1" });
  assert.deepEqual(validateToolInput("moa.taskStatus", { runId: "run-1" }), { runId: "run-1" });
  assert.throws(() => validateToolInput("moa.taskStatus", {}), /taskId or moa\.taskStatus\.runId is required/);
});

test("run accepts a persisted planId without repeating the full goal", () => {
  const input = { planId: "plan-1", autoApply: false };
  assert.deepEqual(validateToolInput("moa.run", input), input);
});

test("listRuns and retryNode validate controller-friendly inputs", () => {
  assert.deepEqual(validateToolInput("moa.listRuns", { limit: 2, project: "C:/repo" }), {
    limit: 2,
    project: "C:/repo"
  });
  assert.deepEqual(validateToolInput("moa.retryNode", { runId: "run-1", nodeId: "tests" }), {
    runId: "run-1",
    nodeId: "tests"
  });
});

test("planner output accepts suggestedOrder array", () => {
  const plan = makePlannerOutput({ suggestedOrder: ["node-1"] });

  assert.equal(validatePlannerOutput(plan), plan);
});

test("planner output accepts estimatedComplexity enum values on nodes", () => {
  for (const estimatedComplexity of ["low", "medium", "high"]) {
    const plan = makePlannerOutput({
      nodes: [makeNode({ estimatedComplexity })]
    });

    assert.equal(validatePlannerOutput(plan), plan);
  }
});

test("planner output rejects invalid estimatedComplexity with a clear error", () => {
  const plan = makePlannerOutput({
    nodes: [makeNode({ estimatedComplexity: "invalid" })]
  });

  assert.throws(
    () => validatePlannerOutput(plan),
    /plannerOutput\.nodes\[0\]\.estimatedComplexity must be one of: low, medium, high/
  );
});

test("planner output remains compatible without suggestedOrder or estimatedComplexity", () => {
  const plan = makePlannerOutput();

  assert.equal(validatePlannerOutput(plan), plan);
});
