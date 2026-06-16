import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema, ListToolsResultSchema } from "@modelcontextprotocol/sdk/types.js";

test("stdio MCP server exposes and calls moa.health", async () => {
  const client = new Client({ name: "moa-test-client", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "src", "server.js")],
    cwd: process.cwd(),
    stderr: "pipe"
  });

  try {
    await client.connect(transport);
    const tools = await client.request({ method: "tools/list", params: {} }, ListToolsResultSchema);
    assert.equal(tools.tools.some((tool) => tool.name === "moa.health"), true);

    const result = await client.request(
      { method: "tools/call", params: { name: "moa.health", arguments: {} } },
      CallToolResultSchema
    );
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.dependencies.node.ok, true);
    assert.equal(payload.dependencies.git.ok, true);
    assert.equal(payload.dependencies.codex.ok, true);
  } finally {
    await transport.close();
  }
});

test("stdio MCP server returns structured tool errors without stack traces", async () => {
  const client = new Client({ name: "moa-test-client", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(process.cwd(), "src", "server.js")],
    cwd: process.cwd(),
    stderr: "pipe"
  });

  try {
    await client.connect(transport);
    const result = await client.request(
      { method: "tools/call", params: { name: "moa.plan", arguments: { goal: "bad", scope: "bad-scope" } } },
      CallToolResultSchema
    );
    const payload = JSON.parse(result.content[0].text);

    assert.equal(result.isError, true);
    assert.equal(payload.ok, false);
    assert.equal(payload.error.code, "INVALID_INPUT");
    assert.match(payload.error.message, /moa\.plan\.scope/);
    assert.equal("stack" in payload.error, false);
  } finally {
    await transport.close();
  }
});
