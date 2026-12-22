"use strict";

/**
 * Ket growth: promote a repeated, successful fix into a reusable skill.
 *
 * Everything is local and conservative:
 *  - only sessions with a real user request followed by successful tool work count;
 *  - a pattern must repeat in at least `minSessions` DIFFERENT sessions;
 *  - secrets are rejected by skills.saveSkill before anything is written;
 *  - a `.promoted.json` ledger stops the same pattern from being rewritten every turn.
 */
const fs = require("node:fs");
const path = require("node:path");
const { saveSkill, recordSkillUse } = require("./skills.cjs");

const TOOL_STEPS = new Set([
  "read_file", "list_dir", "grep", "glob", "search_files", "list_files",
  "write_file", "edit_file", "apply_patch", "run_command", "web_fetch", "web_search",
]);
const STOP = new Set([
  "the", "and", "for", "with", "that", "this", "what", "when", "where", "which", "have",
  "from", "about", "into", "your", "you", "are", "was", "were", "will", "would", "could",
  "should", "does", "did", "can", "not", "but", "use", "using", "please", "hello", "there",
  "fix", "app", "code", "file", "make", "just", "like", "some", "then", "than", "them",
  "they", "his", "her", "its", "this", "that", "with", "from",
]);

function tokens(text, max = 8) {
  const out = [];
  for (const t of String(text ?? "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (t.length < 3 || STOP.has(t) || out.includes(t)) continue;
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

function slug(text) {
  return String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "learned-fix";
}

function hash(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h.toString(36).slice(0, 6);
}

/** One pattern per user->bot(tool) exchange. */
function extractPatterns(sessions) {
  const out = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const msgs = Array.isArray(session?.msgs) ? session.msgs : [];
    for (let i = 0; i < msgs.length - 1; i += 1) {
      const user = msgs[i];
      if (!user || user.r !== "u" || !String(user.text ?? "").trim()) continue;
      // The next bot message may be separated by another user message in a failed turn.
      let bot = null;
      for (let j = i + 1; j < Math.min(msgs.length, i + 4); j += 1) {
        if (msgs[j]?.r === "b") { bot = msgs[j]; break; }
        if (msgs[j]?.r === "u") break;
      }
      if (!bot) continue;
      const tools = Array.isArray(bot.tools) ? bot.tools : [];
      const steps = [];
      for (const t of tools) {
        const name = String(t?.name ?? "");
        if (!TOOL_STEPS.has(name)) continue;
        if (t?.result && t.result.ok === false) continue;
        if (t?.state && !["done", "ok", "success"].includes(String(t.state))) continue;
        if (!steps.includes(name)) steps.push(name);
      }
      if (steps.length < 2) continue;
      const intent = tokens(user.text, 6);
      if (intent.length < 2) continue;
      const key = `${steps.join(">")}|${intent.slice(0, 3).join(" ")}`;
      out.push({
        key,
        sessionId: String(session.id ?? ""),
        intent,
        text: String(user.text).replace(/\s+/g, " ").trim().slice(0, 200),
        steps,
      });
    }
  }
  return out;
}

function ledgerPath(homeDir) {
  return path.join(homeDir || process.env.USERPROFILE || process.cwd(), ".ketcode", "skills", ".promoted.json");
}

function readLedger(homeDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(ledgerPath(homeDir), "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

function writeLedger(homeDir, ledger) {
  try {
    const file = ledgerPath(homeDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(ledger, null, 2), "utf8");
  } catch { /* growth is best-effort */ }
}

/**
 * Find repeated patterns and write one project/global skill per pattern.
 * Returns { promoted: [{name, sessions, steps}], skipped: [...] }.
 */
function maybePromoteSkills({ sessions = [], homeDir = "", projectDir = "", minSessions = 3, maxSkills = 3 } = {}) {
  const patterns = extractPatterns(sessions);
  const groups = new Map();
  for (const p of patterns) {
    const g = groups.get(p.key) || { key: p.key, sessions: new Set(), intent: p.intent, text: p.text, steps: p.steps };
    g.sessions.add(p.sessionId || `anonymous-${groups.size}`);
    // Keep the shortest clear request as the example.
    if (p.text.length < g.text.length) { g.text = p.text; g.intent = p.intent; }
    groups.set(p.key, g);
  }
  const ledger = readLedger(homeDir);
  const promoted = [];
  const skipped = [];
  const eligible = [...groups.values()]
    .filter((g) => g.sessions.size >= Math.max(2, Number(minSessions) || 3))
    .sort((a, b) => b.sessions.size - a.sessions.size)
    .slice(0, Math.max(1, Number(maxSkills) || 3));
  for (const g of eligible) {
    if (ledger[g.key]) { skipped.push({ key: g.key, reason: "already promoted" }); continue; }
    const title = g.text.length > 64 ? `${g.text.slice(0, 61)}...` : g.text;
    const name = `auto-${slug(g.intent.join("-"))}-${hash(g.key)}`;
    const body = [
      `# ${title}`,
      "",
      `Learned automatically from ${g.sessions.size} similar chats.`,
      "",
      "## When to use",
      `When the user asks something like: "${g.text}"`,
      "",
      "## Steps that worked",
      ...g.steps.map((s, i) => `${i + 1}. Use \`${s}\` and check its result before continuing.`),
      "",
      "## Verify",
      "- Re-read the changed file and run the narrowest real test/command.",
      "- Never report success unless the tool result says ok.",
    ].join("\n");
    const res = saveSkill({
      name,
      description: `Auto-learned fix: ${title}`,
      body,
      tags: ["auto", ...g.intent.slice(0, 4)],
      scope: projectDir ? "project" : "global",
      homeDir,
      projectDir,
    });
    if (!res?.ok) { skipped.push({ key: g.key, reason: res?.error || "save failed" }); continue; }
    ledger[g.key] = { name: res.name, at: Date.now(), sessions: g.sessions.size };
    recordSkillUse(res.name, { homeDir, use: false, success: false });
    promoted.push({ name: res.name, sessions: g.sessions.size, steps: g.steps, scope: res.scope });
  }
  if (promoted.length) writeLedger(homeDir, ledger);
  return { promoted, skipped };
}

module.exports = { extractPatterns, maybePromoteSkills, ledgerPath, tokens, slug };
