# Contributing to MoA Orchestrator

Thanks for helping make local agent orchestration safer and more useful.

## Good First Contributions

- Improve documentation and translations.
- Add MCP client examples.
- Add tests for planner, worker, apply, or rollback edge cases.
- Improve Windows and cross-platform behavior.
- Improve worker lifecycle reporting.
- Build run archive visualizations.

## Development Setup

```powershell
cmd /c npm install
cmd /c npm test
```

Use `cmd /c` on Windows when PowerShell blocks `.ps1` shims.

## Project Rules

- Claude is Planner only and must be called through the Anthropic Messages API.
- Do not call the Claude CLI.
- Do not call Claude from implementation loops.
- Codex implementation must run in isolated temporary worktrees.
- Main workspace writes must go through `moa.apply` with `confirm:true`.
- Never commit secrets, local `config.json`, `.env`, `.moa/`, or worker artifacts.

## Pull Request Checklist

Before opening a PR:

- Keep changes focused and minimal.
- Add or update tests for logic changes.
- Run `cmd /c npm test`.
- Update README or docs when behavior changes.
- Mention risks, tradeoffs, and validation output in the PR description.

## Translation Contributions

The default README is English. Translations live in `docs/README.*.md`.

When updating one language, please also check whether the section structure should be mirrored in the other languages.
