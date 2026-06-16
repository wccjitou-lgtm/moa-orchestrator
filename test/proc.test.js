import test from "node:test";
import assert from "node:assert/strict";

import { runProcess } from "../src/proc.js";

test("runProcess times out shell child process trees on Windows", async () => {
  const started = Date.now();
  const result = await runProcess(
    process.execPath,
    ["-e", "setTimeout(() => {}, 60000)"],
    { shell: true, timeoutMs: 500 }
  );

  assert.equal(result.timedOut, true);
  assert.equal(Date.now() - started < 10000, true);
});

