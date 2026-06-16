import { plannerOutputSchema, validatePlannerOutput } from "./schema.js";
import { collectRepoContext } from "./repoContext.js";
import { MoAError } from "./errors.js";

export function parsePlannerJson(text) {
  // 1. 剥离 markdown 围栏(Claude 有时会加 ```json ... ```)
  const stripped = text.replace(/^[\s\S]*?```(?:json)?\s*\n?/i, "").replace(/\n?\s*```[\s\S]*$/, "");
  // 如果剥离后变短了,说明确实有围栏,用剥离后的;否则用原文
  const clean = stripped.length < text.length ? stripped.trim() : text.trim();

  // 2. 直接整体 parse
  try {
    return JSON.parse(clean);
  } catch { /* fall through */ }

  // 3. 找最外层 JSON 对象:匹配第一个 { 并手动追踪括号深度到其配对的 }
  const objStart = clean.indexOf("{");
  if (objStart === -1) {
    throw new Error("Planner response did not contain JSON object");
  }
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = objStart; i < clean.length; i++) {
    const ch = clean[i];
    if (escape) { escape = false; continue; }
    if (ch === "\\") { escape = true; continue; }
    if (ch === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(clean.slice(objStart, i + 1));
        } catch { /* 配对 } 找到但 parse 还是失败,继续找下一个配对 */ }
      }
    }
  }

  // 4. 最后兜底:首个 { 到末个 }(保留原逻辑作为最后手段)
  const end = clean.lastIndexOf("}");
  if (end > objStart) {
    return JSON.parse(clean.slice(objStart, end + 1));
  }
  throw new Error("Planner response did not contain parseable JSON");
}

export async function planWithClaude({ input, config, budget, progress, fetchImpl = fetch }) {
  if (!config.claude.apiKey) {
    throw new Error(`Missing Claude API key in environment variable ${config.claude.apiKeyEnv ?? "ANTHROPIC_API_KEY"}`);
  }
  budget.consumeClaudeCall();
  const plannerRequest = await buildPlannerRequest({ input, config });
  const plannerTimeoutMs = config.limits?.plannerTimeoutMs ?? 600000;
  const abortController = new AbortController();
  let timedOut = false;

  // Heartbeat: keep MCP transport alive while waiting for Claude API response.
  let heartbeatCount = 0;
  const heartbeat = progress
    ? setInterval(async () => {
        heartbeatCount++;
        try {
          await progress({
            stage: "planning",
            completed: heartbeatCount,
            total: 0,
            message: `Waiting for Claude plan response (${heartbeatCount * 30}s elapsed)`
          });
        } catch { /* best-effort */ }
      }, 30_000)
    : null;
  let timeout;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timeout = setTimeout(() => {
      timedOut = true;
      abortController.abort();
      reject(plannerTimeoutError({ config, plannerTimeoutMs }));
    }, plannerTimeoutMs);
  });

  let response;
  try {
    response = await Promise.race([
      fetchImpl(messagesUrl(config.claude.baseUrl), {
        method: "POST",
        signal: abortController.signal,
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": config.claude.apiKey
        },
        body: JSON.stringify({
          model: config.claude.model,
          max_tokens: config.claude.maxTokens,
          system: buildPlannerSystemPrompt(),
          messages: [
            {
              role: "user",
              content: JSON.stringify(plannerRequest.input)
            }
          ]
        })
      }),
      timeoutPromise
    ]);
  } catch (error) {
    if (error instanceof MoAError) {
      throw error;
    }
    if (timedOut || error?.name === "AbortError") {
      throw plannerTimeoutError({ config, plannerTimeoutMs });
    }
    throw new MoAError(
      "CLAUDE_CONNECTION",
      `Claude API connection failed for ${config.claude.baseUrl}: ${error.message}`,
      { baseUrl: config.claude.baseUrl, cause: error.message }
    );
  } finally {
    clearTimeout(timeout);
    if (heartbeat) clearInterval(heartbeat);
  }

  if (!response.ok) {
    const body = await safeResponseText(response);
    const status = response.status ?? "unknown";
    throw new MoAError(
      status === 401 || status === 403 ? "CLAUDE_AUTH" : "CLAUDE_API_ERROR",
      `Anthropic API failed with HTTP ${status}: ${body}`,
      { status, body, baseUrl: config.claude.baseUrl, model: config.claude.model }
    );
  }

  const payload = await response.json();

  // 检测输出截断:如果 stop_reason 是 max_tokens,Claude 的 JSON 必然不完整,
  // 给出明确错误而不是让 JSON.parse 报一个令人困惑的语法错误。
  if (payload.stop_reason === "max_tokens") {
    const usage = normalizeUsage(payload.usage);
    throw new MoAError(
      "CLAUDE_OUTPUT_TRUNCATED",
      `Claude plan output was truncated at max_tokens (${config.claude.maxTokens}). ` +
      `The plan JSON is incomplete. Increase config.claude.maxTokens or simplify the goal/context. ` +
      `Output tokens used: ${usage?.outputTokens ?? "unknown"}.`,
      { maxTokens: config.claude.maxTokens, usage, stopReason: payload.stop_reason }
    );
  }

  const text = extractText(payload);
  const plan = validatePlannerOutput(parsePlannerJson(text));
  plan.usage = normalizeUsage(payload.usage);
  if (plan.usage) {
    budget.recordClaudeUsage(plan.usage);
  }
  return plan;
}

function plannerTimeoutError({ config, plannerTimeoutMs }) {
  return new MoAError(
    "CLAUDE_PLAN_TIMEOUT",
    `Claude planning exceeded ${plannerTimeoutMs}ms before a complete response was returned. ` +
    "Reduce plan context, split the request, or raise MOA_PLANNER_TIMEOUT_MS while keeping the MCP client timeout in mind.",
    { timeoutMs: plannerTimeoutMs, baseUrl: config.claude.baseUrl, model: config.claude.model }
  );
}

export async function buildPlannerRequest({ input, config }) {
  const repositoryContext = await collectRepoContext({
    repoRoot: input.context?.repoRoot,
    goal: input.goal,
    contextFiles: input.context?.contextFiles ?? [],
    maxBytes: config.limits?.maxPlanContextBytes ?? 60000
  });
  return {
    input: {
      ...input,
      context: {
        ...(input.context ?? {}),
        repositoryContextIncluded: repositoryContext.included,
        repositoryContextBytes: repositoryContext.bytes,
        repositoryContextTruncated: repositoryContext.truncated,
        repositoryContextFiles: repositoryContext.files
      },
      repositoryContext: repositoryContext.text
    },
    repositoryContext
  };
}

export function messagesUrl(baseUrl = "https://api.anthropic.com") {
  const normalized = baseUrl.replace(/\/+$/, "");
  return normalized.endsWith("/v1") ? `${normalized}/messages` : `${normalized}/v1/messages`;
}

function normalizeUsage(usage) {
  if (!usage) {
    return undefined;
  }
  const inputTokens = usage.input_tokens ?? 0;
  const outputTokens = usage.output_tokens ?? 0;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens
  };
}

function buildPlannerSystemPrompt() {
  return [
    "You are the Planner in a local MoA orchestration system.",
    "You only plan architecture and implementation routes. You must not edit files.",
    "Return JSON only. Do not include prose, markdown fences, or comments.",
    "For scope=project, emphasize architecture and splitting into implementation nodes.",
    "For scope=node, emphasize interfaces, route, dependencies, and acceptance criteria for that node.",
    "When repositoryContext is present, plan against the real files and symbols shown there.",
    "Each node should include a files array naming existing paths it will modify and reasonable new paths it will add.",
    "Routes and interfaces should cite real symbols, scripts, and paths when they are visible in repositoryContext.",
    "Include suggestedOrder array at top level listing node IDs in recommended execution order based on dependencies and complexity.",
    "Include estimatedComplexity (low/medium/high) per node based on scope, file count, and integration risk.",
    `Target output JSON Schema: ${JSON.stringify(plannerOutputSchema)}`
  ].join("\n");
}

function extractText(payload) {
  const text = payload?.content
    ?.filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  if (!text) {
    throw new Error("Anthropic response did not include text content");
  }
  return text;
}

async function safeResponseText(response) {
  try {
    return await response.text();
  } catch {
    return "<unreadable response body>";
  }
}
