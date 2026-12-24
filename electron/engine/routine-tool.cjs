"use strict";

// Routine tool: add, change, or list tasks. A missing date asks and never saves.

const ROUTINE_DATE_RE = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-.]\d{1,2}(?:[\/\-.]\d{2,4})?|today|tomorrow|tonight|next week|monday|tuesday|wednesday|thursday|friday|saturday|sunday|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june|july|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2})\b/i;

function routineDateOk(value) {
  const s = String(value ?? "").trim();
  if (!s) return false;
  return ROUTINE_DATE_RE.test(s);
}

function routineAction(value) {
  const a = String(value ?? "").trim().toLowerCase();
  if (a === "update" || a === "edit") return "change";
  if (a === "show" || a === "ls") return "list";
  return a;
}

function guardRoutineArgs(raw = {}) {
  const args = raw && typeof raw === "object" ? raw : {};
  const action = routineAction(args.action);
  if (action !== "add" && action !== "change" && action !== "list") {
    return { ok: false, error: "action must be add, change, or list" };
  }
  if (action === "list") {
    const date = String(args.date ?? "").trim();
    if (date && !routineDateOk(date)) {
      return { ok: false, ask: "Which date should I list? Use YYYY-MM-DD, a weekday, today, or tomorrow.", needsDate: true };
    }
    return { ok: true, action, args: { ...args, action, ...(date ? { date } : {}) } };
  }
  const title = String(args.title ?? args.name ?? "").trim();
  const date = String(args.date ?? args.when ?? "").trim();
  const newTitle = String(args.new_title ?? args.newTitle ?? "").trim();
  if (action === "add") {
    if (!title && !newTitle) return { ok: false, error: "add needs a title" };
    const name = title || newTitle;
    if (!routineDateOk(date)) return { ok: false, ask: `When does ${name} start?`, needsDate: true };
    return { ok: true, action, args: { ...args, action, title: name, date } };
  }
  const match = String(args.match ?? args.id ?? "").trim();
  if (!match && !title) return { ok: false, error: "change needs match or title" };
  const starting = newTitle || args.starts === true;
  if (starting && !routineDateOk(date)) {
    const name = newTitle || title || "that";
    return { ok: false, ask: `When does ${name} start?`, needsDate: true };
  }
  if (date && !routineDateOk(date)) {
    return { ok: false, ask: "What date should I use? Use YYYY-MM-DD, a weekday, today, or tomorrow.", needsDate: true };
  }
  return { ok: true, action, args: { ...args, action, ...(date ? { date } : {}), ...(newTitle ? { new_title: newTitle } : {}) } };
}

function executeRoutineTool(raw, ctx = {}) {
  const checked = guardRoutineArgs(raw);
  if (!checked.ok) return checked;
  let RoutineStore;
  try { RoutineStore = require("../routine.cjs").RoutineStore; }
  catch (err) { return { ok: false, error: `Routine store is not available: ${err && err.message ? err.message : String(err)}` }; }
  const dir = ctx.dataDir || ctx.routineDir;
  if (!dir) return { ok: false, error: "No routine data folder" };
  const store = new RoutineStore(dir, typeof ctx.now === "function" ? { now: ctx.now } : {});
  const args = checked.args;
  if (checked.action === "list") {
    const tasks = Array.isArray(store.data && store.data.tasks) ? store.data.tasks : [];
    const want = String(args.date || "");
    const rows = (want && /^\d{4}-\d{2}-\d{2}$/.test(want) ? tasks.filter((t) => t && t.date === want) : tasks)
      .slice(0, 40)
      .map((t) => ({ id: t.id, title: t.title, date: t.date, startMin: t.startMin ?? null, category: t.category, done: Boolean(t.done) }));
    return { ok: true, action: "list", tasks: rows, count: rows.length };
  }
  if (checked.action === "add") {
    const task = store.addTask({ title: args.title, date: args.date, time: args.time, category: args.category });
    return { ok: true, action: "add", task: { id: task.id, title: task.title, date: task.date } };
  }
  const needle = String(args.match || args.id || args.title || "").trim().toLowerCase();
  const tasks = Array.isArray(store.data && store.data.tasks) ? store.data.tasks : [];
  const hits = tasks.filter((t) => t && (String(t.id) === needle || String(t.title || "").toLowerCase() === needle || String(t.title || "").toLowerCase().includes(needle)));
  if (hits.length !== 1) {
    return { ok: false, ask: hits.length ? `Which one? ${hits.slice(0, 8).map((t) => `${t.id}: ${t.title}`).join("; ")}` : `No task matches "${needle}".`, needsDate: false };
  }
  const hit = hits[0];
  if (args.ended === true && !args.new_title) {
    const failed = store.failTask(hit.id, { reason: "ended" });
    return { ok: Boolean(failed && failed.ok), action: "change", id: hit.id, ended: true };
  }
  const patch = {};
  if (args.new_title) patch.title = args.new_title;
  else if (args.title && String(args.title).trim().toLowerCase() !== String(hit.title || "").toLowerCase()) patch.title = args.title;
  if (args.date) patch.date = args.date;
  if (args.time != null) patch.time = args.time;
  if (args.category) patch.category = args.category;
  const updated = store.updateTask(hit.id, patch);
  if (!updated) return { ok: false, error: "Could not change that task" };
  return { ok: true, action: "change", task: { id: updated.id, title: updated.title, date: updated.date } };
}

function prepareToolCall(name, args) {
  if (name === "routine") return guardRoutineArgs(args);
  return { ok: true, args };
}

module.exports = { guardRoutineArgs, executeRoutineTool, prepareToolCall };
