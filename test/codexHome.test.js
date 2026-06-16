import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { prepareIsolatedCodexHome } from "../src/codexHome.js";
import { makeTempDir } from "./helpers.js";

test("prepareIsolatedCodexHome copies auth and config but not global skills", async () => {
  const repoRoot = await makeTempDir("moarepo-");
  const sourceHome = await makeTempDir("moasourcehome-");
  await writeFile(path.join(sourceHome, "config.toml"), "model = \"gpt-5.5\"\n");
  await writeFile(path.join(sourceHome, "auth.json"), "{\"mode\":\"test\"}\n");
  await mkdir(path.join(sourceHome, "skills", "broken"), { recursive: true });
  await writeFile(path.join(sourceHome, "skills", "broken", "SKILL.md"), "not frontmatter\n");

  const result = await prepareIsolatedCodexHome({ repoRoot, sourceHome });

  assert.equal(result.rebuilt, true);
  assert.equal(await readFile(path.join(result.isoHome, "config.toml"), "utf8"), "model = \"gpt-5.5\"\n");
  assert.equal(await readFile(path.join(result.isoHome, "auth.json"), "utf8"), "{\"mode\":\"test\"}\n");
  await assert.rejects(() => readFile(path.join(result.isoHome, "skills", "broken", "SKILL.md"), "utf8"));
});

test("prepareIsolatedCodexHome writes a worker-safe config without MCP or plugin sections", async () => {
  const repoRoot = await makeTempDir("moarepo-");
  const sourceHome = await makeTempDir("moasourcehome-");
  await writeFile(
    path.join(sourceHome, "config.toml"),
    [
      "model_provider = \"custom\"",
      "model = \"gpt-5.5\"",
      "[plugins]",
      "[mcp_servers.node_repl]",
      "command = \"node_repl\"",
      "[model_providers]",
      "[model_providers.custom]",
      "name = \"custom\"",
      "wire_api = \"responses\"",
      "requires_openai_auth = true",
      "base_url = \"http://example.test/v1\"",
      ""
    ].join("\n")
  );
  await writeFile(path.join(sourceHome, "auth.json"), "{\"mode\":\"test\"}\n");

  const result = await prepareIsolatedCodexHome({ repoRoot, sourceHome });
  const config = await readFile(path.join(result.isoHome, "config.toml"), "utf8");

  assert.match(config, /model_provider = "custom"/);
  assert.match(config, /\[model_providers\.custom\]/);
  assert.doesNotMatch(config, /\[plugins\]/);
  assert.doesNotMatch(config, /\[mcp_servers\.node_repl\]/);
});

test("prepareIsolatedCodexHome rewrites runtime-mutated config on every call", async () => {
  const repoRoot = await makeTempDir("moarepo-");
  const sourceHome = await makeTempDir("moasourcehome-");
  await writeFile(path.join(sourceHome, "config.toml"), "model = \"gpt-5.5\"\n");
  await writeFile(path.join(sourceHome, "auth.json"), "{\"mode\":\"test\"}\n");

  const first = await prepareIsolatedCodexHome({ repoRoot, sourceHome });
  await writeFile(
    path.join(first.isoHome, "config.toml"),
    "model = \"gpt-5.5\"\n[projects.'c:\\\\tmp\\\\repo']\ntrust_level = \"trusted\"\n"
  );

  const second = await prepareIsolatedCodexHome({ repoRoot, sourceHome });
  const config = await readFile(path.join(second.isoHome, "config.toml"), "utf8");

  assert.equal(config, "model = \"gpt-5.5\"\n");
  assert.equal(second.rebuilt, false);
});
