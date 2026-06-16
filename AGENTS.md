# AGENTS.md · MoA 编排器项目规则

本仓库实现本地 MCP server `moa`，供 Codex Desktop 作为主控调用。上级全局规则继续生效；如有冲突，以更严格的安全、质量、验证规则为准。

## 核心纪律

1. Claude 只作为 Planner 使用，且只通过 Anthropic Messages API `fetch` 直连调用；禁止通过 `claude` CLI 调用。
2. Claude 调用必须受 `config.limits.maxClaudeCallsPerRun` 限制；禁止在实现循环中逐文件、逐行调用 Claude。
3. Codex 只作为 Implementer 使用，经 `codex exec` 无头运行；实现工作必须在 `os.tmpdir()` 下创建的 detached git worktree 中完成。
4. Implementer 只产出 unified diff 和 `patchRef`；不得直接修改主工作区。
5. 主工作区落地补丁只能通过 `moa.apply`，且默认要求 `confirm:true`。
6. 密钥只从环境变量读取，默认 `ANTHROPIC_API_KEY`；禁止写入代码、日志、测试快照或提交内容。
7. Windows 兼容必须保留：调用 `codex` 等 `.cmd` 包装命令用 `shell:true`；调用真实 `git.exe` 不用 shell，参数数组传递。

## 开发与验证

- Node.js ESM，无构建步骤，`node src/server.js` 必须可直接启动 stdio MCP server。
- 依赖保持最小化：MCP 使用官方 `@modelcontextprotocol/sdk`；测试用 Node 内置 `node:test`。
- 逻辑改动先写测试，验证失败后再实现。
- 每个里程碑必须真实运行验证命令；失败需报告退出码和关键输出。
- 不提交、不推送，除非用户明确要求。

## Subagent 策略

本项目本身实现受限 worker 系统。开发本仓库时，只有在任务可安全拆成互不重叠的文件所有权时才启用外部 subagent。主控负责最终集成、验证和风险判断。

