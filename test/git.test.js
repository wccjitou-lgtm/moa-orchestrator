import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { isAsciiPath, makeAsciiTempDir } from "../src/git.js";
import { makeTempDir } from "./helpers.js";

test("makeAsciiTempDir falls back to an ASCII root when the preferred temp root has CJK characters", async () => {
  const root = await makeTempDir("moa中文-temp-");
  const cjkTempRoot = path.join(root, "临时 目录");
  await mkdir(cjkTempRoot, { recursive: true });

  const tempDir = await makeAsciiTempDir("moawt-", { preferredRoot: cjkTempRoot });

  assert.equal(isAsciiPath(tempDir), true);
  assert.doesNotMatch(tempDir, /临时|目录|中文/);
  assert.match(path.basename(tempDir), /^moawt-/);
});
