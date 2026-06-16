import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { cleanupActiveWorktrees, createDetachedWorktree } from "../src/git.js";
import { buildCodexArgs, implementNode } from "../src/implementer.js";
import { makeFakeCodex, makeGitRepo, makeTempDir, runGit } from "./helpers.js";

test("implementNode returns a patch from an isolated worktree and leaves the repo untouched", async () => {
  const repoRoot = await makeGitRepo();
  const fakeCodex = await makeFakeCodex();
  const isoHome = path.join(await makeTempDir("moaiso-"), "codex-home");

  const result = await implementNode({
    input: {
      repoRoot,
      planSummary: "Make a simple file",
      node: {
        id: "simple-node",
        goal: "Create IMPLEMENTED.txt",
        dependsOn: [],
        interfaces: ["file output"],
        route: ["write IMPLEMENTED.txt"],
        acceptance: ["IMPLEMENTED.txt exists"]
      },
      timeoutMs: 30000
    },
    config: {
      codex: { command: fakeCodex, model: "fake-model", isoHome },
      limits: { workerTimeoutMs: 30000 }
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.nodeId, "simple-node");
  assert.match(result.diff, /IMPLEMENTED\.txt/);
  assert.equal(result.worktreeCleaned, true);
  assert.equal(result.codex.exitCode, 0);
  assert.match(await readFile(result.patchRef, "utf8"), /IMPLEMENTED\.txt/);

  await assert.rejects(() => access(path.join(repoRoot, "IMPLEMENTED.txt")));
  const status = await runGit(["status", "--short"], repoRoot);
  assert.equal(status.stdout.trim(), "");
});

test("buildCodexArgs runs codex workers ephemerally in the target worktree", () => {
  const args = buildCodexArgs({
    worktreeRoot: "C:/tmp/moawt-test",
    model: null,
    lastMessageRef: "C:/tmp/moamsg/last-message.txt"
  });

  assert.equal(args[0], "exec");
  assert.equal(args.includes("--ephemeral"), true);
  assert.deepEqual(args.slice(args.indexOf("--disable"), args.indexOf("--disable") + 2), ["--disable", "plugins"]);
  assert.equal(args.includes("--ignore-rules"), true);
  assert.equal(args.includes("-C"), true);
  assert.equal(args.includes("C:/tmp/moawt-test"), true);
  assert.equal(args.at(-1), "-");
});

test("cleanupActiveWorktrees removes registered detached worktrees for graceful shutdown", async () => {
  const repoRoot = await makeGitRepo();
  const worktreeRoot = await createDetachedWorktree(repoRoot);

  const cleaned = await cleanupActiveWorktrees();

  assert.deepEqual(cleaned.map((item) => item.worktreeRoot), [worktreeRoot]);
  const worktrees = await runGit(["worktree", "list"], repoRoot);
  assert.doesNotMatch(worktrees.stdout, new RegExp(worktreeRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("implementNode applies dependency patches as baseline without repeating them in node diff", async () => {
  const repoRoot = await makeGitRepo();
  const patchDir = await makeTempDir("moadeppatch-");
  const dependencyPatchRef = path.join(patchDir, "core.patch");
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await writeFile(path.join(repoRoot, "src", "calc.js"), "export const add = (a, b) => a + b;\n");
  await runGit(["add", "-A"], repoRoot);
  const dependencyDiff = await runGit(["diff", "--cached", "--binary"], repoRoot);
  await writeFile(dependencyPatchRef, dependencyDiff.stdout);
  await runGit(["reset", "--hard"], repoRoot);
  await runGit(["clean", "-fd"], repoRoot);

  const fakeCodex = await makeDependencyAwareFakeCodex();
  const isoHome = path.join(await makeTempDir("moaiso-"), "codex-home");
  const result = await implementNode({
    input: {
      repoRoot,
      dependencyPatchRefs: [dependencyPatchRef],
      planSummary: "Add tests after core exists",
      node: {
        id: "tests",
        goal: "Create a test that imports src/calc.js",
        dependsOn: ["core"],
        interfaces: ["test/calc.test.js imports ../src/calc.js"],
        route: ["write test/calc.test.js only"],
        acceptance: ["test sees dependency baseline"]
      },
      timeoutMs: 30000
    },
    config: {
      codex: { command: fakeCodex, model: "fake-model", isoHome },
      limits: { workerTimeoutMs: 30000 }
    }
  });

  assert.equal(result.ok, true);
  assert.match(result.diff, /test\/calc\.test\.js/);
  assert.doesNotMatch(result.diff, /^diff --git a\/src\/calc\.js/m);
  assert.match(await readFile(result.patchRef, "utf8"), /test\/calc\.test\.js/);
  await assert.rejects(() => access(path.join(repoRoot, "src", "calc.js")));
});

test("implementNode summarizes oversized diffs while keeping the full patch on disk", async () => {
  const repoRoot = await makeGitRepo();
  const fakeCodex = await makeLargeDiffFakeCodex();
  const isoHome = path.join(await makeTempDir("moaiso-"), "codex-home");

  const result = await implementNode({
    input: {
      repoRoot,
      planSummary: "Create a large generated file",
      node: {
        id: "large-diff",
        goal: "Create BIG.txt",
        dependsOn: [],
        interfaces: ["BIG.txt"],
        route: ["write BIG.txt"],
        acceptance: ["BIG.txt exists"]
      },
      timeoutMs: 30000
    },
    config: {
      codex: { command: fakeCodex, model: "fake-model", isoHome },
      limits: { workerTimeoutMs: 30000, maxInlineDiffBytes: 120 }
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.diffTruncated, true);
  assert.deepEqual(result.changedFiles, ["BIG.txt"]);
  assert.match(result.diff, /omitted/);
  assert.doesNotMatch(result.diff, /xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/);
  assert.match(await readFile(result.patchRef, "utf8"), /xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx/);
});

test("implementNode rejects edits outside node.files when the planner provided file ownership", async () => {
  const repoRoot = await makeGitRepo();
  const fakeCodex = await makeOutOfScopeFakeCodex();
  const isoHome = path.join(await makeTempDir("moaiso-"), "codex-home");

  const result = await implementNode({
    input: {
      repoRoot,
      planSummary: "Only edit src/calc.js",
      node: {
        id: "scoped-node",
        goal: "Modify src/calc.js only",
        dependsOn: [],
        files: ["src/calc.js"],
        interfaces: [],
        route: [],
        acceptance: []
      },
      timeoutMs: 30000
    },
    config: {
      codex: { command: fakeCodex, model: "fake-model", isoHome },
      limits: { workerTimeoutMs: 30000 }
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "FILE_OWNERSHIP_VIOLATION");
  assert.match(result.error.message, /outside allowed files/);
});

test("implementNode reports codex timeout as structured worker error", async () => {
  const repoRoot = await makeGitRepo();
  const fakeCodex = await makeSlowFakeCodex();
  const isoHome = path.join(await makeTempDir("moaiso-"), "codex-home");

  const result = await implementNode({
    input: {
      repoRoot,
      planSummary: "Timeout test",
      node: {
        id: "timeout-node",
        goal: "Run too long",
        dependsOn: [],
        interfaces: [],
        route: [],
        acceptance: []
      },
      timeoutMs: 100
    },
    config: {
      codex: { command: fakeCodex, model: "fake-model", isoHome },
      limits: { workerTimeoutMs: 100 }
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "WORKER_TIMEOUT");
  assert.match(result.error.message, /timed out/i);
  assert.equal(result.codex.timedOut, true);
  assert.equal(result.worktreeCleaned, true);
});

test("implementNode reports worktree creation failures as structured worker error", async () => {
  const result = await implementNode({
    input: {
      repoRoot: "C:/tmp/moa-missing-repo",
      planSummary: "Cannot create worktree",
      node: {
        id: "bad-worktree",
        goal: "Fail clearly",
        dependsOn: [],
        interfaces: [],
        route: [],
        acceptance: []
      },
      timeoutMs: 30000
    },
    config: {
      codex: { command: "codex", model: null, isoHome: path.join(await makeTempDir("moaiso-"), "codex-home") },
      limits: { workerTimeoutMs: 30000 }
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, "GIT_WORKTREE");
  assert.match(result.error.message, /worktree/i);
});

async function makeDependencyAwareFakeCodex() {
  const dir = await makeTempDir("moafake-dep-");
  const scriptPath = path.join(dir, "fakecodex.js");
  const cmdPath = path.join(dir, "fakecodex.cmd");
  await writeFile(
    scriptPath,
    [
      "import { existsSync, mkdirSync, writeFileSync } from 'node:fs';",
      "if (!existsSync('src/calc.js')) {",
      "  console.error('missing dependency src/calc.js');",
      "  process.exit(2);",
      "}",
      "mkdirSync('test', { recursive: true });",
      "writeFileSync('test/calc.test.js', \"import { add } from '../src/calc.js';\\n\");",
      "console.log('dependency baseline visible');"
    ].join("\n")
  );
  await writeFile(cmdPath, `@echo off\r\nnode "%~dp0fakecodex.js" %*\r\n`);
  return cmdPath;
}

async function makeLargeDiffFakeCodex() {
  const dir = await makeTempDir("moafake-large-");
  const scriptPath = path.join(dir, "fakecodex.js");
  const cmdPath = path.join(dir, "fakecodex.cmd");
  await writeFile(
    scriptPath,
    [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('BIG.txt', `${'x'.repeat(1000)}\\n`);",
      "console.log('large diff ok');"
    ].join("\n")
  );
  await writeFile(cmdPath, `@echo off\r\nnode "%~dp0fakecodex.js" %*\r\n`);
  return cmdPath;
}

async function makeOutOfScopeFakeCodex() {
  const dir = await makeTempDir("moafake-scope-");
  const scriptPath = path.join(dir, "fakecodex.js");
  const cmdPath = path.join(dir, "fakecodex.cmd");
  await writeFile(
    scriptPath,
    [
      "import { mkdirSync, writeFileSync } from 'node:fs';",
      "mkdirSync('src', { recursive: true });",
      "mkdirSync('test', { recursive: true });",
      "writeFileSync('src/calc.js', 'export const ok = true;\\n');",
      "writeFileSync('test/calc.test.js', 'out of scope\\n');",
      "console.log('edited extra file');"
    ].join("\n")
  );
  await writeFile(cmdPath, `@echo off\r\nnode "%~dp0fakecodex.js" %*\r\n`);
  return cmdPath;
}

async function makeSlowFakeCodex() {
  const dir = await makeTempDir("moafake-timeout-");
  const scriptPath = path.join(dir, "fakecodex.js");
  const cmdPath = path.join(dir, "fakecodex.cmd");
  await writeFile(
    scriptPath,
    [
      "await new Promise((resolve) => setTimeout(resolve, 60000));",
      "console.log('too late');"
    ].join("\n")
  );
  await writeFile(cmdPath, `@echo off\r\nnode "%~dp0fakecodex.js" %*\r\n`);
  return cmdPath;
}
