import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { git } from "./git.js";

const MANIFEST_FILES = ["package.json", "README.md", "readme.md", "AGENTS.md"];
const DEFAULT_MAX_TREE_ENTRIES = 200;

export async function collectRepoContext({ repoRoot, goal = "", contextFiles = [], maxBytes = 60000 } = {}) {
  if (!repoRoot) {
    return {
      included: false,
      text: "",
      bytes: 0,
      truncated: false,
      files: [],
      treeTruncated: false
    };
  }

  const files = await listRepoFiles(repoRoot);
  const tree = files.slice(0, DEFAULT_MAX_TREE_ENTRIES);
  const treeTruncated = files.length > tree.length;
  const selectedFiles = selectContextFiles({ files, goal, contextFiles });
  const sections = [
    ["Repository file tree", [...tree, treeTruncated ? `<truncated: ${files.length - tree.length} more entries>` : null].filter(Boolean).join("\n")]
  ];

  for (const file of selectedFiles) {
    const content = await readRepoFile(repoRoot, file);
    if (content !== undefined) {
      sections.push([`File: ${file}`, content]);
    }
  }

  const rawText = sections.map(([title, body]) => `## ${title}\n${body}`).join("\n\n");
  const text = truncateUtf8(rawText, maxBytes);
  return {
    included: true,
    text,
    bytes: Buffer.byteLength(text, "utf8"),
    truncated: text !== rawText,
    files: selectedFiles,
    treeTruncated
  };
}

async function listRepoFiles(repoRoot) {
  const result = await git(["ls-files", "--cached", "--others", "--exclude-standard"], repoRoot);
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

function selectContextFiles({ files, goal, contextFiles }) {
  const selected = new Set();
  for (const file of MANIFEST_FILES) {
    if (files.includes(file)) {
      selected.add(file);
    }
  }
  for (const file of contextFiles ?? []) {
    const normalized = normalizeRelativePath(file);
    if (files.includes(normalized)) {
      selected.add(normalized);
    }
  }
  const terms = keywords(goal);
  for (const file of files) {
    const lower = file.toLowerCase();
    if (terms.some((term) => lower.includes(term))) {
      selected.add(file);
    }
  }
  return [...selected];
}

async function readRepoFile(repoRoot, file) {
  const fullPath = path.resolve(repoRoot, file);
  if (!fullPath.startsWith(path.resolve(repoRoot))) {
    return undefined;
  }
  try {
    const info = await stat(fullPath);
    if (!info.isFile() || info.size > 200000) {
      return `<omitted: ${info.size} bytes>`;
    }
    return await readFile(fullPath, "utf8");
  } catch {
    return undefined;
  }
}

function normalizeRelativePath(file) {
  return file.replace(/\\/g, "/").replace(/^\/+/, "");
}

function keywords(goal) {
  return [...new Set(goal.toLowerCase().match(/[a-z0-9_.\/-]{3,}/g) ?? [])].slice(0, 20);
}

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return text;
  }
  const marker = "\n<truncated: repository context exceeded byte limit>\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const target = Math.max(0, maxBytes - markerBytes);
  let output = "";
  let bytes = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > target) {
      break;
    }
    output += char;
    bytes += charBytes;
  }
  return output + marker;
}
