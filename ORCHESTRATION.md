# MoA Orchestration Protocol

This is the controller-side operating protocol for `moa`.

## Planning

Use `moa.plan` with `scope:"project"` when the goal needs architecture, node boundaries, or dependency ordering. The output should identify independent nodes, `dependsOn`, interfaces, routes, and acceptance checks.

For existing code, pass `context.repoRoot` and prefer explicit `context.contextFiles`. The Planner receives a bounded repository context: gitignored file tree, key manifest files, and the requested files. Do not rely on blind planning for edits to existing modules.

Project plans include `suggestedOrder` and each node may include `estimatedComplexity` (`low`, `medium`, or `high`). Use `estimatedComplexity:"high"` as a signal to call `moa.plan` with `scope:"node"` before implementing that node.

Use `moa.plan` with `scope:"node"` when one node is too broad or risky after the project plan. Node planning is for refining interfaces and route only; Claude stays in planning and never enters file-by-file implementation.

## Implementation

Use `moa.run` for a coherent batch of nodes from one project plan. `run` returns quickly with `{ status:"running", runId, taskIds }`; do not wait on the original tool call for implementation to finish.

Poll the whole run with `moa.taskStatus` using `runId`:

```json
{ "runId": "run-..." }
```

The response summarizes the run as `running`, `completed`, or `partial_failure`, with `completedNodes`, `totalNodes`, `failedNodes`, and per-node results. The controller should poll this single run status until it is no longer `running`.

`run` applies completed dependency patches into each dependent worker's temporary baseline, so later workers can see earlier outputs while still producing only their own incremental diff.

If the controller has already reviewed a plan, pass `planId` to skip planning and avoid another Claude call:

```json
{ "planId": "plan-...", "autoApply": false }
```

The saved plan must include `context.repoRoot`, or the controller must also pass `repoRoot`. `run(planId)` must not call Claude.

Use `moa.implement` for a single precision repair, a manually authored node, or retrying one failed node. Provide the node contract, dependency patch refs if needed, and a tight acceptance list.

Use `moa.retryNode` when a run has a failed node and the archived plan is still valid:

```json
{ "runId": "run-...", "nodeId": "tests" }
```

`retryNode` does not re-plan. It reads the node contract from `.moa/runs/<runId>/plan.json`, gathers dependency patch refs from successful dependency nodes, starts an async retry task, and updates the same run archive when the retry finishes.

Use `moa.listRuns` to recover recent work:

```json
{ "limit": 5, "project": "C:\\path\\to\\repo" }
```

Results are newest first and include `runId`, `project`, `goal`, `status`, `nodeCount`, and `createdAt`.

## Review And Apply

After implementation, the controller reviews each node result:

- Check `summary`, `status`, `changedFiles`, `patchRef`, and worker logs.
- Run project tests in the controller-side throwaway or main repo after preview/apply.
- Preview first with `moa.apply` and `confirm:false`.
- Apply only with `confirm:true` after review and tests. Save the returned `rollbackRef`.
- Roll back with `moa.apply` using `rollbackRef` and `confirm:true`. This restores touched tracked files and deletes only files newly added by that apply.

If a node fails, retry only that node with the same dependency patches or hand it to a human. Do not silently continue dependent nodes when dependency patch application fails.

## Cost Discipline

Claude is Planner only. It is called for `plan(project)` and optionally `plan(node)`. It must not be called inside implementation loops or per-file edits. Codex workers perform implementation in isolated detached worktrees and return patches.

## Example Flow

1. Controller calls `moa.health`.
2. Controller calls `moa.plan`:

   ```json
   {
     "goal": "Add calc core, tests, and docs",
     "scope": "project",
     "context": { "repoRoot": "C:\\path\\to\\repo" }
   }
   ```

   The response includes `planId`.

3. Controller calls `moa.run` with the saved plan:

   ```json
   {
     "planId": "plan-...",
     "autoApply": false
   }
   ```

4. Controller polls the whole run:

   ```json
   { "runId": "run-..." }
   ```

5. Controller inspects `.moa/runs/<runId>/manifest.json`, node logs, and changed files.
6. If a node failed, retry it:

   ```json
   { "runId": "run-...", "nodeId": "tests" }
   ```

   Then poll `moa.taskStatus` with the retry task id and poll the runId again.

7. Controller previews:

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": false }
   ```

8. Controller applies:

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "runId": "run-...", "confirm": true }
   ```

9. Controller runs tests and either keeps the changes or rolls back:

   ```json
   { "repoRoot": "C:\\path\\to\\repo", "rollbackRef": "C:\\path\\to\\rollback.json", "confirm": true }
   ```

## Self-Dogfood Example

M11 used MoA to modify this repository itself.

1. `moa.plan` was called with:

   ```json
   {
     "goal": "Enhance planner output usefulness by adding suggestedOrder at the top level and estimatedComplexity per node.",
     "scope": "project",
     "context": {
       "repoRoot": "D:\\360MoveData\\Users\\Lenovo\\Documents\\MOA自动化项目",
       "contextFiles": ["src/schema.js", "src/planner.js", "test/schema.test.js", "test/planner.test.js"]
     }
   }
   ```

   The real plan cited `src/schema.js`, `src/planner.js`, `test/schema.test.js`, and `test/planner.test.js`, used one Claude call, and reported `totalTokens: 10931`.

2. `moa.run` produced `run-2026-06-14T18-35-51-128Z-0lhz8d`:

   ```json
   {
     "summary": { "ok": 4, "failed": 0, "timeout": 0 },
     "usage": { "claudeCalls": 1, "claudeTokens": 10931 }
   }
   ```

   Node diffs were incremental: `src/schema.js`, `src/planner.js`, `test/schema.test.js`, and `test/planner.test.js`.

3. `moa.apply` preview returned all patches `ok:true`; `confirm:true` returned a `rollbackRef` covering those four tracked files.

4. Controller verification after apply:

   ```text
   npm run test:m0: pass 14, fail 0
   npm run test:m1: pass 10, fail 0
   rollback after apply: <clean>
   ```
