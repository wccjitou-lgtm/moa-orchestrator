export class MoAError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "MoAError";
    this.code = code;
    this.details = details;
  }
}

export function errorPayload(error, fallbackCode = "MOA_ERROR") {
  if (error instanceof MoAError) {
    return {
      code: error.code,
      message: error.message,
      details: error.details ?? {}
    };
  }

  const message = error?.message || String(error);
  return {
    code: classifyMessage(message, fallbackCode),
    message: humanizeMessage(message),
    details: { cause: message }
  };
}

export function toolFailure(error, fallbackCode) {
  return {
    ok: false,
    error: errorPayload(error, fallbackCode)
  };
}

export function workerFailure(code, message, details = {}) {
  return {
    code,
    message,
    details
  };
}

function classifyMessage(message, fallbackCode) {
  if (/HTTP (401|403)|forbidden|unauthorized|invalid.*key/i.test(message)) {
    return "CLAUDE_AUTH";
  }
  if (/fetch failed|ENOTFOUND|ECONNREFUSED|ETIMEDOUT|baseUrl/i.test(message)) {
    return "CLAUDE_CONNECTION";
  }
  if (/timed out/i.test(message)) {
    return "WORKER_TIMEOUT";
  }
  if (/git .*failed|worktree/i.test(message)) {
    return "GIT_WORKTREE";
  }
  if (/patch|conflict|hunk/i.test(message)) {
    return "PATCH_CONFLICT";
  }
  if (/must be|is required|not allowed|Unknown tool/i.test(message)) {
    return "INVALID_INPUT";
  }
  return fallbackCode;
}

function humanizeMessage(message) {
  return message.replace(/\s+/g, " ").trim();
}
