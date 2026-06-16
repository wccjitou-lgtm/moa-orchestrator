export class RunBudget {
  constructor({ maxClaudeCallsPerRun, maxClaudeTokensPerRun = Infinity, maxParallelWorkers }) {
    if (!Number.isInteger(maxClaudeCallsPerRun) || maxClaudeCallsPerRun < 0) {
      throw new Error("maxClaudeCallsPerRun must be a non-negative integer");
    }
    if (!Number.isInteger(maxParallelWorkers) || maxParallelWorkers <= 0) {
      throw new Error("maxParallelWorkers must be a positive integer");
    }
    if (maxClaudeTokensPerRun !== Infinity && (!Number.isInteger(maxClaudeTokensPerRun) || maxClaudeTokensPerRun <= 0)) {
      throw new Error("maxClaudeTokensPerRun must be a positive integer");
    }
    this.maxClaudeCallsPerRun = maxClaudeCallsPerRun;
    this.maxClaudeTokensPerRun = maxClaudeTokensPerRun;
    this.maxParallelWorkers = maxParallelWorkers;
    this.claudeCalls = 0;
    this.claudeTokens = 0;
    this.activeWorkers = 0;
    this.waiters = [];
  }

  consumeClaudeCall() {
    if (this.claudeCalls >= this.maxClaudeCallsPerRun) {
      throw new Error(
        `Claude call budget exceeded: ${this.claudeCalls}/${this.maxClaudeCallsPerRun} calls already used`
      );
    }
    this.claudeCalls += 1;
  }

  recordClaudeUsage(usage = {}) {
    const tokens = usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0));
    if (this.claudeTokens + tokens > this.maxClaudeTokensPerRun) {
      throw new Error(
        `Claude token budget exceeded: ${this.claudeTokens + tokens}/${this.maxClaudeTokensPerRun} tokens used`
      );
    }
    this.claudeTokens += tokens;
  }

  snapshot() {
    return {
      claudeCalls: this.claudeCalls,
      maxClaudeCallsPerRun: this.maxClaudeCallsPerRun,
      claudeTokens: this.claudeTokens,
      maxClaudeTokensPerRun: this.maxClaudeTokensPerRun
    };
  }

  async withWorkerSlot(task) {
    await this.acquireWorkerSlot();
    try {
      return await task();
    } finally {
      this.releaseWorkerSlot();
    }
  }

  async acquireWorkerSlot() {
    if (this.activeWorkers < this.maxParallelWorkers) {
      this.activeWorkers += 1;
      return;
    }
    await new Promise((resolve) => this.waiters.push(resolve));
    this.activeWorkers += 1;
  }

  releaseWorkerSlot() {
    this.activeWorkers -= 1;
    const next = this.waiters.shift();
    if (next) {
      next();
    }
  }
}
