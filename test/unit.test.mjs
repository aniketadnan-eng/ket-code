// KetCode V5 — unit tests (vitest). Pure Node modules only, temp dirs only (never real data).
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-test-"));
const req = (m) => require(path.join(appRoot, "electron", m));

// ---- util ----
describe("util: time parsing", () => {
  const u = req("util.cjs");
  const noon = new Date(2026, 10, 28, 12, 0, 0); // Sat Nov 28 2026, 12:00
  it("parseClock handles 12h/24h/compact forms", () => {
    expect(u.parseClock("9:30 AM")).toBe(570);
    expect(u.parseClock("6:08 PM")).toBe(18 * 60 + 8);
    expect(u.parseClock("18:00")).toBe(1080);
    expect(u.parseClock("0930")).toBe(570);
    expect(u.parseClock("12:00 AM")).toBe(0);
    expect(u.parseClock("13:00 PM")).toBe(null);
    expect(u.parseClock("nonsense")).toBe(null);
  });
  it("parseWhen: relative, clock, tomorrow, weekday", () => {
    expect(u.parseWhen("in 5 minutes", noon)).toBe(noon.getTime() + 5 * 60000);
    expect(u.parseWhen("now", noon)).toBe(noon.getTime());
    const pm = u.parseWhen("6:08 PM", noon);
    expect(new Date(pm).getHours()).toBe(18);
    const tomorrow9 = u.parseWhen("tomorrow at 9 am", noon);
    expect(new Date(tomorrow9).getDate()).toBe(29);
    expect(new Date(tomorrow9).getHours()).toBe(9);
    const tue = u.parseWhen("tue 11:10", noon); // Sat -> Tue
    expect(new Date(tue).getDay()).toBe(2);
    // a bare time that already passed is rejected, not silently scheduled for tomorrow
    expect(u.parseWhen("9:00 AM", noon)).toBe(null);
    expect(u.parseWhen("garbage", noon)).toBe(null);
  });
  it("lineDiff produces correct hunks", () => {
    const ops = u.lineDiff("a\nb\nc", "a\nx\nc");
    expect(u.diffStats(ops)).toEqual({ add: 1, del: 1 });
    const same = u.lineDiff("same", "same");
    expect(same.every((o) => o.type === "same")).toBe(true);
  });
  it("writeJsonAtomic round-trips and readJson handles corruption", () => {
    const dir = tmp();
    const file = path.join(dir, "x.json");
    u.writeJsonAtomic(file, { a: 1 });
    expect(u.readJson(file, null)).toEqual({ a: 1 });
    fs.writeFileSync(file, "{broken", "utf8");
    expect(u.readJson(file, { fallback: true })).toEqual({ fallback: true });
    expect(fs.existsSync(`${file}.corrupt`)).toBe(true);
  });
});

// ---- settings ----
describe("settings: sanitisation", () => {
  const { Settings } = req("settings.cjs");
  it("drops wrong types and out-of-range numbers", () => {
    const dir = tmp();
    const s = new Settings(dir);
    s.set({ away: { idleMin: "9999999" }, permissionMode: "bogus", alerts: { leadMinutes: ["x", 5, 0] } });
    const g = s.get();
    expect(g.away.idleMin).toBe(480); // clamped to max
    expect(g.permissionMode).toBe("auto");
    expect(g.alerts.leadMinutes).toEqual([5, 0]);
    expect(g.pipeline.roles.chat).toBe("");
  });
  it("deep merge keeps untouched keys", () => {
    const dir = tmp();
    const s = new Settings(dir);
    s.set({ alerts: { sound: false } });
    expect(s.get().alerts.toast).toBe(true);
    expect(s.get().alerts.sound).toBe(false);
  });
});

// ---- keystore ----
describe("keystore: one source of truth, keys encrypted", () => {
  const { Keystore, memorySafe } = req("keystore.cjs");
  it("round-trips and never exposes key material via list()", () => {
    const dir = tmp();
    const ks = new Keystore(dir, { safe: memorySafe() });
    const saved = ks.save({ name: "N", url: "http://x/v1", protocol: "openai", model: "m", apiKey: "sekrit" });
    expect(JSON.stringify(ks.list()).includes("sekrit")).toBe(false);
    expect(ks.secret(saved.id).apiKey).toBe("sekrit");
    // editing without a key keeps the stored one
    ks.save({ id: saved.id, name: "N2", url: "http://x/v1" });
    expect(ks.secret(saved.id).apiKey).toBe("sekrit");
    ks.remove(saved.id);
    expect(ks.list().length).toBe(0);
  });
});

// ---- sessions ----
describe("sessions: undo window, purge, search", () => {
  const { SessionStore } = req("sessions.cjs");
  it("delete -> undo -> purge after the grace period", () => {
    const dir = tmp();
    const now = Date.now();
    const s = new SessionStore(dir, { undoMs: 50 });
    const sess = s.create({ mode: 0, title: "t1" });
    s.save({ ...sess, msgs: [{ r: "u", text: "hello world" }] });
    expect(s.list(0).length).toBe(1);
    expect(s.search("world").length).toBe(1);
    s.delete(sess.id);
    expect(s.list(0).length).toBe(0);
    expect(s.undoDelete(sess.id)).not.toBe(null);
    s.delete(sess.id);
    s.purgeExpired(now + 100);
    expect(s.undoDelete(sess.id)).toBe(null);
  });
  it("messages are capped (length + count)", () => {
    const dir = tmp();
    const s = new SessionStore(dir);
    const sess = s.create({ mode: 1 });
    const msgs = Array.from({ length: 500 }, (_, i) => ({ r: "u", text: "x".repeat(1000) }));
    const saved = s.save({ ...sess, msgs });
    expect(saved.msgs.length).toBeLessThanOrEqual(400);
  });
});

// ---- routine v2 ----
describe("routine v2: template, XP, proposals, config", () => {
  const { RoutineStore, DEFAULT_CONFIG, levelInfo, rankFor } = req("routine.cjs");
  it("level curve + ranks match the V3.1 rules", () => {
    expect(levelInfo(DEFAULT_CONFIG, 0).xpForNext).toBe(125);
    expect(rankFor(DEFAULT_CONFIG, 1)).toBe("E");
    expect(rankFor(DEFAULT_CONFIG, 70)).toBe("S");
  });
  it("materialises weekly template tasks idempotently", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    const key = store.data.tasks[0].date;
    const before = store.tasksOn(key).length;
    store.materializeDay(key);
    expect(store.tasksOn(key).length).toBe(before);
    expect(store.data.template.length).toBeGreaterThanOrEqual(7);
  });
  it("done -> XP -> undo removes the ledger entry; partial XP scales", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    store.endSample(); // drop the seeded sample XP so totals start at 0
    const t = store.tasksOn(store.data.tasks[0].date)[0];
    const before = store.totalXp();
    store.doneTask(t.id, { partial: 0.5 });
    expect(store.totalXp()).toBe(before + Math.round(t.xp * 0.5));
    store.undoDone(t.id);
    expect(store.totalXp()).toBe(before);
    expect(store.data.tasks.find((x) => x.id === t.id).done).toBe(false);
  });
  it("mostImportant: overdue > exam > in-slot > priority > xp", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    const overdue = { id: 2, title: "overdue", done: false, startMin: 0, durMin: 30 };
    const exam = { id: 3, title: "exam", done: false, category: "exam", startMin: 800, durMin: 60 };
    const pri = { id: 4, title: "priority1", done: false, priority: 1, startMin: 800, durMin: 60 };
    expect(store.mostImportant([overdue, exam, pri], 700).id).toBe(2);   // overdue beats all
    expect(store.mostImportant([exam, pri], 820).id).toBe(3);            // exam beats priority in-slot
    expect(store.mostImportant([pri], 820).id).toBe(4);                  // priority decides otherwise
  });
  it("proposal validation rejects bad items and applies good ones", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    store.setProposal({ title: "bad", items: [{ title: "x" }] }); // no time
    expect(store.applyProposal().ok).toBe(false);
    store.setProposal({ title: "good", items: [{ title: "CSE173 proofs", time: "7:00 PM", xp: 30 }] });
    expect(store.applyProposal().ok).toBe(true);
    const today = new Date();
    const key = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    expect(store.tasksOn(key).some((t) => t.title === "CSE173 proofs")).toBe(true);
  });
  it("seed v3 is the user's REAL timetable (classes, workout rotation, two study rows)", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    expect(store.data.sample).toBe(false);
    expect(store.data.seedVersion).toBe(3);
    const tpl = store.data.template;
    expect(tpl.filter((s) => s.category === "class").length).toBe(6);          // 3 courses x 2 days
    expect(tpl.filter((s) => s.category === "workout").length).toBe(4);        // Mon/Tue/Thu/Sat
    expect(tpl.some((s) => s.title === "ENG111" && s.sub.includes("NAC515"))).toBe(true);
    expect(tpl.some((s) => s.title === "MAT125" && s.sub.includes("NAC508"))).toBe(true);
    expect(tpl.some((s) => s.title === "Weekly Review")).toBe(true);
    expect(store.clearSample().ok).toBe(true); // wipe-to-empty still works
  });
  it("extendTask extends the effective end; failTask stops nagging without XP", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    store.endSample();
    const t = store.tasksOn(store.data.tasks[0].date)[0];
    expect(store.extendTask(t.id, 15).extraMin).toBe(15);
    expect(store.extendTask(t.id, 15).extraMin).toBe(30);
    expect(store.data.tasks.find((x) => x.id === t.id).done).toBe(false);
    const before = store.totalXp();
    const failed = store.failTask(t.id);
    expect(failed.ok).toBe(true);
    // V5.14 gentle default: demerits are OFF — a failed task just stops nagging, no penalty
    expect(failed.penalty).toBe(0);
    expect(store.data.tasks.find((x) => x.id === t.id).failed).toBe(true);
    expect(store.totalXp()).toBe(before);
    // a failed task is terminal
    expect(store.failTask(t.id).ok).toBe(false);
    expect(store.data.tasks.find((x) => x.id === t.id).failed).toBe(true); // failed, no XP path used
    // with demerits switched ON, failing deducts 1.6x the task's XP
    const store2 = new RoutineStore(tmp());
    store2.endSample();
    const seed2 = store2.addTask({ title: "seed", xp: 100 });
    store2.doneTask(seed2.id);
    const t2 = store2.tasksOn(store2.data.tasks[0].date)[0];
    store2.setConfig({ demeritsEnabled: true });
    const before2 = store2.totalXp();
    const f2 = store2.failTask(t2.id);
    expect(f2.penalty).toBe(-Math.round(t2.xp * 1.6));
    expect(store2.totalXp()).toBe(before2 + f2.penalty);
  });
  it("config reset restores defaults; snapshot reports no sample mode (seed v3)", () => {
    const dir = tmp();
    const store = new RoutineStore(dir);
    expect(store.snapshot().sample).toBe(false);
    store.setConfig({ xpForLevelBase: 500 });
    expect(store.getConfig().xpForLevelBase).toBe(500);
    store.resetConfig();
    expect(store.getConfig().xpForLevelBase).toBe(DEFAULT_CONFIG.xpForLevelBase);
    const t = store.tasksOn(store.data.tasks[0].date)[0];
    expect(t).toBeTruthy(); // today's quests materialise from the real timetable
    store.doneTask(t.id);
    expect(store.data.tasks.find((x) => x.id === t.id).done).toBe(true);
  });
});

// ---- alerts ----
describe("alerts: leads, start, missed, nag, snooze", () => {
  const { AlertStore } = req("alerts.cjs");
  const settingsStub = { get: () => ({ alerts: { leadMinutes: [30, 10, 5, 0], nagOverdue: true, nagEveryMin: 15, nagMax: 3 } }) };
  it("fires lead alerts once, then start, then missed, then nags", () => {
    const dir = tmp();
    let now = Date.now();
    const as = new AlertStore(dir, { now: () => now, settings: settingsStub });
    as.create({ title: "Exam", at: now + 6 * 60000 });
    let evs = as.tick();
    expect(evs.length).toBe(0);                   // no lead is reached yet; stale 30/10 leads must not fire late
    now += 60000;                                 // 5 minutes before due
    evs = as.tick();
    expect(evs.length).toBe(1);
    expect(evs[0].kind).toBe("lead");
    expect(evs[0].lead).toBe(5);
    expect(as.tick().length).toBe(0);             // idempotent
    now += 5 * 60000; // due now
    evs = as.tick();
    expect(evs[0].kind).toBe("start");
    now += 3 * 60000; // unanswered -> missed
    evs = as.tick();
    expect(evs[0].kind).toBe("missed");
    now += 15 * 60000;
    evs = as.tick();
    expect(evs[0].kind).toBe("nag");
    expect(as.tick().length).toBe(0); // nag throttle
  });
  it("snooze re-arms the alert", () => {
    const dir = tmp();
    let now = Date.now();
    const as = new AlertStore(dir, { now: () => now, settings: settingsStub });
    const a = as.create({ title: "X", at: now + 60000 });
    now += 2 * 60000;
    as.tick(); // missed
    as.snooze(a.id, 5);
    now += 6 * 60000; // past the snooze time
    const evs = as.tick();
    expect(evs.some((e) => e.kind === "start" && e.snoozed)).toBe(true);
    as.done(a.id);
    expect(as.pending().length).toBe(0);
  });
  it("create validates the time", () => {
    const dir = tmp();
    const as = new AlertStore(dir, { settings: settingsStub });
    expect(() => as.create({ title: "x", when: "garbage" })).toThrow(/time/i);
    expect(() => as.create({ title: "" })).toThrow(/title/i);
  });
});

// ---- guardian ----
describe("guardian: pure decision", () => {
  const { evaluate } = req("guardian.cjs");
  const base = { enabled: true, idleMin: 30, when: { classActive: true, classSoon: true, anythingToday: true, always: false }, soonMin: 15 };
  const tasks = [
    { id: 1, title: "class", category: "class", startMin: 600, durMin: 60, done: false },
    { id: 2, title: "study", category: "study", startMin: 800, durMin: 60, done: false },
  ];
  it("no action when idle below threshold or rule disabled", () => {
    expect(evaluate({ idleSec: 60, settings: { away: base }, tasks, nowMin: 500 }).action).toBe(null);
    expect(evaluate({ idleSec: 9999, settings: { away: { ...base, enabled: false } }, tasks, nowMin: 500 }).action).toBe(null);
  });
  it("sleeps after idle when anything is planned today (default rule)", () => {
    const r = evaluate({ idleSec: 31 * 60, settings: { away: base }, tasks, nowMin: 500 });
    expect(r.action).toBe("sleep");
    expect(r.match).toBe("anythingToday");
  });
  it("class-soon match fires when the next class is imminent", () => {
    const r = evaluate({ idleSec: 31 * 60, settings: { away: { ...base, when: { ...base.when, anythingToday: false } } }, tasks: [], nowMin: 590, nextTaskStartMin: 600 });
    expect(r.action).toBe("sleep");
    expect(r.match).toBe("classSoon");
  });
  it("no match -> no action", () => {
    const r = evaluate({ idleSec: 31 * 60, settings: { away: { ...base, when: { ...base.when, anythingToday: false } } }, tasks, nowMin: 500, nextTaskStartMin: null });
    expect(r.action).toBe(null);
  });
});

// ---- power ----
describe("power: dry-run and commands", () => {
  const power = req("power.cjs");
  it("dry run reports the command without running it", async () => {
    const r = await power.execute("sleep", { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.command).toContain("powrprof");
    const r2 = await power.execute("shutdown", { sec: 120, dryRun: true });
    expect(r2.command).toBe("shutdown /s /t 120");
    expect((await power.execute("bogus", {})).ok).toBe(false);
  });
  it("cancel uses shutdown /a", async () => {
    const r = await power.cancel({ dryRun: true });
    expect(r.command).toBe("shutdown /a");
  });
});

// ---- agent text-tool protocol ----
describe("agent: text tool parsing", () => {
  const { parseTextToolCalls } = req("agent.cjs");
  it("extracts tool calls and ignores malformed ones", () => {
    const text = 'Doing it.\n<tool>{"name":"create_event_alert","args":{"title":"Exam","starts_at":"in 5 minutes"}}</tool>\n<tool>{"name":123}</tool>';
    const calls = parseTextToolCalls(text);
    expect(calls.length).toBe(1);
    expect(calls[0].name).toBe("create_event_alert");
    expect(calls[0].args.title).toBe("Exam");
  });
});

// ---- providers ----
describe("providers: URL normalisation and body/parse shapes", () => {
  const p = req("providers.cjs");
  it("baseUrl strips /chat/completions", () => {
    expect(p.baseUrl("https://nano-gpt.com/api/v1/chat/completions")).toBe("https://nano-gpt.com/api/v1");
    expect(p.baseUrl("http://127.0.0.1:31415/v1/")).toBe("http://127.0.0.1:31415/v1");
  });
  it("testModel validates inputs offline", async () => {
    expect((await p.testModel({ url: "", model: "m" })).error).toMatch(/URL/i);
    expect((await p.testModel({ url: "http://x", model: "" })).error).toMatch(/model/i);
  });
  it("parseResponse normalises the three protocols", () => {
    const oai = p.parseResponse("openai", { choices: [{ message: { content: "hi", tool_calls: [{ id: "c1", function: { name: "t", arguments: '{"a":1}' } }] } }] });
    expect(oai.toolCalls[0].args).toEqual({ a: 1 });
    const ant = p.parseResponse("anthropic", { content: [{ type: "text", text: "yo" }, { type: "tool_use", id: "c2", name: "t", input: { b: 2 } }] });
    expect(ant.text).toBe("yo");
    expect(ant.toolCalls[0].args).toEqual({ b: 2 });
    const gem = p.parseResponse("gemini", { candidates: [{ content: { parts: [{ text: "g" }, { functionCall: { name: "t", args: { c: 3 } } }] } }] });
    expect(gem.toolCalls[0].args).toEqual({ c: 3 });
  });
  it("object-shaped tool arguments are accepted (weak proxies)", () => {
    const r = p.parseResponse("openai", { choices: [{ message: { tool_calls: [{ function: { name: "t", arguments: { a: 1 } } }] } }] });
    expect(r.toolCalls[0].args).toEqual({ a: 1 });
  });
});

// ---- plugins ----
describe("plugins: loader + slash command expansion", () => {
  const plugins = req("plugins.cjs");
  it("loads a Claude-Code-format plugin from a temp dir", () => {
    const dir = tmp();
    const plug = path.join(dir, "demo");
    fs.mkdirSync(path.join(plug, ".claude-plugin"), { recursive: true });
    fs.mkdirSync(path.join(plug, "skills", "maths"), { recursive: true });
    fs.mkdirSync(path.join(plug, "commands"), { recursive: true });
    fs.writeFileSync(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0", description: "d" }));
    fs.writeFileSync(path.join(plug, "skills", "maths", "SKILL.md"), "---\nname: maths\ndescription: do maths\n---\nBody here");
    fs.writeFileSync(path.join(plug, "commands", "quiz.md"), "---\ndescription: quiz me\n---\nQuiz about $ARGUMENTS");
    fs.writeFileSync(path.join(plug, ".mcp.json"), JSON.stringify({ mcpServers: { fs: { command: "node", args: ["x"] } } }));
    const { plugins: list, commands, skills } = plugins.loadAll({ pluginsDir: dir });
    expect(list.length).toBe(1);
    expect(list[0].skills[0].name).toBe("maths");
    expect(list[0].mcpServers.fs.command).toBe("node");
    expect(commands.get("quiz").description).toBe("quiz me");
    expect(skills.has("/maths")).toBe(true);
    expect(plugins.expandCommand(commands.get("quiz"), "linear algebra")).toBe("Quiz about linear algebra");
  });
  it("disabled plugins are skipped entirely", () => {
    const dir = tmp();
    const plug = path.join(dir, "demo");
    fs.mkdirSync(path.join(plug, ".claude-plugin"), { recursive: true });
    fs.writeFileSync(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo" }));
    const { plugins: list } = plugins.loadAll({ pluginsDir: dir, disabled: ["demo"] });
    expect(list.length).toBe(0);
  });
});

// ---- tools ----
describe("tools: containment and memory", () => {
  const { Memory, resolveInProject } = req("tools.cjs");
  it("memory round-trips", () => {
    const m = new Memory(tmp());
    m.write("exam", "CSE173 on Friday");
    expect(m.read("exam")).toBe("CSE173 on Friday");
    expect(m.read()).toContain("exam: CSE173 on Friday");
    m.delete("exam");
    expect(m.read("exam")).toBe("");
  });
  it("resolveInProject keeps relative paths in the project", () => {
    const dir = tmp();
    expect(resolveInProject(dir, "src/app.jsx")).toBe(path.resolve(dir, "src/app.jsx"));
    expect(path.isAbsolute(resolveInProject(dir, "C:\\abs\\path"))).toBe(true);
  });
});

// ---- selfimprove ----
describe("selfimprove: source copy, diff, apply/rollback", () => {
  const { SelfImprove } = req("selfimprove.cjs");
  function makeFakeApp(dir) {
    fs.mkdirSync(path.join(dir, "src"), { recursive: true });
    fs.mkdirSync(path.join(dir, "electron"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "ketcode", version: "5.0.0" }));
    fs.writeFileSync(path.join(dir, "src", "app.css"), "body{color:red}");
    fs.writeFileSync(path.join(dir, "electron", "main.cjs"), "// main");
    return dir;
  }
  it("copies source, detects renderer diffs, applies and rolls back", async () => {
    const root = tmp();
    const appPath = makeFakeApp(path.join(root, "app"));
    const userData = path.join(root, "user");
    fs.mkdirSync(userData, { recursive: true });
    const si = new SelfImprove({ appPath, userData, rendererVersion: "5.0.0" });
    si.ensureSourceCopy();
    expect(fs.existsSync(path.join(si.sourceDir, "src", "app.css"))).toBe(true);
    const { dir } = await si.createWorkingCopy();
    fs.writeFileSync(path.join(dir, "src", "app.css"), "body{color:blue}\n.x{margin:0}");
    const diff = si.diffWorking(dir);
    expect(diff.touchesRenderer).toBe(true);
    expect(diff.files.some((f) => f.rel === "src/app.css" && f.status === "changed")).toBe(true);
    fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
    fs.writeFileSync(path.join(dir, "dist", "index.html"), "<html></html>");
    fs.writeFileSync(path.join(dir, "dist", "app.js"), "js");
    const applied = si.apply(dir);
    expect(applied.appliedRenderer).toBe(true);
    expect(si.activeRenderer().custom).toBe(true);
    expect(si.recordFailure().rolledBack).toBe(false);
    const r2 = si.recordFailure();
    expect(r2.rolledBack).toBe(true);
    // no previous custom renderer existed, so the rollback falls back to the shipped dist
    expect(r2.restored).toBe("shipped");
    expect(si.activeRenderer().custom).toBe(false);
  });
  it("flags main-process changes as needing a rebuild, never hot-applies them", async () => {
    const root = tmp();
    const appPath = makeFakeApp(path.join(root, "app"));
    const userData = path.join(root, "user");
    fs.mkdirSync(userData, { recursive: true });
    const si = new SelfImprove({ appPath, userData, rendererVersion: "5.0.0" });
    si.ensureSourceCopy();
    const { dir } = await si.createWorkingCopy();
    fs.writeFileSync(path.join(dir, "electron", "main.cjs"), "// hacked main");
    const diff = si.diffWorking(dir);
    expect(diff.touchesMain).toBe(true);
  });
});

// ---- cleaner (sanity: module exports the documented surface) ----
describe("cleaner: category list is present", () => {
  it("exports the expected categories", () => {
    const cleaner = req("cleaner.cjs");
    expect(cleaner.CATEGORIES.some((c) => c.id === "userTemp")).toBe(true);
    expect(cleaner.CATEGORIES.some((c) => c.id === "recycleBin")).toBe(true);
  });
});

// ---- checkpoints (git-based undo, ported from Quill) ----
describe("checkpoints: make/undo round-trip", () => {
  const { Checkpoints } = req("checkpoints.cjs");
  const { execFileSync } = require("node:child_process");
  it("commits pending changes and undo restores the base state", async () => {
    const dir = tmp();
    const proj = path.join(dir, "proj");
    fs.mkdirSync(proj);
    const g = (args) => execFileSync("git", args, { cwd: proj });
    g(["init", "-q"]);
    g(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "base"]);
    const cp = new Checkpoints(dir);
    const notRepo = await cp.make(dir, "s0");
    expect(notRepo.checkpointed).toBe(false);
    fs.writeFileSync(path.join(proj, "a.txt"), "hello");
    const made = await cp.make(proj, "s1");
    expect(made.checkpointed).toBe(true);
    expect(cp.has("s1")).toBe(true);
    fs.writeFileSync(path.join(proj, "a.txt"), "mutated by ket");
    const undo = await cp.undo(proj, "s1");
    expect(undo.ok).toBe(true);
    expect(fs.readFileSync(path.join(proj, "a.txt"), "utf8")).toBe("hello");
    expect(cp.has("s1")).toBe(false);
    expect((await cp.undo(proj, "s1")).ok).toBe(false);
  });
});

// ---- usage caps ----
describe("usage: daily caps skip capped models", () => {
  const { UsageStore } = req("usage.cjs");
  it("counts and caps per model", () => {
    const u = new UsageStore(tmp());
    u.record("m1"); u.record("m1");
    expect(u.isCapped("m1", 2)).toBe(true);
    expect(u.isCapped("m1", 3)).toBe(false);
    expect(u.isCapped("m2", 2)).toBe(false);
  });
});

// ---- @-mentions ----
describe("agent: @-file mentions become context", () => {
  const { parseMentions } = req("agent.cjs");
  it("reads existing text files, skips missing/binary/oversized", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "notes.md"), "hello notes");
    fs.writeFileSync(path.join(dir, "img.bin"), Buffer.from([0, 1, 2]));
    const r = parseMentions("check @notes.md and @img.bin and @nope.js", dir);
    expect(r.length).toBe(1);
    expect(r[0].rel).toBe("notes.md");
    expect(r[0].text).toBe("hello notes");
  });
});



// ---- pc maintenance (injectable PowerShell runner) ----
describe("maintenance: scan + maintain", () => {
  const m = req("maintenance.cjs");
  const fakePs = (script) => {
    if (script.includes("Get-PhysicalDisk")) return Promise.resolve({ ok: true, out: JSON.stringify([{ FriendlyName: "SSD 1TB", MediaType: "SSD", HealthStatus: "Healthy", Size: 1000 }]), err: "" });
    if (script.includes("Get-Volume")) return Promise.resolve({ ok: true, out: JSON.stringify([{ DriveLetter: "C", FileSystem: "NTFS", HealthStatus: "Healthy", FreeGB: 637.3, SizeGB: 952.9 }]), err: "" });
    if (script.includes("DisableDeleteNotify")) return Promise.resolve({ ok: true, out: "DisableDeleteNotify = 0", err: "" });
    if (script.includes("StoragePolicy")) return Promise.resolve({ ok: true, out: "1", err: "" });
    if (script.includes("Optimize-Volume")) return Promise.resolve({ ok: true, out: "The operation completed successfully. (100% trimmed)", err: "" });
    return Promise.resolve({ ok: true, out: "", err: "" });
  };
  it("scan reports disks, volumes, trim, storage sense", async () => {
    const r = await m.scan({ run: fakePs });
    expect(r.disks[0].MediaType).toBe("SSD");
    expect(r.disks[0].HealthStatus).toBe("Healthy");
    expect(r.trim.raw).toContain("0");
    expect(r.storageSense).toBe("enabled");
  });
  it("maintain enables storage sense, trims, runs the cleaner, returns a summary", async () => {
    const cleanerCalls = [];
    const fakeCleaner = { clean: async (ids) => { cleanerCalls.push(ids); return [{ id: "userTemp", filesRemoved: 10, bytesFreed: 5000 }]; }, summarize: (rep) => "Removed 10 files" };
    const r = await m.run({ run: fakePs, cleaner: fakeCleaner });
    expect(r.steps.find((x) => x.step.includes("Storage Sense")).ok).toBe(true);
    expect(r.steps.find((x) => x.step.includes("TRIM")).ok).toBe(true);
    expect(cleanerCalls.length).toBe(1);
    expect(m.summarize(r)).toContain("C: 637.3 GB free");
  });
  it("reports honestly when the retrim needs admin", async () => {
    const denyPs = (script) => script.includes("Optimize-Volume")
      ? Promise.resolve({ ok: false, out: "", err: "Access denied" })
      : fakePs(script);
    const fakePs = (script) => {
      if (script.includes("Get-PhysicalDisk")) return Promise.resolve({ ok: true, out: "[]", err: "" });
      if (script.includes("Get-Volume")) return Promise.resolve({ ok: true, out: "[]", err: "" });
      if (script.includes("DisableDeleteNotify")) return Promise.resolve({ ok: true, out: "DisableDeleteNotify = 0", err: "" });
      if (script.includes("StoragePolicy")) return Promise.resolve({ ok: true, out: "1", err: "" });
      return Promise.resolve({ ok: true, out: "", err: "" });
    };
    const r = await m.run({ run: denyPs, cleaner: null });
    const trim = r.steps.find((x) => x.step.includes("TRIM"));
    expect(trim.ok).toBe(false);
    expect(trim.detail).toContain("Access denied");
  });
});
