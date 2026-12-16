// KetCode V5 — MCP (Model Context Protocol) stdio client. Clean-room implementation of the
// documented protocol: newline-delimited JSON-RPC 2.0 over the child's stdin/stdout.
// Used by plugins (.mcp.json) to expose external tools to Ket.
const { spawn } = require("node:child_process");

class McpClient {
  constructor({ name, command, args = [], env = {}, cwd, timeoutMs = 60000, spawnFn = spawn } = {}) {
    this.name = name ?? "mcp";
    this.command = command;
    this.args = args;
    this.env = env;
    this.cwd = cwd;
    this.timeoutMs = timeoutMs;
    this.spawnFn = spawnFn;
    this.child = null;
    this.nextId = 1;
    this.pending = new Map();   // id -> {resolve, reject, timer}
    this.tools = [];
    this.logs = "";
    this.buffer = "";
    this.exited = false;
    this.exitWaiters = [];
    this.listeners = { exit: [], error: [] };
  }
  on(evt, fn) { this.listeners[evt]?.push(fn); return () => { const a = this.listeners[evt] ?? []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }; }
  emit(evt, ...args) { for (const fn of this.listeners[evt] ?? []) { try { fn(...args); } catch { /* listener errors must not crash */ } } }

  send(obj) {
    if (!this.child?.stdin?.writable) throw new Error(`${this.name}: server is not running`);
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }
  request(method, params, timeoutMs = this.timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.name}: ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      try { this.send({ jsonrpc: "2.0", id, method, params }); }
      catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e); }
    });
  }

  async start() {
    if (this.child) return;
    await new Promise((resolve, reject) => {
      let settled = false;
      let child;
      try {
        child = this.spawnFn(this.command, this.args, {
          cwd: this.cwd ?? undefined,
          env: { ...process.env, ...this.env },
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (e) { reject(new Error(`${this.name}: spawn failed: ${e.message}`)); return; }
      this.child = child;
      child.on("error", (e) => {
        if (!settled) { settled = true; reject(new Error(`${this.name}: ${e.message} (command: ${this.command})`)); }
        else this.emit("error", e);
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => this.handleData(chunk));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => { this.logs = (this.logs + chunk).slice(-4096); });
      child.on("exit", (code, signal) => {
        this.exited = true;
        for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(new Error(`${this.name}: server exited (code ${code ?? "?"}${signal ? `, signal ${signal}` : ""}) during ${p.method}`)); }
        this.pending.clear();
        this.emit("exit", code, signal);
        for (const w of this.exitWaiters) w();
      });
      // spawn errors surface as 'error' with no pid; give it a moment, then verify
      const started = Date.now();
      const check = () => {
        if (settled) return;
        if (child.pid) { settled = true; resolve(); return; }
        if (Date.now() - started > 5000) { settled = true; reject(new Error(`${this.name}: server did not start (command: ${this.command})`)); return; }
        setTimeout(check, 50);
      };
      check();
    });
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "ketcode", version: "5.0.0" },
    });
    try { this.send({ jsonrpc: "2.0", method: "notifications/initialized" }); } catch { /* server may not care */ }
  }

  handleData(chunk) {
    this.buffer += chunk;
    let idx;
    while ((idx = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; } // banners / partial lines are ignored
      if (msg.id != null && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(`${this.name}: ${msg.error.message ?? JSON.stringify(msg.error)}`));
        else p.resolve(msg.result);
      }
      // notifications (progress, logs) are ignored for now
    }
  }

  async listTools() {
    const out = [];
    let cursor;
    do {
      const res = await this.request("tools/list", cursor ? { cursor } : {});
      for (const t of res?.tools ?? []) out.push({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema ?? { type: "object", properties: {} }, annotations: t.annotations });
      cursor = res?.nextCursor;
    } while (cursor);
    this.tools = out;
    return out;
  }

  async callTool(name, args, timeoutMs = this.timeoutMs) {
    const res = await this.request("tools/call", { name, arguments: args ?? {} }, timeoutMs);
    return { content: res?.content ?? [], isError: res?.isError === true };
  }

  /** Text of a tools/call result (MCP content parts). */
  static textOf(result) {
    return (result.content ?? []).map((c) => (c.type === "text" ? c.text : JSON.stringify(c))).join("\n");
  }

  stop() {
    const child = this.child;
    if (!child || this.exited) { this.child = null; return Promise.resolve(); }
    const done = new Promise((resolve) => { this.exitWaiters.push(resolve); });
    try { child.stdin.end(); } catch { /* already closed */ }
    const force = setTimeout(() => {
      if (this.exited) return;
      try {
        if (process.platform === "win32") { spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }); }
        else child.kill("SIGKILL");
      } catch { /* already gone */ }
    }, 1500);
    return done.then(() => { clearTimeout(force); this.child = null; });
  }
}

module.exports = { McpClient };
