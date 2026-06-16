import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { runProcess } from "../src/proc.js";

export async function makeTempDir(prefix) {
  return mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function makeGitRepo(prefix = "moarepo-") {
  const repoRoot = await makeTempDir(prefix);
  await runGit(["init"], repoRoot);
  await runGit(["config", "user.email", "test@example.com"], repoRoot);
  await runGit(["config", "user.name", "MoA Test"], repoRoot);
  await writeFile(path.join(repoRoot, "README.md"), "# Test Repo\n");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "Initial commit"], repoRoot);
  return repoRoot;
}

export async function makeFakeCodex(prefix = "moafake-") {
  const dir = await makeTempDir(prefix);
  const scriptPath = path.join(dir, "fakecodex.js");
  const cmdPath = path.join(dir, "fakecodex.cmd");
  await writeFile(
    scriptPath,
    [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "const input = readFileSync(0, 'utf8');",
      "writeFileSync('IMPLEMENTED.txt', input.includes('simple-node') ? 'implemented simple-node\\n' : input);",
      "console.log('fake codex ok');"
    ].join("\n")
  );
  await writeFile(cmdPath, `@echo off\r\nnode "%~dp0fakecodex.js" %*\r\n`);
  return cmdPath;
}

export async function runGit(args, cwd) {
  const result = await runProcess("git", args, { cwd, shell: false, timeoutMs: 30000 });
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result;
}

