# MoA Orchestrator

**MoA Orchestrator** 是一个本地 MCP server，用来把 Claude Planner 和隔离 Codex Workers 编排成可审阅、可回滚的本地工程工作流。

[中文](README.zh-CN.md) · [English](../README.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

[快速开始](#快速开始) · [工作原理](#工作原理) · [MCP 工具](#mcp-工具) · [文档](#文档) · [配置](#配置) · [故障排查](#故障排查) · [参与贡献](#参与贡献)

---

## 为什么需要 MoA？

多智能体编码真正困难的地方不只是模型能力，而是边界：谁规划、谁实现、谁能改主仓库、失败后如何恢复。MoA 把这些边界变成显式协议。

- **Claude 只负责规划**，通过 Anthropic Messages API 直连。
- **Codex 只负责实现**，在临时 detached git worktree 中运行。
- **补丁是落地边界**，worker 只返回 unified diff 和 `patchRef`。
- **主控保留最终判断**，只有 `moa.apply` 且 `confirm:true` 能修改主工作区。
- **运行可观察**，任务状态、日志、diff、manifest 和 rollbackRef 都落盘到 `.moa/`。

## 快速开始

### 环境要求

- Node.js 20+
- Git
- Codex CLI 已在 `PATH`
- 使用 `moa.plan` 或 `moa.run` 时需要 Claude 凭据
- Codex Desktop 或其他支持 stdio MCP server 的客户端

先检查本机工具：

```powershell
node --version
git --version
cmd /c codex --version
```

### 克隆并安装

```powershell
git clone https://github.com/wccjitou-lgtm/moa-orchestrator.git
cd moa-orchestrator
cmd /c npm install
cmd /c npm test
```

### 配置 Claude

密钥只从环境变量读取，默认变量名是 `ANTHROPIC_API_KEY`。

```powershell
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "YOUR_ANTHROPIC_KEY", "User")
```

如果使用 Anthropic 兼容中转：

```powershell
[Environment]::SetEnvironmentVariable("MOA_CLAUDE_API_KEY_ENV", "ANTHROPIC_AUTH_TOKEN", "User")
[Environment]::SetEnvironmentVariable("ANTHROPIC_AUTH_TOKEN", "YOUR_RELAY_TOKEN", "User")
[Environment]::SetEnvironmentVariable("ANTHROPIC_BASE_URL", "https://your-relay.example", "User")
```

设置用户级环境变量后，请重启 Codex Desktop。桌面应用通常不会继承已经打开的终端环境变量。

### 注册到 Codex Desktop

使用克隆仓库的绝对路径：

```powershell
cmd /c codex mcp add moa -- node "C:\path\to\moa-orchestrator\src\server.js"
```

验证：

```powershell
cmd /c codex mcp get moa
cmd /c npm test -- test/server.test.js
```

重启 Codex Desktop 后调用 `moa.health`。

期望返回大致如下：

```json
{
  "ok": true,
  "dependencies": {
    "node": { "ok": true },
    "git": { "ok": true },
    "codex": { "ok": true }
  },
  "config": {
    "claudeApiKeyPresent": true
  }
}
```

### 最小流程

1. 规划：

   ```json
   {
     "goal": "Add a small module, tests, and documentation",
     "scope": "project",
     "context": {
       "repoRoot": "C:\\path\\to\\repo",
       "contextFiles": ["src/index.js", "test/index.test.js"]
     }
   }
   ```

2. 复用 planId 运行，避免再次调用 Claude：

   ```json
   { "planId": "plan-...", "autoApply": false }
   ```

3. 轮询 run：

   ```json
   { "runId": "run-..." }
   ```

4. 先预览再应用：

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": false }
   ```

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": true }
   ```

## Codex Desktop 部署检查清单

新机器部署时按这个顺序走：

1. `git clone` 本仓库，运行 `cmd /c npm install`。
2. 运行 `cmd /c npm test`，测试通过后再注册 MCP server。
3. 运行 `cmd /c codex --version`，失败就先安装或修复 Codex CLI。
4. 设置 `ANTHROPIC_API_KEY`，或用 `MOA_CLAUDE_API_KEY_ENV` 配置中转凭据。
5. 重启 Codex Desktop，让它读取新的环境变量。
6. 使用 `cmd /c codex mcp add moa -- node "ABSOLUTE_PATH\src\server.js"` 注册。
7. 运行 `cmd /c codex mcp get moa`，确认 enabled 且 transport 为 stdio。
8. 在 Codex Desktop 中调用 `moa.health`。
9. health 通过后，再用小目标测试 `moa.plan`。

## 工作原理

```text
Codex Desktop / 主控
        |
        | MCP tool call
        v
MCP Server: moa
        |
        +--> Claude Planner
        |      - 项目级或节点级规划
        |      - 有界仓库上下文
        |      - 只输出 JSON
        |
        +--> Codex Workers
        |      - codex exec
        |      - 隔离 CODEX_HOME
        |      - 临时 detached git worktree
        |      - unified diff
        |
        +--> Patch Gate
               - 预览
               - git apply --3way
               - rollbackRef
```

MoA 把职责拆开：

- **规划**：Claude 拆分节点、依赖、接口、路线和验收条件。
- **实现**：Codex worker 在隔离 worktree 中执行节点契约。
- **归档**：plan、task、日志、diff、manifest 全部写到 `.moa/`。
- **落地**：只有 `moa.apply` 能改主工作区。

## MCP 工具

| 工具 | 用途 |
| --- | --- |
| `moa.health` | 检查 Node、Git、Codex CLI 和安全配置摘要。 |
| `moa.plan` | 调用 Claude 做项目或节点规划，并返回 token usage。 |
| `moa.implement` | 启动一个异步 Codex worker，立即返回 `taskId`。 |
| `moa.run` | 启动依赖感知的异步多节点运行。 |
| `moa.taskStatus` | 用 `taskId` 或 `runId` 轮询任务状态。 |
| `moa.apply` | 预览、应用或回滚补丁，需要显式确认。 |
| `moa.listRuns` | 查看最近 run 归档。 |
| `moa.retryNode` | 不重新规划，重试某个失败节点。 |
| `moa.cleanup` | 清理 MoA 孤儿临时 worktree 和消息目录。 |

## 文档

- [主控编排协议](../ORCHESTRATION.md)
- [技术设计](../SPEC.md)
- [项目介绍页](project-introduction.html)
- [执行追踪风格介绍页](project-introduction-trace.html)
- [English README](../README.md)
- [French README](README.fr.md)
- [German README](README.de.md)

## 配置

MoA 支持环境变量和本地 `config.json`。不要提交 `config.json`。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `MOA_CLAUDE_API_KEY_ENV` | `ANTHROPIC_API_KEY` | 保存 Claude key 的环境变量名。 |
| `MOA_CLAUDE_BASE_URL` / `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Anthropic 或兼容 API 地址。 |
| `MOA_CLAUDE_MODEL` | `claude-opus-4-8` | Claude 模型全名。 |
| `MOA_MAX_CLAUDE_CALLS_PER_RUN` | `2` | 单次 run 的 Claude 调用上限。 |
| `MOA_MAX_PARALLEL_WORKERS` | `2` | Codex worker 并发上限。 |
| `MOA_PLANNER_TIMEOUT_MS` | `600000` | Planner 超时。 |
| `MOA_WORKER_TIMEOUT_MS` | `600000` | Worker 超时。 |
| `MOA_MAX_PLAN_CONTEXT_BYTES` | `60000` | 规划上下文字节上限。 |

## 安全模型

- Claude 不通过 CLI 调用。
- Claude 不进入实现循环。
- worker prompt 经 stdin 传入。
- worker 在 `os.tmpdir()` 的临时 detached worktree 中运行。
- worker 使用隔离 `CODEX_HOME`。
- 主工作区写入必须经过 `moa.apply` 和 `confirm:true`。
- 回滚只处理本次 apply 影响的文件，不执行无差别 `git clean`。

## 故障排查

### 缺少 Claude 凭据

设置 `MOA_CLAUDE_API_KEY_ENV` 指向的环境变量。默认：

```powershell
[Environment]::SetEnvironmentVariable("ANTHROPIC_API_KEY", "<your-key>", "User")
```

### 规划超时

减少 `contextFiles`，降低 `MOA_MAX_PLAN_CONTEXT_BYTES`，拆分目标，或增大 `MOA_PLANNER_TIMEOUT_MS`。

### Codex worker 受全局状态影响

MoA worker 使用隔离 `CODEX_HOME`，不会复制全局 skills。查看 `.moa/runs/<runId>/` 下的节点日志。

### worker 长时间 running

调用 `moa.taskStatus` 查看 `elapsedMs`、`lastHeartbeat` 和 `pid`。硬超时会把任务标记为 failed 并清理 worktree。

### apply 冲突

先使用 `confirm:false` 预览。出现冲突时，查看 run 归档中的 patch，手动处理或重新生成节点。

## 开发

```powershell
cmd /c npm test
```

## 参与贡献

欢迎贡献 Planner、worker 生命周期、跨平台兼容、运行档案可视化、MCP 客户端示例、文档和翻译。请先阅读 [CONTRIBUTING.md](../CONTRIBUTING.md)、[CODE_OF_CONDUCT.md](../CODE_OF_CONDUCT.md) 和 [SECURITY.md](../SECURITY.md)。

## 许可证

MIT。见 [LICENSE](../LICENSE)。
