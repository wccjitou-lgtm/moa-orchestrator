import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { applyPatchTool } from "../src/git.js";
import { makeGitRepo, makeTempDir, runGit } from "./helpers.js";

test("applyPatchTool previews when confirm is false and applies when confirm is true", async () => {
  const repoRoot = await makeGitRepo();
  const original = await readFile(path.join(repoRoot, "README.md"), "utf8");
  await writeFile(path.join(repoRoot, "README.md"), "# Test Repo\n\nApplied change\n");
  const diff = await runGit(["diff", "--binary"], repoRoot);
  const patchDir = await makeTempDir("moaapply-");
  const patchRef = path.join(patchDir, "readme.patch");
  await writeFile(patchRef, diff.stdout);
  await runGit(["checkout", "."], repoRoot);

  const preview = await applyPatchTool({ repoRoot, patchRef, confirm: false });
  assert.equal(preview.ok, true);
  assert.equal(preview.applied, false);
  assert.equal(normalizeNewlines(await readFile(path.join(repoRoot, "README.md"), "utf8")), normalizeNewlines(original));

  const applied = await applyPatchTool({ repoRoot, patchRef, confirm: true });
  assert.equal(applied.ok, true);
  assert.equal(applied.applied, true);
  assert.match(await readFile(path.join(repoRoot, "README.md"), "utf8"), /Applied change/);

  await runGit(["checkout", "."], repoRoot);
  const status = await runGit(["status", "--short"], repoRoot);
  assert.equal(status.stdout.trim(), "");
});

test("applyPatchTool can preview and apply selected patches from a run archive", async () => {
  const repoRoot = await makeGitRepo();
  await writeFile(path.join(repoRoot, "one.txt"), "one\n");
  await writeFile(path.join(repoRoot, "two.txt"), "two\n");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "Add files"], repoRoot);

  await writeFile(path.join(repoRoot, "one.txt"), "ONE\n");
  const oneDiff = (await runGit(["diff", "--binary"], repoRoot)).stdout;
  await runGit(["checkout", "."], repoRoot);
  await writeFile(path.join(repoRoot, "two.txt"), "TWO\n");
  const twoDiff = (await runGit(["diff", "--binary"], repoRoot)).stdout;
  await runGit(["checkout", "."], repoRoot);

  const runsDir = await makeTempDir("moaapplyruns-");
  const runDir = path.join(runsDir, "run-test");
  await mkdir(runDir, { recursive: true });
  const onePatch = path.join(runDir, "one.diff");
  const twoPatch = path.join(runDir, "two.diff");
  await writeFile(onePatch, oneDiff);
  await writeFile(twoPatch, twoDiff);
  await writeFile(
    path.join(runDir, "manifest.json"),
    JSON.stringify({
      runId: "run-test",
      nodes: {
        one: { status: "ok", patchRef: onePatch },
        two: { status: "ok", patchRef: twoPatch }
      }
    })
  );

  const preview = await applyPatchTool({ repoRoot, runId: "run-test", nodes: ["one"], confirm: false, runsDir });
  assert.equal(preview.ok, true);
  assert.equal(preview.results.length, 1);
  assert.equal((await runGit(["status", "--short"], repoRoot)).stdout.trim(), "");

  const applied = await applyPatchTool({ repoRoot, runId: "run-test", nodes: ["one"], confirm: true, runsDir });
  assert.equal(applied.ok, true);
  assert.match(await readFile(path.join(repoRoot, "one.txt"), "utf8"), /ONE/);
  assert.match(await readFile(path.join(repoRoot, "two.txt"), "utf8"), /^two/);
});

test("applyPatchTool reports overlapping patch conflicts from a run archive", async () => {
  const repoRoot = await makeGitRepo();
  await writeFile(path.join(repoRoot, "shared.txt"), "base\n");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "Add shared file"], repoRoot);

  await writeFile(path.join(repoRoot, "shared.txt"), "first\n");
  const firstDiff = (await runGit(["diff", "--binary"], repoRoot)).stdout;
  await runGit(["checkout", "."], repoRoot);
  await writeFile(path.join(repoRoot, "shared.txt"), "second\n");
  const secondDiff = (await runGit(["diff", "--binary"], repoRoot)).stdout;
  await runGit(["checkout", "."], repoRoot);

  const runsDir = await makeTempDir("moaconflictruns-");
  const runDir = path.join(runsDir, "run-conflict");
  await mkdir(runDir, { recursive: true });
  const firstPatch = path.join(runDir, "first.diff");
  const secondPatch = path.join(runDir, "second.diff");
  await writeFile(firstPatch, firstDiff);
  await writeFile(secondPatch, secondDiff);
  await writeFile(
    path.join(runDir, "manifest.json"),
    JSON.stringify({
      runId: "run-conflict",
      nodes: {
        first: { status: "ok", patchRef: firstPatch },
        second: { status: "ok", patchRef: secondPatch }
      }
    })
  );

  const result = await applyPatchTool({ repoRoot, runId: "run-conflict", confirm: true, runsDir });

  assert.equal(result.ok, false);
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[1].ok, false);
  assert.ok(result.results[1].conflictHunks.length > 0);
  assert.deepEqual(result.results[1].conflictFiles, ["shared.txt"]);
});

test("applyPatchTool previews run archive conflicts by simulating patch order without touching the repo", async () => {
  const repoRoot = await makeGitRepo();
  await writeFile(path.join(repoRoot, "shared.txt"), "base\n");
  await runGit(["add", "-A"], repoRoot);
  await runGit(["commit", "-m", "Add shared file"], repoRoot);

  await writeFile(path.join(repoRoot, "shared.txt"), "first\n");
  const firstDiff = (await runGit(["diff", "--binary"], repoRoot)).stdout;
  await runGit(["checkout", "."], repoRoot);
  await writeFile(path.join(repoRoot, "shared.txt"), "second\n");
  const secondDiff = (await runGit(["diff", "--binary"], repoRoot)).stdout;
  await runGit(["checkout", "."], repoRoot);

  const runsDir = await makeTempDir("moaconflictpreview-");
  const runDir = path.join(runsDir, "run-conflict-preview");
  await mkdir(runDir, { recursive: true });
  const firstPatch = path.join(runDir, "first.diff");
  const secondPatch = path.join(runDir, "second.diff");
  await writeFile(firstPatch, firstDiff);
  await writeFile(secondPatch, secondDiff);
  await writeFile(
    path.join(runDir, "manifest.json"),
    JSON.stringify({
      runId: "run-conflict-preview",
      nodes: {
        first: { status: "ok", patchRef: firstPatch },
        second: { status: "ok", patchRef: secondPatch }
      }
    })
  );

  const result = await applyPatchTool({ repoRoot, runId: "run-conflict-preview", confirm: false, runsDir });

  assert.equal(result.ok, false);
  assert.equal(result.previewOnly, true);
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[0].applied, false);
  assert.equal(result.results[1].ok, false);
  assert.deepEqual(result.results[1].conflictFiles, ["shared.txt"]);
  assert.equal(normalizeNewlines(await readFile(path.join(repoRoot, "shared.txt"), "utf8")), "base\n");
  assert.equal((await runGit(["status", "--short"], repoRoot)).stdout.trim(), "");
});

test("applyPatchTool returns and executes an exact rollback plan without deleting unrelated untracked files", async () => {
  const repoRoot = await makeGitRepo();
  await writeFile(path.join(repoRoot, "README.md"), "# Test Repo\n");
  await writeFile(path.join(repoRoot, "unrelated.tmp"), "do not delete\n");
  await writeFile(path.join(repoRoot, "README.md"), "# Test Repo\n\nchanged\n");
  await writeFile(path.join(repoRoot, "added.txt"), "new file\n");
  await runGit(["add", "-N", "added.txt"], repoRoot);
  const diff = await runGit(["diff", "--binary"], repoRoot);
  const patchDir = await makeTempDir("moarollback-");
  const patchRef = path.join(patchDir, "change.patch");
  await writeFile(patchRef, diff.stdout);
  await runGit(["reset"], repoRoot);
  await runGit(["checkout", "--", "README.md"], repoRoot);
  await rmFile(path.join(repoRoot, "added.txt"));

  const applied = await applyPatchTool({ repoRoot, patchRef, confirm: true, rollbackDir: patchDir });
  assert.equal(applied.ok, true);
  assert.ok(applied.rollbackRef);
  assert.match(await readFile(path.join(repoRoot, "README.md"), "utf8"), /changed/);
  assert.equal(normalizeNewlines(await readFile(path.join(repoRoot, "added.txt"), "utf8")), "new file\n");
  assert.equal(await readFile(path.join(repoRoot, "unrelated.tmp"), "utf8"), "do not delete\n");

  const rolledBack = await applyPatchTool({ repoRoot, rollbackRef: applied.rollbackRef, confirm: true });
  assert.equal(rolledBack.ok, true);
  assert.equal(normalizeNewlines(await readFile(path.join(repoRoot, "README.md"), "utf8")), "# Test Repo\n");
  await assert.rejects(() => access(path.join(repoRoot, "added.txt")));
  assert.equal(await readFile(path.join(repoRoot, "unrelated.tmp"), "utf8"), "do not delete\n");
});

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, "\n");
}

async function rmFile(file) {
  try {
    await import("node:fs/promises").then(({ rm }) => rm(file, { force: true }));
  } catch {
    // Ignore cleanup races in temporary repos.
  }
}
