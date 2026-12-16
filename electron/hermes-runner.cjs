// KetCode V5 — Hermes CLI stream-json adapter.
// Spawns `hermes chat -q ... --format stream-json` against the configured OpenAI-compatible
// endpoint (OmniRoute / freellmapi / local llama.cpp) and translates NDJSON events into
// KetCode's native emit({ stage, note, token, tool, plan }) + toolReceipt contract.
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const path = require("node:path");
const fs = require("node:fs");

function resolveHermesBin(customBin) {
  if (customBin) return customBin;
  if (process.env.KETCODE_HERMES_BIN) return process.env.KETCODE_HERMES_BIN;
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const winBin = path.join(process.env.LOCALAPPDATA, "hermes", "bin", "hermes.exe");
    if (fs.existsSync(winBin)) return winBin;
  }
  return "hermes";
}

function normalizeBaseUrl(rawUrl) {
  const s = String(rawUrl || "").trim().replace(/\/+$/, "");
  if (!s) return "";
  return s.replace(/\/chat\/completions$/i, "");
}

function summarizeToolTarget(name, input) {
  if (!input || typeof input !== "object") return "";
  return String(
    input.path || input.file_path || input.command || input.cmd || input.pattern || input.query || ""
  ).slice(0, 120);
}

function extractModifiedFiles(toolResults) {
  const files = new Set();
  for (const tr of toolResults) {
    if (!tr || !tr.ok) continue;
    const raw = String(tr.output || "");
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed.files_modified)) {
        for (const f of parsed.files_modified) if (f) files.add(String(f));
      } else if (parsed.resolved_path && /^(patch|write_file|edit_file)$/i.test(tr.name)) {
        files.add(String(parsed.resolved_path));
      }
    } catch {
      if (/^(patch|write_file|edit_file)$/i.test(tr.name) && tr.args?.target) {
        files.add(String(tr.args.target));
      }
    }
  }
  return [...files];
}

async function runHermesTask({
  prompt,
  projectDir,
  entry,
  emit = () => {},
  signal,
  maxTurns = 15,
  stallMs = 45000,
  resumeSessionId,
  hermesBin,
  spawnFn = spawn,
}) {
  const bin = resolveHermesBin(hermesBin);
  const baseUrl = normalizeBaseUrl(entry?.url);
  const model = String(entry?.model || "").trim();
  const apiKey = String(entry?.apiKey || "not-needed").trim() || "not-needed";

  if (!baseUrl || !model) {
    return { ok: false, spawnFailed: false, error: "Hermes coder entry is missing url or model." };
  }

  const args = [
    "chat",
    "-q", String(prompt || "") + "\n\n[System rules: Execute file reads, edits, and commands directly in this session. Do NOT call delegate_task. For JS/TS tests, run targeted `npx vitest run <specific-test-file>` instead of full `npm test`.]",
    "--provider", "custom",
    "--base-url", baseUrl,
    "--api-key", apiKey,
    "-m", model,
    "--format", "stream-json",
    "--yolo",
    "--max-turns", String(Math.max(1, Number(maxTurns) || 15)),
    "--ignore-user-config",
    ...(resumeSessionId ? ["--resume", String(resumeSessionId)] : []),
  ];

  const env = {
    ...process.env,
    PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1",
    OPENAI_MAX_RETRIES: "0",
    OPENAI_TIMEOUT: String(Math.max(15, Math.round(stallMs / 1000))),
  };

  emit({ stage: "Coding", note: `Hermes (${entry?.name || model})` });

  return await new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(bin, args, {
        cwd: projectDir || process.cwd(),
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({ ok: false, spawnFailed: true, error: `Failed to spawn Hermes: ${err.message}` });
      return;
    }

    const pendingTools = new Map();
    const toolResults = [];
    const stderrLines = [];
    let streamedText = "";
    let resultEvent = null;
    let sessionId = "";
    let settled = false;
    let stallTimer = null;

    const cleanup = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (signal && onAbort) signal.removeEventListener("abort", onAbort);
    };

    const killChild = () => {
      try {
        if (process.platform === "win32" && child.pid) {
          spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
        } else {
          child.kill("SIGKILL");
        }
      } catch { /* ignore */ }
    };

    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallMs > 0) {
        stallTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          killChild();
          cleanup();
          resolve({
            ok: false,
            spawnFailed: false,
            error: `Hermes stalled for ${Math.round(stallMs / 1000)}s without output.`,
            toolResults,
            modifiedFiles: extractModifiedFiles(toolResults),
          });
        }, stallMs);
      }
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      killChild();
      cleanup();
      resolve({
        ok: false,
        stopped: true,
        text: streamedText || "Stopped.",
        toolResults,
        modifiedFiles: extractModifiedFiles(toolResults),
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    armStallTimer();

    const rlOut = readline.createInterface({ input: child.stdout });
    rlOut.on("line", (rawLine) => {
      armStallTimer();
      const line = String(rawLine || "").trim();
      if (!line) return;
      if (!line.startsWith("{")) {
        const m = line.match(/^session_id:\s*(\S+)/i);
        if (m) sessionId = m[1];
        return;
      }
      let ev;
      try {
        ev = JSON.parse(line);
      } catch {
        return;
      }

      if (ev.type === "system" && ev.session_id) {
        sessionId = String(ev.session_id);
        return;
      }

      if (ev.type === "tool_use") {
        const id = String(ev.tool_call_id || `tool_${pendingTools.size + 1}`);
        const name = String(ev.name || "tool");
        const target = summarizeToolTarget(name, ev.input);
        pendingTools.set(id, { id, name, input: ev.input || {}, target, startedAt: Date.now() });
        emit({
          stage: "Running tool",
          note: target ? `${name}: ${target}` : name,
          tool: { id, name, state: "running", target },
        });
        return;
      }

      if (ev.type === "tool_result") {
        const id = String(ev.tool_call_id || "");
        const prev = pendingTools.get(id) || { id, name: String(ev.name || "tool"), input: {}, target: "" };
        pendingTools.delete(id);
        const ok = !ev.is_error;
        const output = typeof ev.output === "string" ? ev.output : JSON.stringify(ev.output ?? "");
        const record = {
          name: prev.name,
          args: { ...prev.input, ...(prev.target ? { target: prev.target } : {}) },
          ok,
          output,
          durationMs: Number(ev.duration_ms) || 0,
        };
        toolResults.push(record);
        emit({
          tool: { id: prev.id, name: prev.name, state: ok ? "done" : "error", target: prev.target },
        });
        return;
      }

      if (ev.type === "text" && typeof ev.text === "string" && ev.text.length > 0) {
        streamedText += ev.text;
        emit({ token: ev.text });
        return;
      }

      if (ev.type === "result") {
        resultEvent = ev;
        if (ev.session_id) sessionId = String(ev.session_id);
      }
    });

    const rlErr = readline.createInterface({ input: child.stderr });
    rlErr.on("line", (rawErr) => {
      armStallTimer();
      const line = String(rawErr || "").trim();
      if (!line) return;
      const m = line.match(/^Session:\s*(\S+)/i);
      if (m) {
        sessionId = m[1];
        return;
      }
      stderrLines.push(line);
      if (stderrLines.length > 20) stderrLines.shift();
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        ok: false,
        spawnFailed: err.code === "ENOENT",
        error: `Hermes process error: ${err.message}`,
        toolResults,
        modifiedFiles: extractModifiedFiles(toolResults),
      });
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      const exitCode = resultEvent && typeof resultEvent.exit_code === "number"
        ? resultEvent.exit_code
        : (typeof code === "number" ? code : 1);
      const finalText = String((resultEvent && resultEvent.text) || streamedText || "").trim();
      const modifiedFiles = extractModifiedFiles(toolResults);

      if (exitCode !== 0 || (resultEvent && resultEvent.error)) {
        const errMsg = String(
          (resultEvent && resultEvent.error) ||
          stderrLines.slice(-3).join(" | ") ||
          `Hermes exited with code ${exitCode}`
        );
        resolve({
          ok: false,
          spawnFailed: false,
          exitCode,
          sessionId,
          error: errMsg,
          text: finalText,
          tokens: resultEvent?.tokens || null,
          durationMs: resultEvent?.duration_ms || 0,
          toolResults,
          modifiedFiles,
        });
        return;
      }

      resolve({
        ok: true,
        exitCode: 0,
        sessionId,
        text: finalText || "Done.",
        tokens: resultEvent?.tokens || null,
        durationMs: resultEvent?.duration_ms || 0,
        toolResults,
        modifiedFiles,
      });
    });
  });
}

module.exports = {
  runHermesTask,
  resolveHermesBin,
  normalizeBaseUrl,
  extractModifiedFiles,
};
