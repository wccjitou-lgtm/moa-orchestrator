# SPEC.md · MoA 本地 MCP 编排器技术设计

## 1. 组件

项目采用 Node.js ESM，入口为 `src/server.js`，无构建步骤。

- `src/config.js`：读取环境变量、合并默认配置、执行基础配置校验。
- `src/schema.js`：定义五个 MCP 工具的 JSON Schema，并提供入参校验。
- `src/budget.js`：维护单次 run 的 Claude 调用预算与 worker 并发限制。
- `src/proc.js`：封装子进程执行、stdin 输入、超时、stdout/stderr 收集。
- `src/git.js`：封装 git 检查、detached worktree 创建/清理、diff、apply。
- `src/planner.js`：直连 Anthropic Messages API，负责 project/node 规划。
- `src/implementer.js`：在临时 detached worktree 中调用 `codex exec` 产出 patch。
- `src/server.js`：启动 stdio MCP server，注册 `moa.health`、`moa.plan`、`moa.implement`、`moa.apply`、`moa.run`。

## 2. 工具契约

所有工具入参均由 `src/schema.js` 的 JSON Schema 校验。非法入参必须返回清晰错误。

### 2.1 `moa.health`

入参：

```json
{}
```

出参：

```json
{
  "ok": true,
  "dependencies": {
    "node": { "ok": true, "detail": "v..." },
    "git": { "ok": true, "detail": "git version ..." },
    "codex": { "ok": true, "detail": "Codex CLI ..." }
  },
  "config": {
    "claudeApiKeyEnv": "ANTHROPIC_API_KEY",
    "claudeApiKeyPresent": true,
    "maxClaudeCallsPerRun": 2,
    "maxParallelWorkers": 2
  }
}
```

### 2.2 `moa.plan`

入参：

```json
{
  "goal": "string",
  "scope": "project",
  "node": {
    "id": "optional",
    "goal": "optional",
    "interfaces": [],
    "route": []
  },
  "context": {
    "repoRoot": "optional absolute path",
    "notes": "optional"
  }
}
```

`scope` 为 `project` 或 `node`。Planner 系统提示要求 Claude 只输出 JSON，无散文、无 markdown 围栏。

出参目标结构：

```json
{
  "summary": "string",
  "architecture": ["string"],
  "nodes": [
    {
      "id": "string",
      "goal": "string",
      "dependsOn": ["node-id"],
      "interfaces": ["string"],
      "route": ["string"],
      "acceptance": ["string"]
    }
  ],
  "risks": ["string"],
  "validation": ["string"]
}
```

`scope=project` 重点输出 architecture 与 nodes 划分；`scope=node` 重点输出单节点 interfaces 与 route。

### 2.3 `moa.implement`

入参：

```json
{
  "repoRoot": "absolute path",
  "baseRef": "optional git ref, default HEAD",
  "planSummary": "string",
  "node": {
    "id": "string",
    "goal": "string",
    "dependsOn": [],
    "interfaces": [],
    "route": [],
    "acceptance": []
  },
  "timeoutMs": 600000
}
```

行为：

1. 在 `os.tmpdir()` 下创建无空格路径。
2. 从 `repoRoot` 创建 detached worktree。
3. 将实现提示经 stdin 传给 `codex exec -`。
4. 在 worktree 中运行 `git add -A`，再取 `git diff --cached --binary`。
5. 将 patch 落盘为 `patchRef`，清理 worktree。
6. 失败时如实返回 exit code、stdout、stderr 摘要。

出参：

```json
{
  "ok": true,
  "nodeId": "string",
  "patchRef": "absolute patch path",
  "diff": "unified diff",
  "worktreeCleaned": true,
  "codex": { "exitCode": 0 }
}
```

### 2.4 `moa.apply`

入参：

```json
{
  "repoRoot": "absolute path",
  "patchRef": "absolute patch path",
  "confirm": false
}
```

`confirm:false` 只执行预览检查，不修改主工作区。`confirm:true` 执行 `git apply --3way` 落地。

### 2.5 `moa.run`

入参：

```json
{
  "repoRoot": "absolute path",
  "goal": "string",
  "autoApply": false
}
```

行为：

1. 调 `plan(scope=project)` 生成节点。
2. 按 `dependsOn` 依赖层级调度 implement。
3. 并发不超过 `config.limits.maxParallelWorkers`。
4. 默认 `autoApply:false`，只返回各节点 patch，不落地主工作区。
5. `autoApply:true` 时仍需内部显式确认流程，当前版本保守处理为不自动 apply。

## 3. 配置

默认配置：

```json
{
  "claude": {
    "apiKeyEnv": "ANTHROPIC_API_KEY",
    "model": "claude-opus-4-8",
    "maxTokens": 4096
  },
  "codex": {
    "command": "codex",
    "model": "gpt-5.3-codex"
  },
  "limits": {
    "maxClaudeCallsPerRun": 2,
    "maxParallelWorkers": 2,
    "workerTimeoutMs": 600000
  }
}
```

环境变量可覆盖：

- `MOA_CLAUDE_API_KEY_ENV`
- `MOA_CLAUDE_MODEL`
- `MOA_CLAUDE_MAX_TOKENS`
- `MOA_CODEX_COMMAND`
- `MOA_CODEX_MODEL`
- `MOA_MAX_CLAUDE_CALLS_PER_RUN`
- `MOA_MAX_PARALLEL_WORKERS`
- `MOA_WORKER_TIMEOUT_MS`

## 4. Codex Desktop 注册片段

推荐使用 Codex CLI 注册，避免手工覆盖现有配置：

```powershell
cmd /c codex mcp add moa -- node "D:\360MoveData\Users\Lenovo\Documents\MOA自动化项目\src\server.js"
```

实测步骤：

1. 在仓库执行 `npm install`。
2. 执行上述 `codex mcp add` 命令。
3. 执行 `cmd /c codex mcp get moa`，确认 `enabled: true`、`transport: stdio`。
4. 执行 MCP stdio 客户端测试 `cmd /c npm test -- test/server.test.js`，确认可调用 `moa.health`。
5. 重启 Codex Desktop 后，在工具列表中调用 `moa.health`。
