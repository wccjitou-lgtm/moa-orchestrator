import test from "node:test";
import assert from "node:assert/strict";

import { RunBudget } from "../src/budget.js";

test("RunBudget enforces the Claude call ceiling", () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 1, maxParallelWorkers: 2 });
  budget.consumeClaudeCall();

  assert.throws(() => budget.consumeClaudeCall(), /Claude call budget exceeded/);
});

test("RunBudget limits concurrent workers", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 2, maxParallelWorkers: 1 });
  let active = 0;
  let peak = 0;

  await Promise.all([
    budget.withWorkerSlot(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
    }),
    budget.withWorkerSlot(async () => {
      active += 1;
      peak = Math.max(peak, active);
      active -= 1;
    })
  ]);

  assert.equal(peak, 1);
});

test("RunBudget records and enforces Claude token usage", () => {
  const budget = new RunBudget({
    maxClaudeCallsPerRun: 1,
    maxClaudeTokensPerRun: 10,
    maxParallelWorkers: 1
  });

  budget.recordClaudeUsage({ inputTokens: 3, outputTokens: 4, totalTokens: 7 });
  assert.deepEqual(budget.snapshot(), {
    claudeCalls: 0,
    maxClaudeCallsPerRun: 1,
    claudeTokens: 7,
    maxClaudeTokensPerRun: 10
  });

  assert.throws(
    () => budget.recordClaudeUsage({ inputTokens: 2, outputTokens: 2, totalTokens: 4 }),
    /Claude token budget exceeded/
  );
});
