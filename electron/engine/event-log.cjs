"use strict";

/**
 * Engine event log: JSON lines in %APPDATA%\KetCode\events.log (or an injected path).
 * - One line: { ts, event, sessionId, turnId, ...fields }
 * - Rotates at 5 MB, keeping one old file (events.log.1).
 * - Redacts API keys, auth headers, and secrets in strings/URLs.
 * - Drops prompts, replies, file contents, and tool arguments.
 * - Async ordered writes; every error is caught so logging never blocks or crashes a turn.
 */
const fs = require("node:fs");
const fsp = fs.promises;
const os = require("node:os");
const path = require("node:path");

const FILE_NAME = "events.log";
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_STRING = 1000;
const OMIT = Symbol("omit");

const SENSITIVE_KEY_RE =
  /^(?:authorization|proxy-authorization|x-api-key|x-goog-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|cookie|set-cookie|credential|private[_-]?key)$/i;

// Fields that must never reach the log (prompts, replies, file contents, tool arguments, raw bodies).
const DROP_KEY_RE =
  /^(?:prompt|prompts|messages|reply|replies|replyText|text|content|contents|fileContent|fileContents|args|arguments|toolArgs|toolArguments|question|answer|diff|patch|stdout|stderr|output|outputs|body|raw|headers|choices|toolCalls)$/i;

function resolveEventLogPath({ path: explicit, dataDir, env = process.env, appData } = {}) {
  if (explicit) return String(explicit);
  if (dataDir) return path.join(String(dataDir), FILE_NAME);
  const base = appData || (env && env.APPDATA) || path.join(os.homedir(), "AppData", "Roaming");
  return path.join(base, "KetCode", FILE_NAME);
}

function redactString(value, secrets = []) {
  let s = String(value ?? "");
  for (const secret of secrets) {
    const sec = String(secret || "");
    if (sec.length >= 4) s = s.split(sec).join("[redacted]");
  }
  s = s.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/g, "[redacted]");
  s = s.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[redacted]");
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [redacted]");
  // Credentials embedded in a URL: https://user:pass@host
  s = s.replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, "$1[redacted]@");
  // URL query parameters.
  s = s.replace(
    /([?&](?:api[_-]?key|apikey|key|token|access[_-]?token|refresh[_-]?token|secret|password)=)[^&#\s]+/gi,
    "$1[redacted]"
  );
  // Header / key-value shapes: authorization: ..., x-api-key=..., api_key=..., etc.
  s = s.replace(
    /((?:authorization|x-api-key|x-goog-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password)\s*["']?\s*[:=]\s*["']?)(?:Bearer\s+|Basic\s+)?[^\s"'&,;}]+/gi,
    "$1[redacted]"
  );
  if (s.length > MAX_STRING) s = `${s.slice(0, MAX_STRING)}…`;
  return s;
}

function sanitizeValue(value, key, secrets, depth = 0, seen = new Set()) {
  if (key && DROP_KEY_RE.test(key)) return OMIT;
  if (key && SENSITIVE_KEY_RE.test(key)) return "[redacted]";
  if (value == null) return value;
  if (typeof value === "string") return redactString(value, secrets);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message, secrets),
      ...(value.status != null ? { status: value.status } : {}),
    };
  }
  if (depth > 5) return "[truncated]";
  if (typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    let out;
    if (Array.isArray(value)) {
      out = [];
      for (const item of value.slice(0, 50)) {
        const sv = sanitizeValue(item, "", secrets, depth + 1, seen);
        if (sv !== OMIT && sv !== undefined) out.push(sv);
      }
    } else {
      out = {};
      for (const [k, v] of Object.entries(value)) {
        const sv = sanitizeValue(v, k, secrets, depth + 1, seen);
        if (sv !== OMIT) out[k] = sv;
      }
    }
    seen.delete(value);
    return out;
  }
  return redactString(String(value), secrets);
}

function createEventLog(opts = {}) {
  const file = resolveEventLogPath({
    path: opts.path,
    dataDir: opts.dataDir,
    env: opts.env,
    appData: opts.appData,
  });
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : MAX_BYTES;
  const defaultSessionId = opts.sessionId ?? null;
  const defaultTurnId = opts.turnId ?? null;
  const secrets = new Set((Array.isArray(opts.secrets) ? opts.secrets : []).filter(Boolean).map(String));
  let queue = Promise.resolve();

  function addSecrets(list) {
    for (const s of Array.isArray(list) ? list : [list]) {
      if (s && String(s).length >= 4) secrets.add(String(s));
    }
  }

  function writeLine(lineObj) {
    let line;
    try {
      line = `${JSON.stringify(lineObj)}\n`;
    } catch {
      return;
    }
    queue = queue.then(async () => {
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        try {
          const st = await fsp.stat(file);
          if (st.size > 0 && st.size + Buffer.byteLength(line, "utf8") > maxBytes) {
            const backup = `${file}.1`;
            try {
              await fsp.rm(backup, { force: true });
            } catch {
              /* ignore */
            }
            try {
              await fsp.rename(file, backup);
            } catch {
              /* ignore */
            }
          }
        } catch {
          /* file does not exist yet */
        }
        await fsp.appendFile(file, line, "utf8");
      } catch {
        /* unwritable path: never throw, never crash the loop */
      }
    });
  }

  function log(eventType, fields = {}, context = {}) {
    try {
      const rest = fields && typeof fields === "object" ? fields : {};
      const lineObj = {
        ts: new Date().toISOString(),
        event: String(eventType || "event"),
        sessionId: context.sessionId ?? defaultSessionId ?? null,
        turnId: context.turnId ?? defaultTurnId ?? null,
      };
      const secretList = Array.from(secrets);
      for (const [k, v] of Object.entries(rest)) {
        if (k === "sessionId" || k === "turnId" || k === "event" || k === "ts") continue;
        const sv = sanitizeValue(v, k, secretList, 0);
        if (sv !== OMIT) lineObj[k] = sv;
      }
      writeLine(lineObj);
    } catch {
      /* never throw from logging */
    }
  }

  function child(context = {}) {
    return {
      log: (eventType, fields) => log(eventType, fields, context),
      flush: () => flush(),
      addSecrets,
      get path() {
        return file;
      },
      file,
    };
  }

  function flush() {
    return queue.then(
      () => undefined,
      () => undefined
    );
  }

  return {
    log,
    flush,
    child,
    addSecrets,
    path: file,
    file,
  };
}

module.exports = {
  createEventLog,
  resolveEventLogPath,
  redactString,
  MAX_BYTES,
  FILE_NAME,
};
