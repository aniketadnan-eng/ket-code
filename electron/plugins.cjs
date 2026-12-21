// KetCode V5 — plugin loader. Accepts the Claude Code plugin layout (and the identical
// ZCode layout): <pluginsDir>/<plugin>/.claude-plugin/plugin.json (or .zcode-plugin/),
// with skills/, commands/, agents/, hooks/hooks.json, .mcp.json beside it.
// Nothing here executes automatically except hooks the user installed, and those are
// context feeds, not silent mutations. MCP servers start on demand.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, truncate } = require("./util.cjs");

const MANIFEST_DIRS = [".claude-plugin", ".zcode-plugin"];

function parseFrontmatter(text) {
  const m = String(text ?? "").match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  const body = m ? String(text).slice(m[0].length) : String(text ?? "");
  const meta = {};
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const kv = line.match(/^([a-zA-Z_-]+)\s*:\s*(.*)$/);
      if (kv) meta[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return { meta, body };
}

function listDirSafe(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith(".")); }
  catch { return []; }
}

/** Convert a plain Markdown skill into Ket/Claude's supported plugin skill layout. */
function installStandaloneSkill({ pluginDir, skillFile, name } = {}) {
  const source = path.resolve(String(skillFile ?? ""));
  const root = path.resolve(String(pluginDir ?? ""));
  const safeName = String(name ?? path.basename(source, path.extname(source))).replace(/[^a-zA-Z0-9._-]/g, "-").slice(0, 80);
  if (!safeName || safeName === "." || safeName === "..") throw new Error("Invalid skill name");
  const stat = fs.statSync(source);
  if (!stat.isFile() || stat.size <= 0 || stat.size > 200_000) throw new Error("Skill file must be a non-empty Markdown file under 200 KB");
  const destDir = path.join(root, "skills", safeName);
  fs.mkdirSync(destDir, { recursive: true });
  const dest = path.join(destDir, "SKILL.md");
  fs.copyFileSync(source, dest);
  return { name: safeName, path: dest, bytes: stat.size };
}

function loadOne(dir, { id } = {}) {
  const errors = [];
  let manifest = null, manifestDir = null;
  for (const md of MANIFEST_DIRS) {
    const p = path.join(dir, md, "plugin.json");
    const m = readJson(p, null);
    if (m) { manifest = m; manifestDir = path.join(dir, md); break; }
  }
  // Compatibility: a loosely-formed plugin may ship plugin.json at the root instead of inside
  // .claude-plugin/ or .zcode-plugin/.
  if (!manifest) {
    const rootManifest = readJson(path.join(dir, "plugin.json"), null);
    if (rootManifest && typeof rootManifest === "object") manifest = rootManifest;
  }
  // Compatibility: fall back to package.json name, then the folder name.
  if (!manifest || typeof manifest !== "object") {
    let pkgName = "";
    try { const pkg = readJson(path.join(dir, "package.json"), null); if (pkg && typeof pkg.name === "string") pkgName = pkg.name; } catch { /* no package.json */ }
    manifest = { name: pkgName || path.basename(dir), version: "0.0.0" };
  }
  const plugin = {
    id: id ?? manifest.name ?? path.basename(dir),
    name: String(manifest.name ?? path.basename(dir)),
    version: String(manifest.version ?? "0.0.0"),
    description: String(manifest.description ?? ""),
    dir, skills: [], commands: [], agents: [], hooks: [], mcpServers: {}, errors,
  };
  // skills/<name>/SKILL.md
  for (const e of listDirSafe(path.join(dir, "skills"))) {
    if (!e.isDirectory()) continue;
    const f = path.join(dir, "skills", e.name, "SKILL.md");
    try {
      const { meta, body } = parseFrontmatter(fs.readFileSync(f, "utf8"));
      plugin.skills.push({ id: `${plugin.id}:${meta.name ?? e.name}`, name: meta.name ?? e.name, description: meta.description ?? "", body, path: f });
    } catch (err) { errors.push(`skill ${e.name}: ${err.message}`); }
  }
  // Compatibility: a single SKILL.md / skill.md at the plugin root (no skills/ folder), or a
  // loose Markdown skill. Wrapped so a non-Ket plugin still contributes its skill.
  if (!plugin.skills.length) {
    for (const cand of ["SKILL.md", "skill.md"]) {
      const f = path.join(dir, cand);
      try {
        if (fs.existsSync(f) && fs.statSync(f).isFile()) {
          const { meta, body } = parseFrontmatter(fs.readFileSync(f, "utf8"));
          plugin.skills.push({ id: `${plugin.id}:${meta.name ?? path.basename(dir)}`, name: meta.name ?? path.basename(dir), description: meta.description ?? "", body, path: f });
          break;
        }
      } catch (err) { errors.push(`skill ${cand}: ${err.message}`); }
    }
  }
  // commands/<name>.md — slash commands with $ARGUMENTS / $1 substitution
  for (const e of listDirSafe(path.join(dir, "commands"))) {
    if (!e.name.endsWith(".md")) continue;
    try {
      const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(dir, "commands", e.name), "utf8"));
      plugin.commands.push({ name: e.name.slice(0, -3), description: meta.description ?? "", body, argumentHint: meta["argument-hint"] ?? "" });
    } catch (err) { errors.push(`command ${e.name}: ${err.message}`); }
  }
  // agents/<name>.md — subagent definitions (frontmatter: name, description, tools)
  for (const e of listDirSafe(path.join(dir, "agents"))) {
    if (!e.name.endsWith(".md")) continue;
    try {
      const { meta, body } = parseFrontmatter(fs.readFileSync(path.join(dir, "agents", e.name), "utf8"));
      plugin.agents.push({ name: meta.name ?? e.name.slice(0, -3), description: meta.description ?? "", tools: meta.tools ?? "", body });
    } catch (err) { errors.push(`agent ${e.name}: ${err.message}`); }
  }
  // hooks/hooks.json — both shapes are accepted:
  //   flat:   { hooks: { Event: [{ matcher?, command, timeout_ms? }] } }
  //   Claude: { hooks: { Event: [{ matcher?, hooks: [{ type: "command", command, timeout? }] }] } }
  const hooksFile = path.join(dir, "hooks", "hooks.json");
  const hooksJson = readJson(hooksFile, null);
  if (hooksJson && typeof hooksJson === "object") {
    const events = hooksJson.hooks ?? hooksJson;
    for (const [evt, arr] of Object.entries(events)) {
      if (!Array.isArray(arr)) continue;
      for (const h of arr) {
        if (!h || typeof h !== "object") continue;
        const matcher = h.matcher ?? "";
        // Flat shape uses timeout_ms; Claude's nested shape uses timeout in seconds.
        const flat = typeof h.command === "string" ? [{ type: "command", command: h.command, timeoutMs: h.timeout_ms }] : [];
        const nested = Array.isArray(h.hooks)
          ? h.hooks.filter((x) => x && typeof x.command === "string").map((x) => ({ ...x, timeoutMs: x.timeout !== undefined ? Number(x.timeout) * 1000 : x.timeout_ms }))
          : [];
        for (const cmd of [...flat, ...nested]) {
          if (cmd.type && cmd.type !== "command") continue;
          const timeoutMs = Math.min(Number(cmd.timeoutMs ?? 10000) || 10000, 30000);
          const id = `${String(evt)}:${matcher}:${cmd.command}`;
          plugin.hooks.push({ id, event: String(evt), matcher, command: cmd.command, timeoutMs });
        }
      }
    }
  }
  // .mcp.json — { mcpServers: { name: { command, args, env } } }
  const mcpFile = path.join(dir, ".mcp.json");
  const mcpJson = readJson(mcpFile, null);
  if (mcpJson && typeof mcpJson.mcpServers === "object") {
    for (const [name, s] of Object.entries(mcpJson.mcpServers)) {
      if (s && typeof s.command === "string") plugin.mcpServers[name] = { name, command: s.command, args: Array.isArray(s.args) ? s.args : [], env: s.env && typeof s.env === "object" ? s.env : {} };
    }
  }
  return plugin;
}

/**
 * Loads every plugin in pluginsDir. Disabled ids are skipped entirely.
 * `allow` maps pluginId -> { skills?: string[], commands?: string[], agents?: string[], hooks?: string[] }.
 * Hooks ALWAYS default OFF unless explicitly listed in `allow[pluginId].hooks` (by hook id or exact command).
 * Skills are capped at `skillCap` (default 30) when no explicit `allow[pluginId].skills` list is given.
 */
function loadAll({ pluginsDir, disabled = [], allow = {}, skillCap = 30 } = {}) {
  const plugins = [];
  if (!pluginsDir || !fs.existsSync(pluginsDir)) return { plugins, commands: new Map(), skills: new Map() };
  const cap = Math.max(1, Math.min(500, Math.floor(Number(skillCap) || 30)));
  const allowMap = allow && typeof allow === "object" ? allow : {};
  for (const e of listDirSafe(pluginsDir)) {
    if (!e.isDirectory()) continue;
    const plugin = loadOne(path.join(pluginsDir, e.name), { id: e.name });
    if (disabled.includes(plugin.id)) continue;
    const rule = allowMap[plugin.id] && typeof allowMap[plugin.id] === "object" ? allowMap[plugin.id] : null;
    if (rule && Array.isArray(rule.skills)) {
      const want = new Set(rule.skills.map((x) => String(x || "").trim().toLowerCase()));
      plugin.skills = plugin.skills.filter((s) => want.has(String(s.name || "").toLowerCase()) || want.has(String(s.id || "").toLowerCase()));
    } else if (plugin.skills.length > cap) {
      plugin.skillsTruncated = plugin.skills.length - cap;
      plugin.skills = plugin.skills.slice(0, cap);
    }
    if (rule && Array.isArray(rule.commands)) {
      const want = new Set(rule.commands.map((x) => String(x || "").trim().toLowerCase()));
      plugin.commands = plugin.commands.filter((c) => want.has(String(c.name || "").toLowerCase()));
    }
    if (rule && Array.isArray(rule.agents)) {
      const want = new Set(rule.agents.map((x) => String(x || "").toLowerCase()));
      plugin.agents = plugin.agents.filter((a) => want.has(String(a.name || "").toLowerCase()));
    }
    // Hooks default OFF. Expose full list as allHooks so UI can show exact commands before enabling.
    plugin.allHooks = plugin.hooks.map((h) => ({ ...h }));
    const enabledHooks = rule && Array.isArray(rule.hooks) ? new Set(rule.hooks.map((x) => String(x || ""))) : null;
    plugin.hooks = enabledHooks
      ? plugin.allHooks.filter((h) => enabledHooks.has(h.id) || enabledHooks.has(h.command))
      : [];
    plugins.push(plugin);
  }
  const commands = new Map(), skills = new Map();
  for (const p of plugins) {
    for (const c of p.commands) commands.set(c.name, { ...c, plugin: p.id });
    for (const s of p.skills) skills.set(`/${s.name}`, { ...s, plugin: p.id });
  }
  return { plugins, commands, skills };
}

/** Expands a slash command body: $ARGUMENTS and $1..$9. */
function expandCommand(cmd, argsText) {
  const args = String(argsText ?? "").trim();
  let body = cmd.body;
  body = body.replace(/\$ARGUMENTS/g, args);
  const parts = args.split(/\s+/).filter(Boolean);
  for (let i = 0; i < 9; i += 1) body = body.replaceAll(`$${i + 1}`, parts[i] ?? "");
  return body.trim();
}

/**
 * Slash commands from Claude Code / Ket folders:
 *   ~/.claude/commands/*.md, ~/.ketcode/commands/*.md (user)
 *   <project>/.claude/commands/*.md, <project>/.ketcode/commands/*.md (project wins)
 * Same frontmatter + $ARGUMENTS format as plugin commands.
 */
function loadCommands({ projectDir = "", homeDir = "" } = {}) {
  const commands = new Map();
  const roots = [];
  const home = homeDir || require("node:os").homedir();
  if (home) {
    roots.push(path.join(home, ".claude", "commands"));
    roots.push(path.join(home, ".ketcode", "commands"));
  }
  if (projectDir) {
    roots.push(path.join(projectDir, ".claude", "commands"));
    roots.push(path.join(projectDir, ".ketcode", "commands"));
  }
  for (const dir of roots) {
    for (const e of listDirSafe(dir)) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      try {
        const file = path.join(dir, e.name);
        const { meta, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
        const name = String(meta.name || e.name.slice(0, -3)).trim();
        if (!name) continue;
        commands.set(name, {
          name,
          description: meta.description ?? "",
          body,
          argumentHint: meta["argument-hint"] ?? "",
          source: dir.includes(`${path.sep}.ketcode${path.sep}`) ? "ketcode-command" : "claude-command",
          file,
        });
      } catch { /* a broken command file is skipped */ }
    }
  }
  return commands;
}

/**
 * Run user-installed plugin hooks for one event (Claude Code compatible stdin JSON).
 * Hooks are context feeds only: stdout is returned as text, never run as a tool.
 */
function runPluginHooks({ plugins = [], event = "UserPromptSubmit", context = {}, timeoutMs = 5000, maxChars = 4000 } = {}) {
  const want = String(event || "").toLowerCase().replace(/[_-]/g, "");
  const jobs = [];
  for (const p of Array.isArray(plugins) ? plugins : []) {
    for (const h of p.hooks || []) {
      const ev = String(h.event || "").toLowerCase().replace(/[_-]/g, "");
      if (ev !== want) continue;
      if (h.matcher) {
        // Tool hooks match the tool name; prompt hooks match the prompt text.
        const target = context.tool_name ?? context.prompt ?? "";
        try { if (!new RegExp(String(h.matcher), "i").test(String(target))) continue; }
        catch { /* bad matcher: run the hook anyway */ }
      }
      jobs.push({ plugin: p.id, pluginDir: p.dir || "", hook: h });
    }
  }
  if (!jobs.length) return Promise.resolve([]);
  const { spawn } = require("node:child_process");
  const runOne = (job) =>
    new Promise((resolve) => {
      let out = "";
      let err = "";
      let done = false;
      let child = null;
      const finish = (ok, code = null) => {
        if (done) return;
        done = true;
        try { child?.kill(); } catch { /* already gone */ }
        resolve({
          plugin: job.plugin,
          event,
          ok,
          code,
          text: out.trim().slice(0, maxChars),
          stderr: err.trim().slice(0, maxChars),
          ...(ok ? {} : { error: err.trim().slice(0, 300) || "hook failed" }),
        });
      };
      try {
        child = spawn(String(job.hook.command), {
          shell: true,
          cwd: context.cwd || undefined,
          env: {
            ...process.env,
            ...(job.pluginDir ? { CLAUDE_PLUGIN_ROOT: job.pluginDir } : {}),
            ...(job.hook.env || {}),
          },
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch (e) {
        err = String(e?.message ?? e);
        finish(false);
        return;
      }
      const timer = setTimeout(() => finish(false), Math.min(Number(job.hook.timeoutMs) || timeoutMs, 30000));
      child.stdout.on("data", (d) => { out += d.toString(); if (out.length > maxChars * 2) out = out.slice(0, maxChars * 2); });
      child.stderr.on("data", (d) => { err += d.toString(); });
      child.on("error", (e) => { err = String(e?.message ?? e); clearTimeout(timer); finish(false); });
      child.on("close", (code) => { clearTimeout(timer); finish(code === 0, code); });
      try { child.stdin.on("error", () => {}); child.stdin.write(JSON.stringify(context)); child.stdin.end(); } catch { /* hook may not read stdin */ }
    });
  return Promise.all(jobs.map(runOne));
}

/**
 * Agent roles from Claude Code / Ket folders (same layout as loadCommands):
 *   ~/.claude/agents/*.md, ~/.ketcode/agents/*.md,
 *   <project>/.claude/agents/*.md, <project>/.ketcode/agents/*.md.
 */
function loadAgents({ projectDir = "", homeDir = "" } = {}) {
  const agents = new Map();
  const home = homeDir || require("node:os").homedir();
  const roots = [];
  if (home) {
    roots.push(path.join(home, ".claude", "agents"));
    roots.push(path.join(home, ".ketcode", "agents"));
  }
  if (projectDir) {
    roots.push(path.join(projectDir, ".claude", "agents"));
    roots.push(path.join(projectDir, ".ketcode", "agents"));
  }
  for (const dir of roots) {
    for (const e of listDirSafe(dir)) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      try {
        const file = path.join(dir, e.name);
        const { meta, body } = parseFrontmatter(fs.readFileSync(file, "utf8"));
        const name = String(meta.name || e.name.slice(0, -3)).trim();
        if (!name) continue;
        agents.set(name.toLowerCase(), {
          name,
          description: meta.description ?? "",
          tools: meta.tools ?? "",
          body,
          source: dir.includes(`${path.sep}.ketcode${path.sep}`) ? "ketcode-agent" : "claude-agent",
          file,
        });
      } catch { /* a broken agent file is skipped */ }
    }
  }
  return agents;
}

/**
 * Project `.mcp.json` servers (Claude Code layout). Read only when the user turns on
 * settings.plugins.trustProjectMcp, because the file can be changed by any repo.
 */
function loadProjectMcp(projectDir) {
  const out = [];
  if (!projectDir) return out;
  const file = path.join(path.resolve(String(projectDir)), ".mcp.json");
  const json = readJson(file, null);
  const servers = json && typeof json === "object" ? json.mcpServers : null;
  if (!servers || typeof servers !== "object") return out;
  for (const [name, s] of Object.entries(servers)) {
    if (!s || typeof s !== "object" || typeof s.command !== "string") continue;
    const cleanName = String(name || "project").slice(0, 40);
    out.push({
      name: cleanName,
      command: s.command,
      args: Array.isArray(s.args) ? s.args.map((a) => String(a)) : [],
      env: s.env && typeof s.env === "object" ? s.env : {},
    });
  }
  return out;
}

module.exports = { loadAll, loadOne, expandCommand, parseFrontmatter, runPluginHooks, loadCommands, loadAgents, loadProjectMcp, installStandaloneSkill };
