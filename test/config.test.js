import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { loadConfig } from "../src/config.js";
import { makeTempDir } from "./helpers.js";

test("loadConfig exposes safe defaults and redacts Claude key material", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "secret-value",
    MOA_MAX_CLAUDE_CALLS_PER_RUN: "3",
    MOA_MAX_PARALLEL_WORKERS: "4"
  });

  assert.equal(config.claude.apiKeyEnv, "ANTHROPIC_API_KEY");
  assert.equal(config.claude.apiKey, "secret-value");
  assert.equal(config.limits.maxClaudeCallsPerRun, 3);
  assert.equal(config.limits.maxParallelWorkers, 4);
  assert.deepEqual(config.safeSummary(), {
    claudeApiKeyEnv: "ANTHROPIC_API_KEY",
    claudeApiKeyPresent: true,
    claudeBaseUrl: "https://api.anthropic.com",
    claudeModel: "claude-opus-4-8",
    codexCommand: "codex",
    codexModel: null,
    codexIsoHome: config.codex.isoHome,
    runsDir: config.moa.runsDir,
    tasksDir: config.moa.tasksDir,
    plansDir: config.moa.plansDir,
    maxClaudeCallsPerRun: 3,
    maxClaudeTokensPerRun: 200000,
    maxParallelWorkers: 4,
    plannerTimeoutMs: 600000,
    workerTimeoutMs: 600000,
    maxInlineDiffBytes: 200000,
    maxPlanContextBytes: 60000
  });
});

test("loadConfig rejects invalid numeric limits", () => {
  assert.throws(
    () => loadConfig({ MOA_MAX_PARALLEL_WORKERS: "0" }),
    /MOA_MAX_PARALLEL_WORKERS must be a positive integer/
  );
});

test("loadConfig allows zero Claude call budget for guard validation", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "secret-value",
    MOA_MAX_CLAUDE_CALLS_PER_RUN: "0"
  });

  assert.equal(config.limits.maxClaudeCallsPerRun, 0);
});

test("loadConfig reads Claude base URL from MOA or Anthropic-compatible env", () => {
  const moaConfig = loadConfig({
    ANTHROPIC_API_KEY: "secret-value",
    MOA_CLAUDE_BASE_URL: "https://relay.example.test/v1/"
  });
  assert.equal(moaConfig.claude.baseUrl, "https://relay.example.test/v1");

  const anthropicConfig = loadConfig({
    ANTHROPIC_API_KEY: "secret-value",
    ANTHROPIC_BASE_URL: "https://anthropic-compatible.example.test"
  });
  assert.equal(anthropicConfig.claude.baseUrl, "https://anthropic-compatible.example.test");
});

test("loadConfig reads planner timeout limit", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "secret-value",
    MOA_PLANNER_TIMEOUT_MS: "45000"
  });

  assert.equal(config.limits.plannerTimeoutMs, 45000);
  assert.equal(config.safeSummary().plannerTimeoutMs, 45000);
});

test("loadConfig reads plans directory override", () => {
  const config = loadConfig({
    ANTHROPIC_API_KEY: "secret-value",
    MOA_PLANS_DIR: "C:/tmp/moa-plans"
  });

  assert.equal(config.moa.plansDir, "C:/tmp/moa-plans");
  assert.equal(config.safeSummary().plansDir, "C:/tmp/moa-plans");
});

test("loadConfig validates config.json and reports field-specific repair guidance", async () => {
  const projectRoot = await makeTempDir("moaconfig-");
  await writeFile(
    path.join(projectRoot, "config.json"),
    JSON.stringify({
      claude: { model: 123 },
      limits: { maxParallelWorkers: 0 }
    })
  );

  assert.throws(
    () => loadConfig({ ANTHROPIC_API_KEY: "secret-value" }, { projectRoot }),
    /config\.json claude\.model must be a string; config\.json limits\.maxParallelWorkers must be >= 1/
  );
});

test("loadConfig merges valid config.json before environment overrides", async () => {
  const projectRoot = await makeTempDir("moaconfig-");
  await writeFile(
    path.join(projectRoot, "config.json"),
    JSON.stringify({
      claude: { apiKeyEnv: "ANTHROPIC_AUTH_TOKEN", baseUrl: "https://relay.example.test", model: "claude-opus-4-8" },
      limits: { maxParallelWorkers: 3 }
    })
  );

  const config = loadConfig(
    {
      ANTHROPIC_AUTH_TOKEN: "token",
      MOA_MAX_PARALLEL_WORKERS: "4"
    },
    { projectRoot }
  );

  assert.equal(config.claude.apiKeyEnv, "ANTHROPIC_AUTH_TOKEN");
  assert.equal(config.claude.apiKey, "token");
  assert.equal(config.claude.baseUrl, "https://relay.example.test");
  assert.equal(config.limits.maxParallelWorkers, 4);
});
