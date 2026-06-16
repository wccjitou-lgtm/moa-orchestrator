import test from "node:test";
import assert from "node:assert/strict";

import { MoAError, errorPayload, toolFailure, workerFailure } from "../src/errors.js";

test("errorPayload classifies Claude auth failures without stack traces", () => {
  const payload = errorPayload(new Error("Anthropic API failed with HTTP 403: Request not allowed"));

  assert.equal(payload.code, "CLAUDE_AUTH");
  assert.match(payload.message, /HTTP 403/);
  assert.equal("stack" in payload, false);
});

test("errorPayload classifies Claude connection failures", () => {
  const payload = errorPayload(new Error("fetch failed: getaddrinfo ENOTFOUND relay.example.test"));

  assert.equal(payload.code, "CLAUDE_CONNECTION");
  assert.match(payload.details.cause, /ENOTFOUND/);
});

test("toolFailure and workerFailure return controller-readable structures", () => {
  const tool = toolFailure(new MoAError("INVALID_INPUT", "moa.plan.scope must be one of: project, node"));
  const worker = workerFailure("WORKER_TIMEOUT", "Codex worker timed out", { timeoutMs: 10 });

  assert.equal(tool.ok, false);
  assert.equal(tool.error.code, "INVALID_INPUT");
  assert.equal(worker.code, "WORKER_TIMEOUT");
  assert.deepEqual(worker.details, { timeoutMs: 10 });
});
