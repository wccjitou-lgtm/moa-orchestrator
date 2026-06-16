# Security Policy

MoA Orchestrator coordinates local AI workers and git patches. Treat credentials, repositories, logs, and generated diffs carefully.

## Supported Versions

The project is early-stage. Security fixes target the latest `main` branch unless maintainers publish release branches later.

## Reporting a Vulnerability

Please do not open a public issue for credential leaks, command injection, sandbox bypasses, or data exfiltration concerns.

Use GitHub private vulnerability reporting when available, or contact the repository owner privately. Include:

- Affected commit or version.
- Minimal reproduction steps.
- Expected and actual behavior.
- Whether secrets, files, or remote systems could be exposed.

## Security Design

- Secrets are read from environment variables only.
- Worker prompts are sent through stdin.
- Codex workers run in temporary detached worktrees.
- Workers use an isolated `CODEX_HOME`.
- Main workspace writes require explicit `moa.apply` confirmation.
- `moa.cleanup` only targets MoA temp prefixes.

## What Not To Share

Do not include real API keys, authentication tokens, private repository contents, customer data, or sensitive logs in public issues or pull requests.
