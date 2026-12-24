// V5.16 The director: the local writer, the cloud solver, and the validation gate between them.
//
// `call(entry, payload)` is injected, so this file proves the routing without a model: which
// tier gets asked, what happens to its output when it is malformed, and who is allowed to
// change a question's answer key. Nothing here talks to a provider.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { CoachStore } = require(path.join(appRoot, "electron", "coach.cjs"));
const D = require(path.join(appRoot, "electron", "coach-director.cjs"));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-director-"));
const NOW = 1798000000000;
const LOCAL = { id: "local", name: "local Qwen4", url: "http://127.0.0.1:8080/v1", model: "swift-qwen4", local: true };
const CLOUD = { id: "cloud", name: "Coder", url: "http://127.0.0.1:20128/v1", model: "qwen3.8-27b", local: false };

const ITEM = (over = {}) => ({
  topic: "algebra",
  stem: "Solve 3x - 7 = 2x + 5 for x.",
  options: ["x = 12", "x = 2", "x = -2", "x = 1"],
  answer: 0,
  why: "Move the x terms to one side: x = 12. Dropping the sign on the 7 is what gives -2.",
  difficulty: 2,
  ...over,
});
const packet = (items) => JSON.stringify({ items, plan: "weakest topic first" });

/** A `call` stub: answers the writer, optionally the solver, and records who was asked. */
function stub({ writer, solver, throws = null } = {}) {
  const seen = [];
  const call = async (entry, payload) => {
    const text = (payload.messages || []).map((m) => m.text || "").join("\n");
    seen.push({ name: entry.name, url: entry.url, local: entry.local, purpose: payload.purpose, asked: text });
    if (throws) throw new Error(throws);
    if (/Solve this multiple-choice question yourself/.test(text)) {
      return { text: typeof solver === "function" ? solver(text) : solver };
    }
    return { text: typeof writer === "function" ? writer(seen.length) : writer };
  };
  call.seen = seen;
  return call;
}

describe("makePacket", () => {
  it("asks the local writer once, keeps the valid items and never calls the cloud for routine work", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const call = stub({ writer: packet([ITEM(), ITEM({ stem: "Factorise x^2 - 9 over the integers.", options: ["(x - 3)(x + 3)", "(x - 9)(x + 1)", "(x - 3)^2", "x(x - 9)"], answer: 0, why: "Difference of two squares with b = 3; there is no middle term to collect." }), ITEM({ topic: "logic", stem: "The contrapositive of \u201cif p then q\u201d is\u2026", options: ["if not q then not p", "if not p then not q", "if q then p", "p and not q"], answer: 0, why: "Contrapositive negates both sides and swaps them; \u201cif not p then not q\u201d is the inverse and proves nothing.", difficulty: 3 }), ITEM({ topic: "physics", stem: "A car moving at 20 m/s brakes to rest in 5 s. What is the acceleration?", options: ["-4 m/s^2", "-0.25 m/s^2", "4 m/s^2", "-100 m/s^2"], answer: 0, why: "a = (0 - 20)/5 = -4 m/s^2; dividing the other way round gives -0.25.", difficulty: 2 })]) });
    const r = await D.makePacket({ coach, call, local: LOCAL, cloud: CLOUD, count: 4 });
    expect(r.tier).toBe("local");
    expect(r.items.length).toBeGreaterThan(3);
    expect(r.localCalls).toBe(1);
    expect(r.cloudCalls).toBe(0);
    expect(call.seen.every((c) => c.name === LOCAL.name)).toBe(true); // routine packet: the cloud is idle
    expect(call.seen[0].purpose).toBe("coach-packet");
    // the writer is handed the learner block, not a generic prompt
    expect(call.seen[0].asked).toMatch(/LEARNER DATA/);
    expect(call.seen[0].asked).toMatch(/Write 4 multiple-choice|exactly 4 items/i);
    // and it went through the app's message shape: {role, text} plus a system line
    expect(call.seen[0].asked.length).toBeGreaterThan(100);
    expect(coach.snapshot().stats.validated).toBeGreaterThanOrEqual(4);
  });

  it("hands the payload in the shape providers.cjs expects", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    let shape = null;
    const call = async (entry, payload) => {
      shape = payload;
      return { text: packet([ITEM()]) };
    };
    await D.makePacket({ coach, call, local: LOCAL, count: 3 });
    expect(Array.isArray(shape.messages)).toBe(true);
    expect(shape.messages[0]).toMatchObject({ role: "system", text: expect.stringContaining("JSON") });
    expect(shape.messages[1]).toMatchObject({ role: "user", text: expect.stringContaining("LEARNER DATA") });
    expect(shape.messages[1].content).toBeUndefined(); // NOT the ChatML {role, content} shape
    expect(shape.maxTokens).toBeGreaterThan(100);
    expect(shape.temperature).toBeLessThan(1);
  });

  it("feeds the validator's complaint back to the same model instead of giving up", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const call = stub({ writer: (n) => (n === 1 ? JSON.stringify({ items: [{ topic: "algebra", stem: "x?", options: ["1", "2", "3"], answer: 9, why: "" }] }) : packet([ITEM()])) });
    const events = [];
    const r = await D.makePacket({ coach, call, local: LOCAL, count: 3, onEvent: (e) => events.push(e) });
    expect(r.localCalls).toBe(2);
    expect(r.items).toHaveLength(1);
    expect(events.map((e) => e.type)).toContain("repair");
    expect(events.find((e) => e.type === "repair").why).toMatch(/stem|options|answer/i);
    expect(coach.snapshot().stats.rejected).toBeGreaterThan(0);
  });

  it("falls back to the built-in bank when the model never returns JSON, and says so", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const call = stub({ writer: "I cannot write questions today, sorry." });
    const events = [];
    const r = await D.makePacket({ coach, call, local: LOCAL, cloud: CLOUD, count: 4, onEvent: (e) => events.push(e) });
    expect(r.tier).toBe("template");
    expect(r.items.length).toBeGreaterThan(0);
    expect(r.note).toMatch(/template|validation/i);
    expect(events.map((e) => e.type)).toContain("fallback");
    expect(coach.snapshot().stats.fallbacks).toBeGreaterThan(0);
    for (const it of r.items) { expect(it.options).toHaveLength(4); expect([0, 1, 2, 3]).toContain(it.answer); }
  });

  it("still works when the endpoint is down entirely", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const events = [];
    const r = await D.makePacket({ coach, call: stub({ throws: "ECONNREFUSED" }), local: LOCAL, cloud: CLOUD, count: 3, onEvent: (e) => events.push(e) });
    expect(r.tier).toBe("template");
    expect(r.items.length).toBeGreaterThan(0);
    expect(coach.snapshot().stats.localCalls).toBeGreaterThan(0); // the failed call is metered, not swallowed
    expect(coach.snapshot().stats.errors).toBeGreaterThan(0);      // and counted as a transport error…
    expect(coach.snapshot().stats.rejected).toBe(0);               // …not as a question the validator refused
    expect(coach.snapshot().stats.cloudCalls).toBe(0);
  });

  it("escalates only the flagged item, and a cloud agreement marks it verified", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const hard = ITEM({ topic: "calculus", stem: "Differentiate f(x) = x^3 ln x with respect to x.", options: ["3x^2 ln x + x^2", "3x^2 ln x", "x^3 / x", "3x^2 ln x + x^3"], answer: 0, why: "Product rule: the second term is x^3 * (1/x) = x^2, and dropping it is the usual slip.", difficulty: 5, needsCloud: true });
    const call = stub({ writer: packet([ITEM(), hard]), solver: JSON.stringify({ answer: 0, worked: "d/dx[x^3 ln x] = 3x^2 ln x + x^3 * (1/x) = 3x^2 ln x + x^2.", confidence: 0.9 }) });
    const events = [];
    const r = await D.makePacket({ coach, call, local: LOCAL, cloud: CLOUD, count: 2, onEvent: (e) => events.push(e) });
    expect(r.cloudCalls).toBe(1);
    expect(r.items.find((x) => x.topic === "calculus").verified).toBe("cloud");
    expect(r.items.find((x) => x.topic === "calculus").worked).toMatch(/3x\^2 ln x/);
    const types = events.map((e) => e.type);
    expect(types).toContain("delegated");
    expect(types).toContain("solved");
    // the routine item was never sent out
    expect(events.filter((e) => e.type === "delegated")).toHaveLength(1);
    expect(coach.snapshot().stats.cloudCalls).toBe(1);
  });

  it("retires the question when the cloud disagrees — it will not guess with the learner's time", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const hard = ITEM({ topic: "calculus", stem: "Differentiate f(x) = x^3 ln x with respect to x.", options: ["3x^2 ln x + x^2", "3x^2 ln x", "x^3 / x", "3x^2 ln x + x^3"], answer: 0, why: "Product rule on x^3 and ln x.", difficulty: 5, needsCloud: true });
    const call = stub({ writer: packet([ITEM(), hard]), solver: JSON.stringify({ answer: 1, worked: "Only the derivative of x^3 times ln x survives: 3x^2 ln x.", confidence: 0.5 }) });
    const events = [];
    const r = await D.makePacket({ coach, call, local: LOCAL, cloud: CLOUD, count: 2, onEvent: (e) => events.push(e) });
    expect(r.retired).toBe(1);
    expect(r.items.find((x) => x.topic === "calculus")).toBeUndefined(); // not served, not silently re-keyed
    expect(events.map((e) => e.type)).toContain("retired");
    const stored = coach.snapshot().items.find((x) => x.topic === "calculus");
    expect(stored.status).toBe("retired");
    expect(stored.review).toMatchObject({ fromText: "3x^2 ln x + x^2", toText: "3x^2 ln x" });
    expect(coach.snapshot().notes.map((n) => n.text).join(" ")).toMatch(/Retired/i);
  });

  it("does nothing in the cloud when no cloud entry is configured", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const call = stub({ writer: packet([ITEM({ needsCloud: true, difficulty: 5 })]) });
    const r = await D.makePacket({ coach, call, local: LOCAL, cloud: null, count: 1 });
    expect(r.cloudCalls).toBe(0);
    expect(r.items.length).toBeGreaterThan(0);
    expect(call.seen.every((c) => c.name === LOCAL.name)).toBe(true);
  });
});

describe("planToday and the script", () => {
  it("plans a calibration set for a learner with no history", () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const plan = D.planToday(coach);
    expect(plan.items).toBeGreaterThanOrEqual(3);
    expect(plan.items).toBeLessThanOrEqual(8);
    expect(plan.reason).toMatch(/No data yet|calibration/i);
    expect(plan.chess).toBeTruthy();
  });

  it("leads with the weakest topics and re-drills a missed chess motif", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const ing = coach.ingestPacket({
      items: [
        ITEM({ topic: "probability", stem: "Two fair dice are rolled. What is the probability the sum is 7?", options: ["1/6", "1/12", "1/36", "7/36"], answer: 0, why: "Six ordered pairs out of 36 make 7, so 6/36 = 1/6." }),
        ITEM({ topic: "physics", stem: "A 2 kg mass moves at 3 m/s. What is its kinetic energy?", options: ["9 J", "6 J", "18 J", "12 J"], answer: 0, why: "KE = 1/2 m v^2 = 0.5 * 2 * 9 = 9 J; forgetting the half gives 18." }),
      ],
      tier: "local",
    });
    for (const it of ing.accepted) coach.recordAnswer({ itemId: it.id, ok: false, ms: 900, chosen: 1 });
    const plan = D.planToday(coach);
    expect(plan.focus.map((f) => f.topic)).toEqual(expect.arrayContaining(["probability", "physics"]));
    expect(plan.reason).toMatch(/weakest/i);
    // and the script the local follows mentions both jobs the user asked for
    const { text } = D.scriptFor(coach, 4);
    expect(text).toMatch(/multiple-choice/i);
    expect(text).toMatch(/chess/i);
    expect(text).not.toContain("{{count}}"); // the template is filled before it is sent
    expect(text).toMatch(/\b4\b/);
  });
});

describe("routing and parsing helpers", () => {
  it("picks the local writer and the cloud coder out of the keystore, by role", () => {
    const rows = [{ id: "a", name: "Local Qwen4", url: "http://127.0.0.1:8080/v1", local: true }, { id: "b", name: "Coder", url: "http://127.0.0.1:20128/v1" }, { id: "c", name: "Gemini", url: "https://generativelanguage.googleapis.com/v1beta" }];
    const keystore = { list: () => rows };
    const settings = { get: () => ({ pipeline: { roles: { local: "a", coder: "b", chat: "c" } } }) };
    const { isLocalModelEntry } = require(path.join(appRoot, "electron", "local-model.cjs"));
    const picked = D.pickEntries({ keystore, settings, isLocalEntry: isLocalModelEntry });
    expect(picked.local.id).toBe("a");
    expect(picked.cloud.id).toBe("b"); // "my coder is cloud": the coder role is the escalation target
  });

  it("falls back to whatever is configured when the roles are unset", () => {
    const rows = [{ id: "z", name: "Only entry", url: "https://api.openai.com/v1" }];
    const { isLocalModelEntry } = require(path.join(appRoot, "electron", "local-model.cjs"));
    const picked = D.pickEntries({ keystore: { list: () => rows }, settings: { get: () => ({}) }, isLocalEntry: isLocalModelEntry });
    expect(picked.cloud.id).toBe("z");
    expect(picked.local).toBeFalsy();
  });

  it("extracts JSON out of the prose a real model wraps around it", () => {
    expect(D.extractJson('Sure! Here is the packet:\n```json\n{"items":[{"a":1}]}\n```\nHope that helps.')).toEqual({ items: [{ a: 1 }] });
    expect(D.extractJson('{"items":[]}').items).toEqual([]);
    expect(D.extractJson("no json here")).toBeNull();
    expect(D.extractJson("{\"broken\": ")).toBeNull();
    expect(D.extractJson(null)).toBeNull();
  });

  it("names the pattern behind each motif so the explanation is not generic", () => {
    expect(D.MOTIF_WORDS["knight fork"]).toMatch(/two targets/);
    expect(D.MOTIF_WORDS["pin"]).toMatch(/cannot legally move/);
    expect(Object.keys(D.MOTIF_WORDS).length).toBeGreaterThan(8);
  });

  it("narrates a solved puzzle from the local model, and degrades to static text without one", async () => {
    const coach = new CoachStore(tmp(), { now: () => NOW });
    const puzzle = { theme: "mate", plies: 1, motif: "back rank / mate", san: "Ra8#", givesCheck: true, fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1" };
    const withModel = await D.narrateChess({ coach, call: stub({ writer: "Back rank again: your rook found the only file the king could not leave." }), local: LOCAL, puzzle, ok: true });
    expect(withModel.tier).toBe("local");
    expect(withModel.text).toMatch(/back rank|file|king/i);
    const withoutModel = await D.narrateChess({ coach, call: null, local: null, puzzle, ok: true });
    expect(withoutModel.tier).toBe("static");
    expect(withoutModel.text).toMatch(/back rank|undefended|king/i);
    const broken = await D.narrateChess({ coach, call: stub({ throws: "socket hang up" }), local: LOCAL, puzzle, ok: false });
    expect(broken.tier).toBe("static");
    expect(broken.text.length).toBeGreaterThan(20);
  });
});
