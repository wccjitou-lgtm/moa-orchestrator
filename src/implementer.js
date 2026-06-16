import { readFile } from "node:fs/promises";
import path from "node:path";

import {
  git,
  applyPatch,
  createDetachedWorktree,
  makeAsciiTempDir,
  prepareRepoRootForWorker,
  removeWorktree,
  stagedDiff,
  writePatch
} from "./git.js";
import { prepareIsolatedCodexHome } from "./codexHome.js";
import { workerFailure } from "./errors.js";
import { runProcess } from "./proc.js";
import { validateToolInput } from "./schema.js";

export async function implementNode({ input, config, progress }) {
  const validated = validateToolInput("moa.implement", input);
  const timeoutMs = validated.timeoutMs ?? config.limits.workerTimeoutMs;
  const baseRef = validated.baseRef ?? "HEAD";
  let worktreeRoot;
  let repoMapping;
  let output;
  let cleaned = false;

  // Heartbeat: send progress notifications every 30s so the MCP transport
  // does not consider the long-running implement call as timed out.
  let heartbeatCount = 0;
  const heartbeat = progress
    ? setInterval(async () => {
        heartbeatCount++;
        try {
          await progress({
            stage: "implementing",
            nodeId: validated.node.id,
            completed: heartbeatCount,
            total: 0,
            message: `Codex worker running (${heartbeatCount * 30}s elapsed)`
          });
        } catch { /* swallow — heartbeat is best-effort */ }
      }, 30_000)
    : null;

  try {
    repoMapping = await prepareRepoRootForWorker(validated.repoRoot);
    worktreeRoot = await createDetachedWorktree(repoMapping.repoRoot, baseRef);
    const dependencyBaseline = await applyDependencyBaseline(worktreeRoot, validated.dependencyPatchRefs ?? []);
    if (!dependencyBaseline.ok) {
      output = {
        ok: false,
        nodeId: validated.node.id,
        error: workerFailure("DEPENDENCY_PATCH_FAILED", "Dependency patch could not be applied", dependencyBaseline),
        dependencyBaseline,
        codex: { exitCode: null, timedOut: false, stdout: "", stderr: dependencyBaseline.error }
      };
      return output;
    }
    const codexHome = await prepareIsolatedCodexHome({ isoHome: config.codex.isoHome });
    const lastMessageRef = path.join(await makeAsciiTempDir("moacodexmsg-"), "last-message.txt");
    const prompt = buildImplementerPrompt(validated);
    const codexArgs = buildCodexArgs({ worktreeRoot, model: config.codex.model, lastMessageRef });
    const codex = await runProcess(
      config.codex.command,
      codexArgs,
      {
        cwd: worktreeRoot,
        env: {
          ...process.env,
          CODEX_HOME: codexHome.isoHome
        },
        shell: true,
        input: prompt,
        timeoutMs
      }
    );

    if (codex.exitCode !== 0) {
      output = {
        ok: false,
        nodeId: validated.node.id,
        error: codex.timedOut
          ? workerFailure("WORKER_TIMEOUT", `Codex worker timed out after ${timeoutMs}ms`, { timeoutMs })
          : workerFailure("CODEX_EXEC_FAILED", "Codex worker exited with a non-zero status", {
              exitCode: codex.exitCode,
              stderr: trimForReport(codex.stderr),
              stdout: trimForReport(codex.stdout)
            }),
        codexHome: summarizeCodexHome(codexHome),
        repoRootMapping: summarizeRepoMapping(repoMapping),
        lastMessageRef,
        lastMessage: await readOptionalText(lastMessageRef),
        codex: summarizeProcess(codex)
      };
      return output;
    }

    await git(["add", "-A"], worktreeRoot);
    const diff = await stagedDiff(worktreeRoot);
    const changedFiles = changedFilesFromDiff(diff);
    const ownershipError = validateFileOwnership(changedFiles, validated.node.files ?? []);
    if (ownershipError) {
      output = {
        ok: false,
        nodeId: validated.node.id,
        error: workerFailure("FILE_OWNERSHIP_VIOLATION", ownershipError, {
          changedFiles,
          allowedFiles: validated.node.files ?? []
        }),
        changedFiles,
        dependencyBaseline,
        codexHome: summarizeCodexHome(codexHome),
        repoRootMapping: summarizeRepoMapping(repoMapping),
        lastMessageRef,
        lastMessage: await readOptionalText(lastMessageRef),
        codex: summarizeProcess(codex)
      };
      return output;
    }
    const patchRef = await writePatch(diff, validated.node.id);
    const diffReport = buildDiffReport(diff, patchRef, config.limits.maxInlineDiffBytes);

    output = {
      ok: true,
      nodeId: validated.node.id,
      patchRef,
      diff: diffReport.diff,
      diffBytes: diffReport.diffBytes,
      diffTruncated: diffReport.diffTruncated,
      changedFiles: diffReport.changedFiles,
      dependencyBaseline,
      codexHome: summarizeCodexHome(codexHome),
      repoRootMapping: summarizeRepoMapping(repoMapping),
      worktreeRoot,
      lastMessageRef,
      lastMessage: await readOptionalText(lastMessageRef),
      codex: summarizeProcess(codex)
    };
    return output;
  } catch (error) {
    output = {
      ok: false,
      nodeId: validated.node.id,
      error: workerFailure("GIT_WORKTREE", `Worker worktree setup or execution failed: ${error.message}`, {
        cause: error.message,
        repoRoot: validated.repoRoot,
        baseRef
      }),
      repoRootMapping: summarizeRepoMapping(repoMapping)
    };
    return output;
  } finally {
    if (worktreeRoot) {
      try {
        await removeWorktree(repoMapping?.repoRoot ?? validated.repoRoot, worktreeRoot);
        cleaned = true;
      } catch (error) {
        if (output) {
          output.cleanupError = error.message;
        } else {
          output = {
            ok: false,
            nodeId: validated.node.id,
            cleanupError: error.message
          };
        }
      }
    }
    if (output) {
      output.worktreeCleaned = cleaned;
    }
    if (repoMapping) {
      try {
        await repoMapping.release();
      } catch (error) {
        if (output) {
          output.repoRootMapping = {
            ...summarizeRepoMapping(repoMapping),
            releaseError: error.message
          };
        }
      }
    }
    if (heartbeat) clearInterval(heartbeat);
  }
}

function buildDiffReport(diff, patchRef, maxInlineDiffBytes = 200000) {
  const diffBytes = Buffer.byteLength(diff, "utf8");
  const changedFiles = changedFilesFromDiff(diff);
  if (diffBytes <= maxInlineDiffBytes) {
    return {
      diff,
      diffBytes,
      diffTruncated: false,
      changedFiles
    };
  }
  return {
    diff: `<omitted: diff is ${diffBytes} bytes; full patch is available at ${patchRef}>`,
    diffBytes,
    diffTruncated: true,
    changedFiles
  };
}

function changedFilesFromDiff(diff) {
  return diff
    .split(/\r?\n/)
    .filter((line) => line.startsWith("diff --git "))
    .map((line) => line.replace(/^diff --git a\//, "").split(" b/")[0]);
}

function validateFileOwnership(changedFiles, allowedFiles) {
  if (!allowedFiles.length) {
    return undefined;
  }
  const allowed = new Set(allowedFiles.map(normalizeFilePath));
  const outside = changedFiles.filter((file) => !allowed.has(normalizeFilePath(file)));
  if (outside.length === 0) {
    return undefined;
  }
  return `Worker edited files outside allowed files: ${outside.join(", ")}; allowed: ${allowedFiles.join(", ")}`;
}

function normalizeFilePath(file) {
  return file.replace(/\\/g, "/").replace(/^\/+/, "");
}

async function applyDependencyBaseline(worktreeRoot, patchRefs) {
  const applied = [];
  for (const patchRef of patchRefs) {
    const result = await applyPatch(worktreeRoot, patchRef, { checkOnly: false });
    if (result.exitCode !== 0) {
      return {
        ok: false,
        applied,
        failedPatchRef: patchRef,
        error: result.stderr || result.stdout || `git apply failed for ${patchRef}`
      };
    }
    applied.push(patchRef);
  }
  if (applied.length === 0) {
    return { ok: true, applied };
  }
  await git(["add", "-A"], worktreeRoot);
  const baselineDiff = await stagedDiff(worktreeRoot);
  if (baselineDiff.trim()) {
    await git(
      [
        "-c",
        "user.name=MoA Worker",
        "-c",
        "user.email=moa@example.invalid",
        "commit",
        "--no-gpg-sign",
        "-m",
        "moa dependency baseline"
      ],
      worktreeRoot
    );
  }
  return { ok: true, applied };
}

export function buildCodexArgs({ worktreeRoot, model, lastMessageRef }) {
  const args = [
    "exec",
    "--dangerously-bypass-approvals-and-sandbox",
    "--ignore-rules",
    "--ephemeral",
    "--disable",
    "plugins",
    "-C",
    worktreeRoot,
    "--color",
    "never",
    "-o",
    lastMessageRef,
    "-"
  ];
  if (model) {
    args.splice(5, 0, "-m", model);
  }
  return args;
}

async function readOptionalText(file) {
  try {
    return await readFile(file, "utf8");
  } catch {
    return "";
  }
}

function summarizeCodexHome(codexHome) {
  return {
    isoHome: codexHome.isoHome,
    rebuilt: codexHome.rebuilt,
    copied: codexHome.copied
  };
}

function summarizeRepoMapping(repoMapping) {
  if (!repoMapping) {
    return undefined;
  }
  return {
    mapped: repoMapping.mapped,
    repoRoot: repoMapping.repoRoot,
    originalRepoRoot: repoMapping.originalRepoRoot,
    substDrive: repoMapping.substDrive,
    warnings: repoMapping.warnings
  };
}

export function buildImplementerPrompt(input) {
  return [
    "You are the Implementer worker in a local MoA orchestration system.",
    "You are running inside an isolated detached git worktree.",
    "Make only the changes required for this node. Do not touch unrelated files.",
    "Do not commit. The orchestrator will collect git diff after you finish.",
    "",
    `Plan summary:\n${input.planSummary}`,
    "",
    `Node id: ${input.node.id}`,
    `Goal: ${input.node.goal}`,
    `Depends on: ${input.node.dependsOn.join(", ") || "none"}`,
    `Allowed files: ${input.node.files?.join(", ") || "not specified"}`,
    input.node.files?.length ? "You must not edit files outside Allowed files." : "No explicit file ownership was provided.",
    "Interfaces:",
    ...input.node.interfaces.map((item) => `- ${item}`),
    "Route:",
    ...input.node.route.map((item) => `- ${item}`),
    "Acceptance:",
    ...input.node.acceptance.map((item) => `- ${item}`)
  ].join("\n");
}

function summarizeProcess(result) {
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    stdout: trimForReport(result.stdout),
    stderr: trimForReport(result.stderr)
  };
}

function trimForReport(text, max = 4000) {
  if (!text) {
    return "";
  }
  return text.length > max ? `${text.slice(0, max)}\n<truncated>` : text;
}
