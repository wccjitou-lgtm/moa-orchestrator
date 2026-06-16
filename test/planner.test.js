import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { buildPlannerRequest, parsePlannerJson, planWithClaude } from "../src/planner.js";
import { RunBudget } from "../src/budget.js";
import { MoAError } from "../src/errors.js";
import { makeGitRepo, runGit } from "./helpers.js";

test("parsePlannerJson extracts JSON from plain or fenced model output", () => {
  const parsed = parsePlannerJson("prefix {\"summary\":\"s\",\"architecture\":[],\"nodes\":[],\"risks\":[],\"validation\":[]} suffix");
  assert.equal(parsed.summary, "s");
});

test("planWithClaude consumes budget before calling fetch", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 0, maxParallelWorkers: 1 });

  await assert.rejects(
    () => planWithClaude({
      input: { goal: "Build something", scope: "project" },
      config: {
        claude: {
          apiKey: "test-key",
          baseUrl: "https://api.anthropic.com",
          model: "claude-opus-4-8",
          maxTokens: 128
        }
      },
      budget,
      fetchImpl: async () => {
        throw new Error("fetch should not run");
      }
    }),
    /Claude call budget exceeded/
  );
});

test("planWithClaude returns validated JSON from Anthropic Messages API", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 1, maxParallelWorkers: 1 });
  const result = await planWithClaude({
    input: { goal: "Build sample", scope: "project" },
    config: {
        claude: {
          apiKey: "test-key",
          baseUrl: "https://relay.example.test/v1",
          model: "claude-opus-4-8",
          maxTokens: 128
        }
    },
    budget,
    fetchImpl: async (url, options) => {
      assert.equal(url, "https://relay.example.test/v1/messages");
      assert.equal(options.headers["x-api-key"], "test-key");
      return {
        ok: true,
        async json() {
          return {
            usage: {
              input_tokens: 111,
              output_tokens: 222
            },
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  summary: "sample",
                  architecture: ["one"],
                  suggestedOrder: ["n1", "n2"],
                  nodes: [
                    {
                      id: "n1",
                      goal: "Do n1",
                      dependsOn: [],
                      estimatedComplexity: "low",
                      interfaces: [],
                      route: [],
                      acceptance: []
                    },
                    {
                      id: "n2",
                      goal: "Do n2",
                      dependsOn: ["n1"],
                      estimatedComplexity: "medium",
                      interfaces: [],
                      route: [],
                      acceptance: []
                    }
                  ],
                  risks: [],
                  validation: []
                })
              }
            ]
          };
        }
      };
    }
  });

  assert.equal(result.nodes.length, 2);
  assert.ok(Array.isArray(result.suggestedOrder));
  assert.deepEqual(result.suggestedOrder, ["n1", "n2"]);
  assert.ok(["low", "medium", "high"].includes(result.nodes[0].estimatedComplexity));
  assert.deepEqual(result.usage, { inputTokens: 111, outputTokens: 222, totalTokens: 333 });
});

test("planWithClaude reports Claude auth failures as structured MoAError", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1 });

  await assert.rejects(
    () =>
      planWithClaude({
        input: { goal: "Build", scope: "project" },
        config: {
          claude: {
            apiKey: "bad-key",
            apiKeyEnv: "ANTHROPIC_API_KEY",
            baseUrl: "https://api.anthropic.com",
            model: "claude-opus-4-8",
            maxTokens: 128
          },
          limits: { maxPlanContextBytes: 1000 }
        },
        budget,
        fetchImpl: async () => ({
          ok: false,
          status: 403,
          text: async () => "{\"error\":{\"type\":\"forbidden\",\"message\":\"Request not allowed\"}}"
        })
      }),
    (error) =>
      error instanceof MoAError &&
      error.code === "CLAUDE_AUTH" &&
      /HTTP 403/.test(error.message) &&
      error.details.status === 403
  );
});

test("planWithClaude reports baseUrl connection failures as structured MoAError", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1 });

  await assert.rejects(
    () =>
      planWithClaude({
        input: { goal: "Build", scope: "project" },
        config: {
          claude: {
            apiKey: "key",
            apiKeyEnv: "ANTHROPIC_API_KEY",
            baseUrl: "https://relay.example.test",
            model: "claude-opus-4-8",
            maxTokens: 128
          },
          limits: { maxPlanContextBytes: 1000 }
        },
        budget,
        fetchImpl: async () => {
          throw new Error("fetch failed: getaddrinfo ENOTFOUND relay.example.test");
        }
      }),
    (error) => error instanceof MoAError && error.code === "CLAUDE_CONNECTION"
  );
});

test("planWithClaude times out before the MCP client tool call deadline", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1 });
  const startedAt = Date.now();

  await assert.rejects(
    () =>
      planWithClaude({
        input: { goal: "Build a detailed plan", scope: "project" },
        config: {
          claude: {
            apiKey: "key",
            apiKeyEnv: "ANTHROPIC_API_KEY",
            baseUrl: "https://api.anthropic.com",
            model: "claude-opus-4-8",
            maxTokens: 128
          },
          limits: { maxPlanContextBytes: 1000, plannerTimeoutMs: 20 }
        },
        budget,
        fetchImpl: async (_url, options) =>
          new Promise((_resolve, reject) => {
            options.signal.addEventListener("abort", () => {
              const error = new Error("This operation was aborted");
              error.name = "AbortError";
              reject(error);
            });
          })
      }),
    (error) =>
      error instanceof MoAError &&
      error.code === "CLAUDE_PLAN_TIMEOUT" &&
      error.details.timeoutMs === 20
  );

  assert.ok(Date.now() - startedAt < 1000);
});

test("planWithClaude times out even when fetch ignores AbortSignal", async () => {
  const budget = new RunBudget({ maxClaudeCallsPerRun: 1, maxClaudeTokensPerRun: 100, maxParallelWorkers: 1 });
  const startedAt = Date.now();

  await assert.rejects(
    () =>
      planWithClaude({
        input: { goal: "Build a detailed plan", scope: "project" },
        config: {
          claude: {
            apiKey: "key",
            apiKeyEnv: "ANTHROPIC_API_KEY",
            baseUrl: "https://api.anthropic.com",
            model: "claude-opus-4-8",
            maxTokens: 128
          },
          limits: { maxPlanContextBytes: 1000, plannerTimeoutMs: 20 }
        },
        budget,
        fetchImpl: async () => new Promise(() => {})
      }),
    (error) =>
      error instanceof MoAError &&
      error.code === "CLAUDE_PLAN_TIMEOUT" &&
      error.details.timeoutMs === 20
  );

  assert.ok(Date.now() - startedAt < 1000);
});

test("buildPlannerRequest includes bounded repository context and explicit contextFiles", async () => {
  const repoRoot = await makeGitRepo("moaplanctx-");
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await mkdir(path.join(repoRoot, "test"), { recursive: true });
  await writeFile(path.join(repoRoot, "package.json"), JSON.stringify({ type: "module", scripts: { test: "node --test" } }, null, 2));
  await writeFile(path.join(repoRoot, "src", "calc.js"), "export function add(a, b) { return a + b; }\n");
  await writeFile(path.join(repoRoot, "test", "calc.test.js"), "import { add } from '../src/calc.js';\n");
  await writeFile(path.join(repoRoot, "ignored.log"), "ignore me\n");
  await writeFile(path.join(repoRoot, ".gitignore"), "*.log\n");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "Add calc project"], repoRoot);

  const request = await buildPlannerRequest({
    input: {
      goal: "Add divide to src/calc.js and test/calc.test.js",
      scope: "project",
      context: {
        repoRoot,
        contextFiles: ["src/calc.js", "test/calc.test.js"]
      }
    },
    config: { limits: { maxPlanContextBytes: 2000 } }
  });

  assert.match(request.repositoryContext.text, /src\/calc\.js/);
  assert.match(request.repositoryContext.text, /export function add/);
  assert.match(request.repositoryContext.text, /test\/calc\.test\.js/);
  assert.doesNotMatch(request.repositoryContext.text, /ignored\.log/);
  assert.equal(request.repositoryContext.truncated, false);
  assert.equal(request.input.context.repositoryContextIncluded, true);
});

test("buildPlannerRequest truncates repository context at the configured byte limit", async () => {
  const repoRoot = await makeGitRepo("moaplanctx-small-");
  await writeFile(path.join(repoRoot, "README.md"), "# " + "x".repeat(1000) + "\n");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "Large readme"], repoRoot);

  const request = await buildPlannerRequest({
    input: {
      goal: "Update README",
      scope: "project",
      context: { repoRoot, contextFiles: ["README.md"] }
    },
    config: { limits: { maxPlanContextBytes: 250 } }
  });

  assert.equal(request.repositoryContext.truncated, true);
  assert.ok(Buffer.byteLength(request.repositoryContext.text, "utf8") <= 250);
  assert.match(request.repositoryContext.text, /truncated/i);
});
