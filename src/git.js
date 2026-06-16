import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runProcess, terminateChildrenForPath } from "./proc.js";

const activeWorktrees = new Map();

export async function git(args, cwd, options = {}) {
  const result = await runProcess("git", args, {
    cwd,
    shell: false,
    timeoutMs: options.timeoutMs ?? 30000,
    input: options.input
  });
  if (options.allowFailure) {
    return result;
  }
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.stdout}`);
  }
  return result;
}

export async function createDetachedWorktree(repoRoot, baseRef = "HEAD") {
  const worktreeRoot = await makeAsciiTempDir("moawt-");
  await git(["worktree", "add", "--detach", worktreeRoot, baseRef], repoRoot);
  activeWorktrees.set(worktreeRoot, repoRoot);
  return worktreeRoot;
}

export async function prepareRepoRootForWorker(repoRoot) {
  const resolved = path.resolve(repoRoot);
  if (isAsciiPath(resolved) || process.platform !== "win32") {
    return {
      repoRoot: resolved,
      originalRepoRoot: resolved,
      mapped: false,
      warnings: [],
      release: async () => {}
    };
  }

  const drive = await findFreeDriveLetter();
  if (!drive) {
    return {
      repoRoot: resolved,
      originalRepoRoot: resolved,
      mapped: false,
      warnings: [`repoRoot contains non-ASCII characters and no free drive letter was available for subst: ${resolved}`],
      release: async () => {}
    };
  }

  const driveRoot = `${drive}:`;
  const result = await runProcess("cmd", ["/c", "subst", driveRoot, resolved], {
    shell: false,
    timeoutMs: 10_000
  });
  if (result.exitCode !== 0) {
    return {
      repoRoot: resolved,
      originalRepoRoot: resolved,
      mapped: false,
      warnings: [
        `repoRoot contains non-ASCII characters and subst failed for ${driveRoot}: ${result.stderr || result.stdout}`
      ],
      release: async () => {}
    };
  }

  return {
    repoRoot: `${drive}:\\`,
    originalRepoRoot: resolved,
    mapped: true,
    substDrive: driveRoot,
    warnings: [],
    release: async () => {
      await runProcess("cmd", ["/c", "subst", driveRoot, "/d"], {
        shell: false,
        timeoutMs: 10_000
      });
    }
  };
}

export async function removeWorktree(repoRoot, worktreeRoot) {
  await git(["worktree", "remove", "--force", worktreeRoot], repoRoot, { allowFailure: true });
  await rmWithRetry(worktreeRoot);
  activeWorktrees.delete(worktreeRoot);
}

export async function cleanupActiveWorktrees() {
  const cleaned = [];
  for (const [worktreeRoot, repoRoot] of [...activeWorktrees.entries()]) {
    await removeWorktree(repoRoot, worktreeRoot);
    cleaned.push({ repoRoot, worktreeRoot });
  }
  return cleaned;
}

export async function cleanupOrphanTempArtifacts(options = {}) {
  const tempRoots = options.tempRoots ?? defaultTempRoots();
  const summary = {
    cleanedWorktrees: 0,
    cleanedMessageDirs: 0,
    skippedActiveWorktrees: 0,
    skippedSuspiciousWorktrees: 0,
    killedProcesses: 0,
    failures: []
  };

  for (const tempRoot of tempRoots) {
    let entries = [];
    try {
      entries = await readdir(tempRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const target = path.join(tempRoot, entry.name);
      if (entry.name.startsWith("moawt-")) {
        if (activeWorktrees.has(target)) {
          summary.skippedActiveWorktrees += 1;
          continue;
        }
        if (!(await isSafeMoAWorktreeCandidate(target))) {
          summary.skippedSuspiciousWorktrees += 1;
          continue;
        }
        try {
          summary.killedProcesses += terminateChildrenForPath(target);
          summary.killedProcesses += await terminateExternalProcessesForPath(target);
          await git(["worktree", "remove", "--force", target], target, { allowFailure: true });
          await rmWithRetry(target);
          summary.cleanedWorktrees += 1;
        } catch (error) {
          summary.failures.push({ path: target, error: error.message });
        }
      } else if (entry.name.startsWith("moacodexmsg-")) {
        try {
          summary.killedProcesses += terminateChildrenForPath(target);
          summary.killedProcesses += await terminateExternalProcessesForPath(target);
          await rmWithRetry(target);
          summary.cleanedMessageDirs += 1;
        } catch (error) {
          summary.failures.push({ path: target, error: error.message });
        }
      }
    }
  }

  return {
    ok: summary.failures.length === 0,
    ...summary
  };
}

async function terminateExternalProcessesForPath(rootPath) {
  if (process.platform !== "win32") {
    return 0;
  }
  const script = [
    "$target = [System.IO.Path]::GetFullPath($env:MOA_CLEANUP_TARGET)",
    "$self = $PID",
    "$matches = @(Get-CimInstance Win32_Process | Where-Object {",
    "  $_.ProcessId -ne $self -and $_.CommandLine -and $_.CommandLine.IndexOf($target, [System.StringComparison]::OrdinalIgnoreCase) -ge 0",
    "})",
    "foreach ($proc in $matches) {",
    "  try { Stop-Process -Id $proc.ProcessId -Force -ErrorAction Stop } catch {}",
    "}",
    "Write-Output $matches.Count"
  ].join("; ");
  const result = await runProcess("powershell", ["-NoProfile", "-Command", script], {
    shell: false,
    timeoutMs: 15_000,
    env: {
      ...process.env,
      MOA_CLEANUP_TARGET: rootPath
    }
  });
  if (result.exitCode !== 0) {
    return 0;
  }
  return Number.parseInt(result.stdout.trim(), 10) || 0;
}

async function isSafeMoAWorktreeCandidate(target) {
  const entries = await readdir(target, { withFileTypes: true });
  if (entries.length === 0) {
    return true;
  }
  return entries.some((entry) => entry.name === ".git");
}

export async function stagedDiff(worktreeRoot) {
  const result = await git(["diff", "--cached", "--binary"], worktreeRoot);
  return result.stdout;
}

export async function writePatch(diff, nodeId = "patch") {
  const dir = await makeAsciiTempDir("moapatch-");
  const safeNodeId = nodeId.replace(/[^A-Za-z0-9_-]/g, "_");
  const patchRef = path.join(dir, `${safeNodeId}.patch`);
  await writeFile(patchRef, diff, "utf8");
  return patchRef;
}

export async function readPatch(patchRef) {
  return readFile(patchRef, "utf8");
}

export async function applyPatch(repoRoot, patchRef, { checkOnly = false } = {}) {
  const args = checkOnly ? ["apply", "--check", "--3way", patchRef] : ["apply", "--3way", patchRef];
  return git(args, repoRoot, { allowFailure: true });
}

export async function applyPatchTool(input) {
  if (input.rollbackRef) {
    return rollbackApply(input);
  }
  const confirm = input.confirm === true;
  if (input.runId) {
    const patchRefs = await patchRefsFromRun(input);
    const results = confirm
      ? await applyPatchSequence(input.repoRoot, patchRefs, { confirm })
      : await previewPatchSequence(input.repoRoot, patchRefs);
    if (confirm && results.every((item) => item.ok)) {
      await git(["restore", "--staged", "."], input.repoRoot, { allowFailure: true });
    }
    const rollback = confirm && results.every((item) => item.ok)
      ? await writeRollbackPlan({ repoRoot: input.repoRoot, patchRefs, rollbackDir: input.rollbackDir })
      : {};
    return {
      ok: results.every((item) => item.ok),
      applied: confirm && results.every((item) => item.ok),
      previewOnly: !confirm,
      runId: input.runId,
      ...rollback,
      results
    };
  }

  const result = await applyPatch(input.repoRoot, input.patchRef, { checkOnly: !confirm });
  if (confirm && result.exitCode === 0) {
    await git(["restore", "--staged", "."], input.repoRoot, { allowFailure: true });
  }
  const rollback = confirm && result.exitCode === 0
    ? await writeRollbackPlan({ repoRoot: input.repoRoot, patchRefs: [input.patchRef], rollbackDir: input.rollbackDir })
    : {};
  return {
    ...formatApplyResult({ result, patchRef: input.patchRef, confirm }),
    ...rollback
  };
}

async function applyPatchSequence(repoRoot, patchRefs, { confirm }) {
  const results = [];
  for (const patchRef of patchRefs) {
    const result = await applyPatch(repoRoot, patchRef, { checkOnly: !confirm });
    results.push(formatApplyResult({ result, patchRef, confirm }));
    if (result.exitCode !== 0) {
      break;
    }
  }
  return results;
}

async function previewPatchSequence(repoRoot, patchRefs) {
  let worktreeRoot;
  try {
    worktreeRoot = await createDetachedWorktree(repoRoot);
    const results = [];
    for (const patchRef of patchRefs) {
      const result = await applyPatch(worktreeRoot, patchRef, { checkOnly: false });
      results.push(formatApplyResult({ result, patchRef, confirm: false }));
      if (result.exitCode !== 0) {
        break;
      }
    }
    return results;
  } finally {
    if (worktreeRoot) {
      await removeWorktree(repoRoot, worktreeRoot);
    }
  }
}

function formatApplyResult({ result, patchRef, confirm }) {
  const conflictHunks = conflictLines(result);
  const conflictFiles = conflictFilesFromLines(conflictHunks);
  return {
    ok: result.exitCode === 0,
    applied: confirm && result.exitCode === 0,
    previewOnly: !confirm,
    patchRef,
    conflictHunks,
    conflictFiles,
    git: {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr
    }
  };
}

function conflictFilesFromLines(lines) {
  const files = [];
  for (const line of lines) {
    const match =
      line.match(/^error:\s+(?:patch failed:\s+)?(.+?)(?::\d+|:\s+patch does not apply|:\s+already exists|$)/i) ??
      line.match(/^Applied patch to '(.+)' with conflicts\.$/i) ??
      line.match(/^U\s+(.+)$/);
    if (match && match[1] && !files.includes(match[1])) {
      files.push(match[1]);
    }
  }
  return files;
}

function conflictLines(result) {
  if (result.exitCode === 0) {
    return [];
  }
  return `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /error|failed|conflict|patch does not apply|needs merge/i.test(line));
}

async function patchRefsFromRun(input) {
  if (!input.runsDir) {
    throw new Error("runsDir is required when applying by runId");
  }
  const manifest = JSON.parse(await readFile(path.join(input.runsDir, input.runId, "manifest.json"), "utf8"));
  const selected = input.nodes?.length ? input.nodes : Object.keys(manifest.nodes ?? {});
  return selected.map((nodeId) => {
    const entry = manifest.nodes?.[nodeId];
    if (!entry?.patchRef) {
      throw new Error(`Run ${input.runId} does not have an applyable patch for node ${nodeId}`);
    }
    return entry.patchRef;
  });
}

async function writeRollbackPlan({ repoRoot, patchRefs, rollbackDir }) {
  const plan = {
    repoRoot,
    patchRefs,
    createdAt: new Date().toISOString(),
    trackedFiles: [],
    addedFiles: []
  };
  for (const patchRef of patchRefs) {
    const parsed = parsePatchFiles(await readFile(patchRef, "utf8"));
    for (const file of parsed.trackedFiles) {
      if (!plan.trackedFiles.includes(file)) {
        plan.trackedFiles.push(file);
      }
    }
    for (const file of parsed.addedFiles) {
      if (!plan.addedFiles.includes(file)) {
        plan.addedFiles.push(file);
      }
    }
  }
  const dir = rollbackDir ?? await makeAsciiTempDir("moarollback-");
  await mkdir(dir, { recursive: true });
  const rollbackRef = path.join(dir, `rollback-${Date.now().toString(36)}.json`);
  await writeFile(rollbackRef, JSON.stringify(plan, null, 2), "utf8");
  return {
    rollbackRef,
    rollbackPlan: {
      trackedFiles: plan.trackedFiles,
      addedFiles: plan.addedFiles
    }
  };
}

async function rollbackApply(input) {
  if (input.confirm !== true) {
    return {
      ok: true,
      applied: false,
      previewOnly: true,
      rollbackRef: input.rollbackRef
    };
  }
  const plan = JSON.parse(await readFile(input.rollbackRef, "utf8"));
  const repoRoot = input.repoRoot ?? plan.repoRoot;
  if (plan.trackedFiles.length > 0) {
    await git(["checkout", "--", ...plan.trackedFiles], repoRoot, { allowFailure: true });
  }
  for (const file of plan.addedFiles) {
    const fullPath = path.resolve(repoRoot, file);
    if (!isInside(repoRoot, fullPath)) {
      throw new Error(`Refusing to remove path outside repo: ${file}`);
    }
    await rm(fullPath, { force: true });
  }
  return {
    ok: true,
    applied: true,
    rollback: true,
    rollbackRef: input.rollbackRef,
    rollbackPlan: {
      trackedFiles: plan.trackedFiles,
      addedFiles: plan.addedFiles
    }
  };
}

function parsePatchFiles(diff) {
  const trackedFiles = [];
  const addedFiles = [];
  let currentFile;
  let isAdded = false;
  const flush = () => {
    if (!currentFile) {
      return;
    }
    const target = isAdded ? addedFiles : trackedFiles;
    if (!target.includes(currentFile)) {
      target.push(currentFile);
    }
  };
  for (const line of diff.split(/\r?\n/)) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      flush();
      currentFile = header[2];
      isAdded = false;
      continue;
    }
    if (line === "--- /dev/null" || line.startsWith("new file mode ")) {
      isAdded = true;
    }
  }
  flush();
  return { trackedFiles, addedFiles };
}

function isInside(root, target) {
  const relative = path.relative(path.resolve(root), target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export async function makeAsciiTempDir(prefix, options = {}) {
  const base = options.preferredRoot ?? os.tmpdir();
  if (!isAsciiPath(base) || /\s/.test(base)) {
    const fallback = path.join(path.parse(base).root, "moa_tmp");
    await mkdir(fallback, { recursive: true });
    return mkdtemp(path.join(fallback, prefix));
  }
  return mkdtemp(path.join(base, prefix));
}

export function isAsciiPath(value) {
  return /^[\x00-\x7F]+$/.test(String(value));
}

function defaultTempRoots() {
  const roots = [os.tmpdir()];
  roots.push(path.join(path.parse(os.tmpdir()).root, "moa_tmp"));
  return [...new Set(roots)];
}

async function findFreeDriveLetter() {
  for (const letter of "ZYXWVUTSRQPONMLKJIHGFEDCBA") {
    const driveRoot = `${letter}:\\`;
    try {
      await stat(driveRoot);
    } catch {
      return letter;
    }
  }
  return undefined;
}

async function rmWithRetry(target) {
  let lastError;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  throw lastError;
}
