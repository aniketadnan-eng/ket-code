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

function loadOne(dir, { id } = {}) {
  const errors = [];
  let manifest = null, manifestDir = null;
  for (const md of MANIFEST_DIRS) {
    const p = path.join(dir, md, "plugin.json");
    const m = readJson(p, null);
    if (m) { manifest = m; manifestDir = path.join(dir, md); break; }
  }
  if (!manifest) { manifest = { name: path.basename(dir), version: "0.0.0" }; }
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
  // hooks/hooks.json — { hooks: { event: [{ matcher?, command }] } } — context feeds only
  const hooksFile = path.join(dir, "hooks", "hooks.json");
  const hooksJson = readJson(hooksFile, null);
  if (hooksJson && typeof hooksJson === "object") {
    const events = hooksJson.hooks ?? hooksJson;
    for (const [evt, arr] of Object.entries(events)) {
      if (!Array.isArray(arr)) continue;
      for (const h of arr) {
        if (h && typeof h.command === "string") plugin.hooks.push({ event: String(evt), matcher: h.matcher ?? "", command: h.command, timeoutMs: Math.min(Number(h.timeout_ms ?? 10000), 30000) });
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

/** Loads every plugin in pluginsDir. Disabled ids are skipped entirely. */
function loadAll({ pluginsDir, disabled = [] } = {}) {
  const plugins = [];
  if (!pluginsDir || !fs.existsSync(pluginsDir)) return { plugins, commands: new Map(), skills: new Map() };
  for (const e of listDirSafe(pluginsDir)) {
    if (!e.isDirectory()) continue;
    const plugin = loadOne(path.join(pluginsDir, e.name), { id: e.name });
    if (disabled.includes(plugin.id)) continue;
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

module.exports = { loadAll, loadOne, expandCommand, parseFrontmatter };
