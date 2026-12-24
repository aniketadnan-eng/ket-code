"use strict";

/* coach-director.cjs — the script that runs your local model as the writer and the cloud as
 * the solver. Deterministic JavaScript drives it end to end; the models only fill in text.
 *
 * Why this shape, given your hardware (swift-qwen4 on an RTX 5060 Laptop):
 *   • structured JSON ~187 tok/s vs conversation ~67 tok/s  → packets are requested as JSON
 *     and the writer prompt is a script with a schema, not a chat.
 *   • prefill ~4013 tok/s  → the whole personal-data block goes in EVERY call. No summarising,
 *     no context budget anxiety: 6k tokens of "how you think" costs about 1.5 s here.
 *   • 66 tok/s decode means long local prose is the expensive thing, so local answers are
 *     capped (maxTokens) and only the few steps that need depth are sent out to the cloud.
 *
 * The three failure modes this guards: a malformed packet (validate + one repair retry),
 * a model that invents a wrong answer key (cloud verification pass), and no model at all
 * (template bank, so the UI always has a question). */

const { validateItem, needsCloud, DEFAULT_SCRIPT } = require("./coach.cjs");

/**
 * These models are driven through providers.cjs, whose message shape is {role, text}
 * (openaiBody reads m.text; geminiBody folds system messages into systemInstruction).
 * The system line is passed both ways so the OpenAI and Gemini protocols behave the same.
 */
function withSystem(messages, system, opts = {}) {
  return { messages: [{ role: "system", text: system }, ...messages], system, ...opts };
}

const extractJson = (text) => {
  const { repairJson, tryParseJson } = require("./engine/parse.cjs");
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const direct = tryParseJson(repairJson(raw));
  if (direct && typeof direct === "object") return direct;
  const start = raw.indexOf("{");
  if (start < 0) return null;
  const { findBalancedJson } = require("./engine/parse.cjs");
  const end = findBalancedJson(raw, start); // returns the exclusive end offset
  if (end <= start) return null;
  const obj = tryParseJson(repairJson(raw.slice(start, end)));
  return obj && typeof obj === "object" ? obj : null;
};

/** Fill the script's placeholders and pin the difficulty to what you can actually do. */
function scriptFor(coach, count) {
  const snap = coach.snapshot();
  const avg = snap.topics.length ? snap.topics.reduce((a, t) => a + t.mastery, 0) / snap.topics.length : 0.4;
  const lo = avg > 0.7 ? 3 : avg > 0.45 ? 2 : 1;
  const hi = Math.min(5, lo + 2);
  const script = coach.scriptGet().script || DEFAULT_SCRIPT;
  return { text: script.replace(/\{\{count\}\}/g, String(count)).replace(/\{\{difficultyRange\}\}/g, `${lo}-${hi}`), lo, hi };
}

/** One line of intent, shown in the UI before a single token is spent. */
function planToday(coach, { chess = 3 } = {}) {
  const s = coach.snapshot();
  const focus = s.weakTopics.length ? s.weakTopics : s.topics.slice(0, 3);
  const motifMisses = Object.entries(s.chess.missesByMotif || {}).sort((a, b) => b[1] - a[1]).slice(0, 2);
  return {
    items: Math.max(3, Math.min(8, 8 - Math.round((s.activity?.last40 || 0) / 6))),
    chess,
    focus: focus.map((t) => ({ topic: t.name, mastery: t.mastery, reps: t.reps })),
    motifs: motifMisses.map(([m, n]) => ({ motif: m, misses: n })),
    reason: !s.topics.length
      ? "No data yet — the first packet is a calibration set."
      : `${focus.map((t) => `${t.name} ${Math.round(t.mastery * 100)}%`).join(", ")} are weakest, so they lead today${motifMisses.length ? `, and we re-drill ${motifMisses.map(([m]) => m).join(" + ")}` : ""}.`,
  };
}

/**
 * Ask the local writer for a packet. `call(entry, payload)` is injected so this is testable
 * without a provider, and so main.cjs can route it through providers.completeWithFallback.
 */
async function makePacket({ coach, call, local, cloud, count = 4, onEvent = () => {}, signal, extra = "" } = {}) {
  const { text: script, lo, hi } = scriptFor(coach, count);
  const learner = coach.learnerBlock();
  const base = [
    script,
    "",
    "LEARNER DATA (authoritative — do not invent facts about this person):",
    learner,
    extra ? `\nALSO NOTE: ${extra}` : "",
    `Target difficulty band today: ${lo}-${hi}.`,
    `Return exactly ${count} items as one JSON object.`,
  ].filter(Boolean).join("\n");

  const askLocal = async (messages) => {
    localCalls += 1;
    onEvent({ type: "local-request", messages, count });
    try {
      const res = await call(local, withSystem(messages, "You output a single JSON object and nothing else.", { temperature: 0.7, maxTokens: 1400, signal, purpose: "coach-packet" }));
      coach.recordModelCall({ tier: "local", ok: Boolean(res && res.text) });
      onEvent({ type: "local-reply", text: String(res?.text ?? "").slice(0, 4000) });
      return res;
    } catch (e) {
      // A dead endpoint is an expected condition, not a crash: llama.cpp can be unloaded, the
      // port can be taken, the model can be mid-reload. Record it and hand back nothing, so the
      // repair pass and then the template bank take over and the learner still gets questions.
      coach.recordModelCall({ tier: "local", ok: false });
      onEvent({ type: "error", text: `local writer failed: ${String(e && e.message || e).slice(0, 200)}` });
      return { text: "" };
    }
  };

  let localCalls = 0;
  let messages = [{ role: "user", text: base }];
  let res = await askLocal(messages);
  let parsed = extractJson(res?.text || "");
  let ingested = coach.ingestPacket({ items: Array.isArray(parsed?.items) ? parsed.items : [], tier: "local", note: "packet" });

  // Self-repair: hand the validator's complaints straight back to the same model.
  if (!ingested.accepted.length) {
    const why = (ingested.rejected[0]?.errors || ["no usable items in the reply"]).join("; ");
    onEvent({ type: "repair", why });
    messages = [
      { role: "user", text: base },
      { role: "assistant", text: String(res?.text ?? "").slice(0, 3000) },
      { role: "user", text: `That failed validation: ${why}. Fix it. Remember: 4 distinct non-empty options per item, one correct answer index 0-3, and a 1-3 sentence explanation. Return only JSON.` },
    ];
    res = await askLocal(messages);
    parsed = extractJson(res?.text || "");
    ingested = coach.ingestPacket({ items: Array.isArray(parsed?.items) ? parsed.items : [], tier: "local", note: `repaired: ${why}` });
  }

  // Nothing usable twice running → template bank, so the session still happens.
  if (!ingested.accepted.length) {
    const made = coach.templatePacket(count);
    onEvent({ type: "fallback", made: made.length });
    return { items: made, tier: "template", localCalls, cloudCalls: 0, note: "model packet failed validation; used the built-in bank" };
  }

  const escalated = await verifyHardItems({ coach, call, cloud, items: ingested.accepted, onEvent, signal });
  return {
    items: ingested.accepted.filter((i) => i.status !== "retired"),
    tier: "local", localCalls, cloudCalls: escalated.cloudCalls, retired: escalated.retired,
    note: parsed?.note ? String(parsed.note).slice(0, 200) : "",
  };
}

/**
 * The escalation the user asked for: the local writer marks the few items it is not sure it
 * solved correctly, and each one is handed to the cloud coder to solve independently.
 * Disagreement is resolved in the learner's favour only when the cloud shows the work.
 */
async function verifyHardItems({ coach, call, cloud, items, onEvent = () => {}, signal } = {}) {
  let cloudCalls = 0;
  let retired = 0;
  if (!cloud || !Array.isArray(items)) return { cloudCalls, retired };
  for (const item of items) {
    const flag = item.needsCloud || needsCloud(item);
    if (!flag) continue;
    onEvent({ type: "delegated", topic: item.topic, stem: item.stem.slice(0, 80) });
    const prompt = [
      "Solve this multiple-choice question yourself. Do not look for a trick; show the steps.",
      `Question: ${item.stem}`,
      `Options: ${item.options.map((o, i) => `${i}. ${o}`).join(" | ")}`,
      "Answer with JSON only: {\"answer\": <index 0-3>, \"worked\": \"<2-4 lines of working>\", \"confidence\": 0-1}",
    ].join("\n");
    // Deliberately no personal data here: providers.sanitizeCloudRequest strips profile text
    // from cloud calls anyway, and a solver does not need to know who is asking.
    let res = null;
    try {
      res = await call(cloud, withSystem([{ role: "user", text: prompt }], "You are a careful maths and reasoning solver.", { temperature: 0.2, maxTokens: 700, signal, purpose: "coach-solver" }));
    } catch (e) {
      // No verification right now. Keep the writer's key rather than retiring a good question —
      // the item stays unverified, which the UI shows, and the cloud is retried on the next packet.
      coach.recordModelCall({ tier: "cloud", ok: false });
      onEvent({ type: "error", text: `cloud solver failed: ${String(e && e.message || e).slice(0, 200)}` });
      continue;
    }
    cloudCalls += 1;
    coach.recordModelCall({ tier: "cloud", ok: Boolean(res && res.text) });
    const verdict = extractJson(res?.text || "");
    const idx = Number(verdict?.answer);
    onEvent({ type: "solved", topic: item.topic, index: idx, worked: String(verdict?.worked || "").slice(0, 500) });
    if (!Number.isInteger(idx) || idx < 0 || idx > 3) continue;
    if (idx === item.answer) {
      // Two independent models agree, and the solver never saw which option was keyed.
      item.verified = "cloud";
      item.worked = String(verdict?.worked || "").slice(0, 600);
    } else {
      // Disagreement means one of them is wrong and we cannot tell which. Serving a coin-flip
      // key to a learner is worse than serving one question fewer, so the item is retired.
      item.status = "retired";
      item.review = { from: item.answer, to: idx, fromText: item.options[item.answer], toText: item.options[idx], worked: String(verdict?.worked || "").slice(0, 600) };
      retired += 1;
      onEvent({ type: "retired", topic: item.topic, stem: item.stem.slice(0, 80), from: item.review.fromText, to: item.review.toText });
      coach.note(`Retired a ${item.topic} question: the local writer keyed "${item.review.fromText}" but the cloud solver answered "${item.review.toText}". Not going to guess with your revision time.`, "architecture");
    }
    coach.persist();
  }
  return { cloudCalls, retired };
}

/** Chess narration — the local model's job is to explain, never to decide legality. */
const MOTIF_WORDS = {
  "hanging piece": "an undefended piece — count defenders before you take, and before you leave something on a square",
  "pin": "a pin: the piece in front cannot legally move, so it stops protecting anything",
  "knight fork": "a knight fork: two targets, one move, and knights cannot be blocked",
  "fork": "a fork: one piece attacking two targets at once",
  "skewer": "a skewer: hit the valuable piece first and take what is exposed when it moves",
  "mate in one": "mate in one: check every escape square before you commit",
  "mate in one (two ways)": "mate in one — two routes work here, take the safest",
  "queen check mate net": "a queen check that takes away flight squares rather than the king itself",
  "knight check mate net": "a knight check that corners the king, usually with a pawn covering the escape",
  "rook lift mate": "a rook lifted to the rank or file that the king needs to stay on",
  "sacrifice to deflect": "a deflection sacrifice: lure the defender away from the square it was guarding",
  "capture to clear the line": "a capture that opens a line for the piece that actually mates",
  "bishop sacrifice": "a bishop sacrifice on the castled king's shelter",
  "back rank / mate": "the back rank: the king's own pawns seal it in",
  "open file / rook lift": "control an open file — the rook that reaches the 7th usually wins",
  "quiet key move": "a quiet move: nothing is attacked yet, but every defence is already too slow",
};

async function narrateChess({ coach, call, local, puzzle, ok, hint = false, onEvent = () => {}, signal } = {}) {
  const words = MOTIF_WORDS[puzzle?.motif] || puzzle?.motif || "a basic tactic";
  const staticText = ok
    ? `That was ${words}. You found it${puzzle.givesCheck ? " with a check, so the reply was forced" : ""}.`
    : `The idea here is ${words}. Look for the move that takes something away from the king rather than giving check for its own sake.`;
  if (!local || !call) return { text: staticText, tier: "static" };
  const prompt = [
    `The learner (Elo ${coach.snapshot().profile.elo}, puzzle Elo ${coach.snapshot().profile.puzzleElo}) just ${ok ? "SOLVED" : "MISSED"} a ${puzzle.theme === "mate" ? `mate-in-${puzzle.plies}` : "win-material"} chess puzzle.`,
    `Pattern: ${puzzle.motif}. Solution: ${puzzle.san}${hint ? " (they asked for a hint first)" : ""}.`,
    ok ? "Say what made it work, in one sentence, and name one sign to look for next time." :
      "Say in two sentences what they probably looked at instead, and the one question to ask themselves. Do not give the solution move again.",
    "Plain sentences. No markdown, no headings.",
  ].join("\n");
  try {
    const res = await call(local, withSystem([{ role: "user", text: prompt }], "You are a chess coach talking to one player. Two sentences maximum.", { temperature: 0.6, maxTokens: 160, signal, purpose: "coach-narration" }));
    coach.recordModelCall({ tier: "local", ok: Boolean(res?.text) });
    const text = String(res?.text || "").trim().replace(/^["']|["']$/g, "");
    if (text.length < 20) return { text: staticText, tier: "static" };
    onEvent({ type: "narrated", text });
    return { text: text.slice(0, 400), tier: "local" };
  } catch {
    return { text: staticText, tier: "static" };
  }
}

/** What the local entry should be handed, resolved once so callers cannot mix tiers. */
function pickEntries({ keystore, settings, isLocalEntry } = {}) {
  const list = typeof keystore?.list === "function" ? keystore.list() : [];
  const roles = settings?.get?.()?.pipeline?.roles || {};
  const byId = (id) => list.find((e) => e.id === id) || null;
  const localEntry = byId(roles.local) || list.find((e) => isLocalEntry(e)) || null;
  const cloudEntry = byId(roles.coder) || byId(roles.chat) || list.find((e) => !isLocalEntry(e) && e.url) || null;
  return { local: localEntry, cloud: cloudEntry, all: list };
}

module.exports = { makePacket, planToday, scriptFor, verifyHardItems, narrateChess, pickEntries, extractJson, MOTIF_WORDS };
