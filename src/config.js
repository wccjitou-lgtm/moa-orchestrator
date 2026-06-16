import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const DEFAULTS = {
  claude: {
    apiKeyEnv: "ANTHROPIC_API_KEY",
    baseUrl: "https://api.anthropic.com",
    model: "claude-opus-4-8",
    maxTokens: 16384
  },
  codex: {
    command: "codex",
    model: null,
    isoHome: path.join(PROJECT_ROOT, ".moa", "codex-home")
  },
  moa: {
    runsDir: path.join(PROJECT_ROOT, ".moa", "runs"),
    tasksDir: path.join(PROJECT_ROOT, ".moa", "tasks"),
    plansDir: path.join(PROJECT_ROOT, ".moa", "plans")
  },
  limits: {
    maxClaudeCallsPerRun: 2,
    maxClaudeTokensPerRun: 200000,
    maxParallelWorkers: 2,
    plannerTimeoutMs: 600000,
    workerTimeoutMs: 600000,
    maxInlineDiffBytes: 200000,
    maxPlanContextBytes: 60000
  }
};

function readPositiveInteger(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return parsed;
}

function readNonNegativeInteger(env, name, fallback) {
  const raw = env[name];
  if (raw === undefined || raw === "") {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

export function loadConfig(env = process.env, options = {}) {
  const projectRoot = options.projectRoot ?? PROJECT_ROOT;
  const fileConfig = readConfigFile(projectRoot);
  const merged = mergeDefaults(fileConfig);
  const apiKeyEnv = env.MOA_CLAUDE_API_KEY_ENV || merged.claude.apiKeyEnv;
  const config = {
    claude: {
      apiKeyEnv,
      apiKey: env[apiKeyEnv],
      baseUrl: normalizeBaseUrl(env.MOA_CLAUDE_BASE_URL || env.ANTHROPIC_BASE_URL || merged.claude.baseUrl),
      model: env.MOA_CLAUDE_MODEL || merged.claude.model,
      maxTokens: readPositiveInteger(env, "MOA_CLAUDE_MAX_TOKENS", merged.claude.maxTokens)
    },
    codex: {
      command: env.MOA_CODEX_COMMAND || merged.codex.command,
      model: env.MOA_CODEX_MODEL || merged.codex.model,
      isoHome: env.MOA_CODEX_ISO_HOME || merged.codex.isoHome
    },
    moa: {
      runsDir: env.MOA_RUNS_DIR || merged.moa.runsDir,
      tasksDir: env.MOA_TASKS_DIR || merged.moa.tasksDir,
      plansDir: env.MOA_PLANS_DIR || merged.moa.plansDir
    },
    limits: {
      maxClaudeCallsPerRun: readNonNegativeInteger(
        env,
        "MOA_MAX_CLAUDE_CALLS_PER_RUN",
        merged.limits.maxClaudeCallsPerRun
      ),
      maxClaudeTokensPerRun: readPositiveInteger(
        env,
        "MOA_MAX_CLAUDE_TOKENS_PER_RUN",
        merged.limits.maxClaudeTokensPerRun
      ),
      maxParallelWorkers: readPositiveInteger(
        env,
        "MOA_MAX_PARALLEL_WORKERS",
        merged.limits.maxParallelWorkers
      ),
      plannerTimeoutMs: readPositiveInteger(env, "MOA_PLANNER_TIMEOUT_MS", merged.limits.plannerTimeoutMs),
      workerTimeoutMs: readPositiveInteger(env, "MOA_WORKER_TIMEOUT_MS", merged.limits.workerTimeoutMs),
      maxInlineDiffBytes: readPositiveInteger(
        env,
        "MOA_MAX_INLINE_DIFF_BYTES",
        merged.limits.maxInlineDiffBytes
      ),
      maxPlanContextBytes: readPositiveInteger(
        env,
        "MOA_MAX_PLAN_CONTEXT_BYTES",
        merged.limits.maxPlanContextBytes
      )
    }
  };

  config.safeSummary = () => ({
    claudeApiKeyEnv: config.claude.apiKeyEnv,
    claudeApiKeyPresent: Boolean(config.claude.apiKey),
    claudeBaseUrl: config.claude.baseUrl,
    claudeModel: config.claude.model,
    codexCommand: config.codex.command,
    codexModel: config.codex.model,
    codexIsoHome: config.codex.isoHome,
    runsDir: config.moa.runsDir,
    tasksDir: config.moa.tasksDir,
    plansDir: config.moa.plansDir,
    maxClaudeCallsPerRun: config.limits.maxClaudeCallsPerRun,
    maxClaudeTokensPerRun: config.limits.maxClaudeTokensPerRun,
    maxParallelWorkers: config.limits.maxParallelWorkers,
    plannerTimeoutMs: config.limits.plannerTimeoutMs,
    workerTimeoutMs: config.limits.workerTimeoutMs,
    maxInlineDiffBytes: config.limits.maxInlineDiffBytes,
    maxPlanContextBytes: config.limits.maxPlanContextBytes
  });

  return config;
}

function normalizeBaseUrl(value) {
  return value.replace(/\/+$/, "");
}

function readConfigFile(projectRoot) {
  const configPath = path.join(projectRoot, "config.json");
  if (!existsSync(configPath)) {
    return {};
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (error) {
    throw new Error(`config.json must be valid JSON: ${error.message}`);
  }
  validateConfigFile(parsed);
  return parsed;
}

function validateConfigFile(value) {
  const errors = [];
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("config.json must be an object");
  }
  validateString(value.claude?.apiKeyEnv, "claude.apiKeyEnv", errors);
  validateString(value.claude?.baseUrl, "claude.baseUrl", errors);
  validateString(value.claude?.model, "claude.model", errors);
  validatePositiveInteger(value.claude?.maxTokens, "claude.maxTokens", errors);
  validateString(value.codex?.command, "codex.command", errors);
  validateStringOrNull(value.codex?.model, "codex.model", errors);
  validateString(value.codex?.isoHome, "codex.isoHome", errors);
  validateString(value.moa?.runsDir, "moa.runsDir", errors);
  validateString(value.moa?.tasksDir, "moa.tasksDir", errors);
  validateString(value.moa?.plansDir, "moa.plansDir", errors);
  validateNonNegativeInteger(value.limits?.maxClaudeCallsPerRun, "limits.maxClaudeCallsPerRun", errors);
  validatePositiveInteger(value.limits?.maxClaudeTokensPerRun, "limits.maxClaudeTokensPerRun", errors);
  validatePositiveInteger(value.limits?.maxParallelWorkers, "limits.maxParallelWorkers", errors);
  validatePositiveInteger(value.limits?.plannerTimeoutMs, "limits.plannerTimeoutMs", errors);
  validatePositiveInteger(value.limits?.workerTimeoutMs, "limits.workerTimeoutMs", errors);
  validatePositiveInteger(value.limits?.maxInlineDiffBytes, "limits.maxInlineDiffBytes", errors);
  validatePositiveInteger(value.limits?.maxPlanContextBytes, "limits.maxPlanContextBytes", errors);
  if (errors.length > 0) {
    throw new Error(`config.json ${errors.join("; config.json ")}`);
  }
}

function mergeDefaults(fileConfig) {
  return {
    claude: { ...DEFAULTS.claude, ...(fileConfig.claude ?? {}) },
    codex: { ...DEFAULTS.codex, ...(fileConfig.codex ?? {}) },
    moa: { ...DEFAULTS.moa, ...(fileConfig.moa ?? {}) },
    limits: { ...DEFAULTS.limits, ...(fileConfig.limits ?? {}) }
  };
}

function validateString(value, pathName, errors) {
  if (value !== undefined && typeof value !== "string") {
    errors.push(`${pathName} must be a string`);
  }
}

function validateStringOrNull(value, pathName, errors) {
  if (value !== undefined && value !== null && typeof value !== "string") {
    errors.push(`${pathName} must be a string or null`);
  }
}

function validatePositiveInteger(value, pathName, errors) {
  if (value === undefined) {
    return;
  }
  if (!Number.isInteger(value)) {
    errors.push(`${pathName} must be an integer`);
  } else if (value < 1) {
    errors.push(`${pathName} must be >= 1`);
  }
}

function validateNonNegativeInteger(value, pathName, errors) {
  if (value === undefined) {
    return;
  }
  if (!Number.isInteger(value)) {
    errors.push(`${pathName} must be an integer`);
  } else if (value < 0) {
    errors.push(`${pathName} must be >= 0`);
  }
}
