import { spawn } from "node:child_process";
import path from "node:path";

const activeChildren = new Map();

export function runProcess(command, args = [], options = {}) {
  const {
    cwd,
    env,
    input,
    timeoutMs = 30000,
    shell = false,
    maxBuffer = 10 * 1024 * 1024
  } = options;

  const spawnCommand = shell && args.length > 0 ? buildShellCommand(command, args) : command;
  const spawnArgs = shell && args.length > 0 ? [] : args;

  return new Promise((resolve, reject) => {
    const child = spawn(spawnCommand, spawnArgs, {
      cwd,
      env,
      shell,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"]
    });
    if (child.pid) {
      activeChildren.set(child.pid, { child, cwd });
    }
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let forceResolveTimer;

    const finish = (result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceResolveTimer);
      if (child.pid) {
        activeChildren.delete(child.pid);
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
      forceResolveTimer = setTimeout(() => {
        finish({ exitCode: null, signal: "SIGKILL", stdout, stderr, timedOut });
      }, 5000);
    }, timeoutMs);

    child.on("error", (error) => {
      if (timedOut) {
        finish({ exitCode: null, signal: "ERROR", stdout, stderr: stderr || error.message, timedOut });
      } else {
        clearTimeout(timer);
        reject(error);
      }
    });

    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      if (stdout.length > maxBuffer) {
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > maxBuffer) {
        child.kill("SIGTERM");
      }
    });

    child.on("close", (exitCode, signal) => {
      finish({ exitCode, signal, stdout, stderr, timedOut });
    });

    if (input !== undefined) {
      child.stdin.end(input);
    } else {
      child.stdin.end();
    }
  });
}

export function terminateChildrenForPath(rootPath) {
  let killed = 0;
  for (const { child, cwd } of activeChildren.values()) {
    if (cwd && isInside(rootPath, cwd)) {
      terminateProcessTree(child);
      killed += 1;
    }
  }
  return killed;
}

function terminateProcessTree(child) {
  if (process.platform === "win32" && child.pid) {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore"
    });
    killer.on("error", () => {
      child.kill("SIGTERM");
    });
    return;
  }
  child.kill("SIGTERM");
}

function isInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function buildShellCommand(command, args) {
  return [command, ...args].map(quoteShellToken).join(" ");
}

function quoteShellToken(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:=@-]+$/.test(text)) {
    return text;
  }
  return `"${text.replaceAll('"', '\\"')}"`;
}
