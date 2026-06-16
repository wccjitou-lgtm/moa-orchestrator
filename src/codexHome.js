import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const FILES_TO_COPY = ["config.toml", "auth.json"];

export async function prepareIsolatedCodexHome({ repoRoot, sourceHome = defaultCodexHome(), isoHome }) {
  if (!repoRoot && !isoHome) {
    throw new Error("prepareIsolatedCodexHome requires repoRoot or isoHome");
  }
  const resolvedIsoHome = isoHome ?? path.join(repoRoot, ".moa", "codex-home");
  const desiredManifest = await buildManifest(sourceHome);
  const currentManifest = await readManifest(resolvedIsoHome);
  const rebuilt = JSON.stringify(currentManifest) !== JSON.stringify(desiredManifest);

  if (rebuilt) {
    await mkdir(resolvedIsoHome, { recursive: true });
    await Promise.all(["skills", "plugins", ".tmp", "tmp"].map((dir) => rmBestEffort(path.join(resolvedIsoHome, dir))));
    for (const file of FILES_TO_COPY) {
      if (desiredManifest.files[file]?.exists) {
        if (file !== "config.toml") {
          await copyFile(path.join(sourceHome, file), path.join(resolvedIsoHome, file));
        }
      }
    }
    await writeFile(path.join(resolvedIsoHome, "moa-manifest.json"), JSON.stringify(desiredManifest, null, 2), "utf8");
  }
  if (desiredManifest.files["config.toml"]?.exists) {
    await writeWorkerConfig(path.join(sourceHome, "config.toml"), path.join(resolvedIsoHome, "config.toml"));
  }

  return {
    isoHome: resolvedIsoHome,
    sourceHome,
    rebuilt,
    copied: FILES_TO_COPY.filter((file) => desiredManifest.files[file]?.exists)
  };
}

async function rmBestEffort(target) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    try {
      await rm(target, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

export async function writeWorkerConfig(sourcePath, targetPath) {
  const source = await readFile(sourcePath, "utf8");
  await writeFile(targetPath, sanitizeCodexConfig(source), "utf8");
}

export function sanitizeCodexConfig(source) {
  const allowedTopLevelKeys = new Set([
    "model_provider",
    "model",
    "model_context_window",
    "model_auto_compact_token_limit",
    "model_reasoning_effort",
    "disable_response_storage"
  ]);
  const lines = source.split(/\r?\n/);
  const output = [];
  let currentSection = null;

  for (const line of lines) {
    const trimmed = line.trim();
    const section = trimmed.match(/^\[([^\]]+)\]$/)?.[1];
    if (section) {
      currentSection = section;
      if (section === "model_providers" || section.startsWith("model_providers.")) {
        output.push(line);
      }
      continue;
    }

    if (!currentSection) {
      const key = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=/)?.[1];
      if (!trimmed || trimmed.startsWith("#") || allowedTopLevelKeys.has(key)) {
        output.push(line);
      }
      continue;
    }

    if (currentSection === "model_providers" || currentSection.startsWith("model_providers.")) {
      output.push(line);
    }
  }

  return `${output.join("\n").trim()}\n`;
}

function defaultCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

async function buildManifest(sourceHome) {
  const files = {};
  for (const file of FILES_TO_COPY) {
    const source = path.join(sourceHome, file);
    try {
      const info = await stat(source);
      files[file] = {
        exists: true,
        size: info.size,
        mtimeMs: info.mtimeMs
      };
    } catch {
      files[file] = { exists: false };
    }
  }
  return {
    version: 2,
    sourceHome,
    files
  };
}

async function readManifest(isoHome) {
  try {
    return JSON.parse(await readFile(path.join(isoHome, "moa-manifest.json"), "utf8"));
  } catch {
    return null;
  }
}
