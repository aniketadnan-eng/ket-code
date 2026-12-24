"use strict";

/* coach.cjs — the store that knows how you think.
 *
 * Division of labour (this is the whole architecture):
 *   • JS owns truth: Elo, mastery, intervals, what you missed, the chess position.
 *   • The LOCAL model (swift-qwen4) is the writer: it turns your data into questions.
 *     Structured JSON is its fast mode (~187 tok/s vs ~67 conversational), and 4k tok/s
 *     prefill makes "read my whole history again" cheap, so the packet prompt carries it.
 *   • The CLOUD models are solvers: they get a call only when a step needs depth
 *     (symbolic maths, a proof, a long derivation) or when the local packet failed validation.
 *
 * Everything the LLM proposes passes through validateItem() before it can touch your stats,
 * so a bad generation degrades to a template question instead of corrupting your schedule. */

const fs = require("node:fs");
const path = require("node:path");

const SRS_INTERVALS = [1, 2, 4, 7, 14, 30, 60];   // days, same ladder the Study store uses
const TOPIC_KEYS = ["algebra", "calculus", "combinatorics", "logic", "physics", "chess-tactics", "vocabulary", "memory"];
const DEFAULT_SCRIPT = [
  "You are the question writer for one person. Follow the script exactly.",
  "1. Read the learner data block: weak topics, what they missed, their traits, their Elo.",
  "2. Write {{count}} multiple-choice questions. One question per weakness, ordered worst first.",
  "2b. If the learner missed a chess pattern, include one question about THAT pattern (topic",
  "    chess-tactics, and set \"motif\" to the pattern name) — a missed puzzle must come back",
  "    as words, not only as another puzzle.",
  "3. Difficulty: 1 = recall, 3 = apply, 5 = transfer. Stay within {{difficultyRange}}.",
  "4. Every question needs exactly 4 options, ONE correct answer, and a `why` of 1-3 sentences",
  "   that names the misconception behind the best wrong answer.",
  "5. Distractors must be real mistakes (off-by-one, sign error, unit error, right formula wrong",
  "   substitution) — never joke options, never 'all of the above'.",
  "6. Set `needsCloud: true` only if solving it requires algebra a small model gets wrong",
  "   (multi-step equations, proofs, unit conversions with substitution).",
  "7. Return ONLY a JSON object: {\"items\":[{\"topic\",\"stem\",\"options\":[4 strings],",
  "   \"answer\":0-3,\"why\",\"difficulty\":1-5,\"needsCloud\":bool}]} with no prose around it.",
].join("\n");

/** The shape of a fresh coach.json — one place, used by load() and reset(). */
const defaults = (now) => ({
  profile: { elo: 800, puzzleElo: 750, startedAt: now, lastNoteDay: 0 },
  topics: {},
  items: [],
  log: [],
  packets: [],
  traits: {},
  notes: [],
  chess: { games: 0, wins: 0, draws: 0, losses: 0, puzzlesSeen: 0, puzzlesSolved: 0, missesByMotif: {}, streak: 0, best: 0 },
  game: null,
  puzzle: null,
  stats: { localCalls: 0, cloudCalls: 0, validated: 0, rejected: 0, fallbacks: 0, errors: 0 },
  script: DEFAULT_SCRIPT,
});

const writeJsonAtomic = (file, obj) => {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
};

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const colorToPlayIsPlayer = (st, g) => st.turn === g.color;
const dayMs = 86400000;

/* Fallback questions, used only when a model packet fails validation. Each entry is a
   complete item (stem, options, answer, explanation together) and the answers here are
   checked by hand: 3x−7=2x+5 → x=12, C(5,2)=10, C(6,2)=15, d/dx(x³·ln x)=3x²·ln x + x².
   `why` names the specific misconception, because that is what the UI shows after a miss. */
const TEMPLATE_BANK = {
  algebra: [
    { stem: "Solve 3x − 7 = 2x + 5 for x.", options: ["x = 12", "x = 2", "x = −12", "x = 1/2"], answer: 0, difficulty: 2, why: "Move the x terms one way and the numbers the other: 3x − 2x = 5 + 7, so x = 12. The classic miss is 2x − 3x instead of 3x − 2x, which lands on −12." },
    { stem: "Factor x² − 9 completely.", options: ["(x − 3)(x + 3)", "(x − 3)²", "(x − 9)(x + 1)", "x(x − 9)"], answer: 0, difficulty: 2, why: "A difference of two squares: a² − b² = (a − b)(a + b) with b = 3. Choosing (x − 3)² means importing the pattern for a² − 2ab + b², which needs an x term that is not there." },
    { stem: "If 2(x − 3) = 10, what is x?", options: ["8", "7", "4", "2"], answer: 0, difficulty: 2, why: "Either divide by 2 first (x − 3 = 5) or distribute (2x − 6 = 10); both give 8. Forgetting that the 2 multiplies the whole bracket gives 2x − 3 = 10 and x = 6.5." },
  ],
  calculus: [
    { stem: "What is d/dx of x³·ln x?", options: ["3x²·ln x + x²", "3x²·ln x", "x³/x", "3x² + 1/x"], answer: 0, difficulty: 3, why: "Product rule: (3x²)(ln x) + (x³)(1/x) = 3x²·ln x + x². Dropping the second term is the common slip — it is the part where the derivative of ln x does the work." },
    { stem: "What is lim(x→0) of (sin x)/x?", options: ["1", "0", "∞", "undefined"], answer: 0, difficulty: 2, why: "The standard limit: sin x ≈ x near 0, so the ratio tends to 1. Answering 0 comes from plugging in the numerator alone." },
    { stem: "Evaluate ∫ 2x dx.", options: ["x² + C", "2x² + C", "x + C", "2 + C"], answer: 0, difficulty: 2, why: "Raise the power and divide by it: 2·x²/2 = x², plus the constant. Forgetting the division by the new power gives 2x²." },
  ],
  combinatorics: [
    { stem: "In how many orders can 3 distinct books be placed on a shelf?", options: ["6", "3", "9", "27"], answer: 0, difficulty: 1, why: "3! = 3·2·1 = 6. Answering 3 counts only the choices for one position." },
    { stem: "What is C(5,2), the number of 2-element subsets of 5?", options: ["10", "20", "15", "25"], answer: 0, difficulty: 2, why: "5·4/2! = 10. Getting 20 means you counted P(5,2) — order-sensitive — by forgetting to divide by 2!." },
    { stem: "A committee of 2 is chosen from 6 people. How many committees are possible?", options: ["15", "30", "12", "36"], answer: 0, difficulty: 2, why: "C(6,2) = 6·5/2 = 15. A committee has no order, so 30 = P(6,2) double-counts each pair." },
  ],
  logic: [
    { stem: "What is the contrapositive of p → q?", options: ["¬q → ¬p", "¬p → ¬q", "q → p", "p ∧ ¬q"], answer: 0, difficulty: 2, why: "Negate both parts and swap them: ¬q → ¬p, which is equivalent to the original. ¬p → ¬q is the inverse (the fallacy form), and q → p is the converse." },
    { stem: "¬(p ∧ q) is equivalent to which of these?", options: ["¬p ∨ ¬q", "¬p ∧ ¬q", "p ∨ q", "¬p → q"], answer: 0, difficulty: 2, why: "De Morgan: negating a conjunction gives a disjunction of negations. Keeping ∧ is the usual error." },
    { stem: "The implication p → q is false only when…", options: ["p is true and q is false", "p is false and q is true", "both are false", "both are true"], answer: 0, difficulty: 2, why: "A conditional fails only when the antecedent holds and the consequent does not. Everything else, including a false p, makes it true." },
  ],
  physics: [
    { stem: "What are the SI units of acceleration?", options: ["m/s²", "m/s", "m·s", "s/m"], answer: 0, difficulty: 1, why: "Acceleration is change in velocity per second, and velocity is m/s, so m/s ÷ s = m/s². m/s is velocity." },
    { stem: "Newton's second law is correctly stated as…", options: ["F = ma", "F = mv", "E = mc²", "F = m/a"], answer: 0, difficulty: 1, why: "Net force equals mass times acceleration. mv is momentum, not force — confusing the two is the typical miss." },
    { stem: "Kinetic energy depends on speed how?", options: ["as v²", "as v", "as √v", "as 1/v"], answer: 0, difficulty: 2, why: "KE = ½mv², so doubling speed quadruples energy. Momentum is what scales linearly with v." },
  ],
  vocabulary: [
    { stem: "'Candid' is closest in meaning to…", options: ["frank", "timid", "verbose", "witty"], answer: 0, difficulty: 2, why: "Candid means open and honest in speech. 'Verbose' confuses how much someone says with how directly they say it." },
    { stem: "'Sparse' is most nearly the opposite of…", options: ["abundant", "thin", "scarce", "bare"], answer: 0, difficulty: 2, why: "Sparse means thinly scattered, so its opposite is plentiful. 'Thin' and 'scarce' are synonyms, which is the trap here." },
    { stem: "'Mitigate' means…", options: ["lessen", "delay", "confirm", "punish"], answer: 0, difficulty: 2, why: "To mitigate is to make something less severe. 'Delay' mistakes reducing the harm for changing the timing." },
  ],
  "chess-tactics": [
    { stem: "A knight that attacks two enemy pieces at once is called a…", options: ["fork", "pin", "skewer", "deflection"], answer: 0, difficulty: 1, motif: "knight fork", why: "A fork is one piece hitting two targets simultaneously; a pin stops a piece from moving, and a skewer hits the more valuable piece first." },
    { stem: "A piece cannot move without exposing its own king. That piece is…", options: ["pinned", "skewered", "overloaded", "deflected"], answer: 0, difficulty: 1, motif: "pin", why: "That is the definition of a pin. It matters because a pinned defender stops defending — which is why captures against it often win." },
    { stem: "Before playing a move that claims mate in one, you have to…", options: ["count every square the king can escape to", "count your attacking pieces", "check the moving piece is defended", "look for a second check"], answer: 0, difficulty: 1, motif: "mate in one", why: "Mate is about the king's squares, not how many pieces attack it. Count the escapes first; a check that leaves one is only a check." },
    { stem: "A piece that loses material straight away because nothing defends it is…", options: ["hanging", "pinned", "forked", "blockaded"], answer: 0, difficulty: 1, motif: "hanging piece", why: "Hanging means undefended. Count defenders before you leave a piece on a square, and before you take with a piece that can recapture." },
    { stem: "Back-rank mate works mainly because the king…", options: ["has no flight square", "is in the centre", "has too many defenders", "castled late"], answer: 0, difficulty: 2, motif: "back rank / mate", why: "The pawns in front of the king leave no escape square, so a rook or queen on the last rank is mate. Making a flight square ('luft') is the fix." },
  ],
  general: [
    { stem: "Which of these numbers is prime?", options: ["17", "21", "27", "33"], answer: 0, difficulty: 1, why: "17 has no divisors but 1 and itself; 21 = 3·7, 27 = 3³, 33 = 3·11. Odd does not mean prime, which is the trap." },
    { stem: "Write 0.15 as a fraction in lowest terms.", options: ["3/20", "15/10", "3/5", "1/15"], answer: 0, difficulty: 2, why: "0.15 = 15/100 = 3/20 after dividing by 5. Stopping at 15/100 or writing 15/10 is the usual error." },
    { stem: "What is the area of a triangle with base b and height h?", options: ["½bh", "bh", "2bh", "½(b + h)"], answer: 0, difficulty: 1, why: "A triangle is half the rectangle it fits in, so ½bh. Forgetting the half is the common slip." },
  ],
};

// ---------------------------------------------------------------- validation
/** One item, as the UI and the schedule can consume it. Returns {ok:true,item} or {ok:false,errors[]}. */
function validateItem(raw, { topics = null } = {}) {
  const errors = [];
  const item = raw && typeof raw === "object" ? raw : {};
  const stem = String(item.stem ?? "").trim();
  if (stem.length < 12) errors.push("stem is empty or too short to be a question");
  const options = Array.isArray(item.options) ? item.options.map((o) => String(o ?? "").trim()) : [];
  if (options.length !== 4) errors.push(`needs exactly 4 options, got ${options.length}`);
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) errors.push("options must be distinct");
  if (options.some((o) => !o)) errors.push("no option may be blank");
  if (options.some((o) => /all of the above|none of the above/i.test(o))) errors.push("banned distractor: all/none of the above");
  const answer = Number(item.answer);
  if (!Number.isInteger(answer) || answer < 0 || answer > 3) errors.push(`answer index must be 0-3, got ${item.answer}`);
  const why = String(item.why ?? "").trim();
  if (why.length < 12) errors.push("why/explanation missing — the learner needs the reason, not just the letter");
  const difficulty = clamp(Number(item.difficulty) || 3, 1, 5);
  const topic = String(item.topic ?? "general").trim().toLowerCase().slice(0, 40) || "general";
  if (topics && !topics.has(topic) && topic !== "general") { /* new topics are allowed, they just start at 0 mastery */ }
  return errors.length ? { ok: false, errors } : {
    ok: true,
    item: {
      topic, stem, options, answer, why, difficulty,
      needsCloud: item.needsCloud === true || needsCloud({ topic, stem, difficulty, why }),
      motif: String(item.motif ?? "").slice(0, 40) || null,
    },
  };
}

/** The cloud-escalation heuristic. Local first; maths that a 35B model fumbles goes out. */
function needsCloud({ topic = "", stem = "", difficulty = 3, why = "" }) {
  const t = `${topic} ${stem} ${why}`.toLowerCase();
  // Steps a 35B model reliably fumbles: symbolic manipulation with several moves, or anything
  // where an intermediate line must be true for the conclusion to hold.
  if (/(prove that|by induction|contradiction|pigeonhole|eigenvalue|matrix inverse|simultaneous|laplace|integrating factor|partial fraction|congruence|modular arithmetic|law of total probability)/.test(t)) return true;
  // Routine single-step calculus or one linear equation stays local — that is what the local
  // model is good at, and every needless cloud call is latency the learner pays for.
  if (/(solve for|simplify|evaluate the|how many ways|probability that|expectation|logarithm|integrat|derivativ|system of equations)/.test(t) && Number(difficulty) >= 4) return true;
  if (/(kinematic|projectile|circuit|moment of inertia|half-life|stoichiometr|redox)/.test(t) && Number(difficulty) >= 3) return true;
  return false;
}

// ---------------------------------------------------------------- store
class CoachStore {
  constructor(dir, { now = () => Date.now() } = {}) {
    this.dir = dir;
    this.now = now;
    this.file = path.join(dir, "coach.json");
    this.data = this.load();
  }

  load() {
    const base = defaults(this.now());
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(this.file, "utf8")); } catch { raw = null; }
    const d = raw && typeof raw === "object" ? raw : {};
    return {
      ...base,
      profile: { ...base.profile, ...(d.profile || {}) },
      topics: d.topics && typeof d.topics === "object" ? d.topics : {},
      items: Array.isArray(d.items) ? d.items : [],
      log: Array.isArray(d.log) ? d.log : [],
      packets: Array.isArray(d.packets) ? d.packets : [],
      traits: d.traits && typeof d.traits === "object" ? d.traits : {},
      notes: Array.isArray(d.notes) ? d.notes : [],
      chess: { ...base.chess, ...(d.chess || {}) },
      game: d.game || null,
      puzzle: d.puzzle || null,
      stats: { ...base.stats, ...(d.stats || {}) },
      script: typeof d.script === "string" && d.script.trim() ? d.script : DEFAULT_SCRIPT,
    };
  }

  persist() { try { writeJsonAtomic(this.file, this.data); } catch { /* disk full: in-memory still serves the UI */ } }

  reset() {
    this.data = defaults(this.now());
    this.persist();
    return { ok: true, snapshot: this.snapshot() };
  }

  // ---- topics / mastery
  topic(name) {
    const key = String(name || "general").toLowerCase().slice(0, 40) || "general";
    if (!this.data.topics[key]) this.data.topics[key] = { name: key, mastery: 0.35, reps: 0, correct: 0, lapses: 0, ease: 2.5, interval: 0, dueAt: 0, lastAt: 0 };
    return this.data.topics[key];
  }

  /** Wilson-ish mastery: a single miss on one rep must not read the same as one miss on forty. */
  recomputeMastery(t) {
    const n = t.reps;
    if (!n) return t.mastery;
    const z = 1.0; // ~85% confidence
    const ph = t.correct / n;
    const den = 1 + z * z / n;
    const centre = (ph + z * z / (2 * n)) / den;
    const spread = z * Math.sqrt((ph * (1 - ph) + z * z / (4 * n)) / n) / den;
    t.mastery = Math.round(clamp(centre - spread, 0, 1) * 100) / 100;
    return t.mastery;
  }

  // ---- answering
  recordAnswer({ itemId, ok, ms = 0, hinted = false, chosen = null, source = "mcq" } = {}) {
    const item = this.data.items.find((x) => x.id === itemId);
    if (!item) return { ok: false, error: "unknown item" };
    const t = this.topic(item.topic);
    const at = this.now();
    item.hits = (item.hits || 0) + (ok ? 1 : 0);
    item.misses = (item.misses || 0) + (ok ? 0 : 1);
    item.lastAt = at;
    if (!ok) { item.lastWrongAt = at; item.wrongChoices = [...new Set([...(item.wrongChoices || []), chosen])].filter((x) => x != null).slice(-4); }
    // Spaced repetition: right answers move up the ladder, wrong ones collapse to today+1.
    t.reps += 1;
    if (ok) t.correct += 1; else { t.lapses += 1; t.ease = clamp(t.ease - 0.2, 1.4, 3.2); }
    const step = ok ? (hinted ? 1 : 2) : 0;
    t.interval = ok
      ? clamp(t.interval + step, 1, SRS_INTERVALS.length - 1)
      : 0;
    t.dueAt = at + SRS_INTERVALS[Math.min(t.interval, SRS_INTERVALS.length - 1)] * dayMs * (ok ? 1 : 0.15);
    t.lastAt = at;
    t.streak = ok ? (t.streak || 0) + 1 : 0;
    this.recomputeMastery(t);
    // Item-level scheduling so a repeated miss comes back sooner and in a different form.
    item.dueAt = t.dueAt;
    item.seen = (item.seen || 0) + 1;
    const knowledge = ok ? (hinted ? 1 : 2) + (item.misses ? 0 : 1) : -1;
    const delta = Math.round(knowledge * (1.6 - t.mastery) * 10) / 10;
    this.data.profile.elo += Math.round(delta * 2);
    this.data.log.push({ at, itemId, ok, ms, hinted, source, topic: item.topic, delta });
    if (this.data.log.length > 4000) this.data.log = this.data.log.slice(-3000);
    this.learnPersonality({ item, ok, ms, hinted, delta });
    this.persist();
    return { ok: true, topic: { ...t }, mastery: t.mastery, delta, dueInDays: SRS_INTERVALS[Math.min(t.interval, SRS_INTERVALS.length - 1)], nextHint: this.nextHintFor(item, ok, hinted) };
  }

  /** A short, human sentence about what just happened. Rendered under the question. */
  nextHintFor(item, ok, hinted) {
    const t = this.topic(item.topic);
    if (!ok && item.misses >= 3) return `You have missed this one ${item.misses} times — I will rebuild it smaller and come back tomorrow.`;
    if (!ok) return `Not yet. ${item.topic} is now at ${Math.round(t.mastery * 100)}% — it returns in a day.`;
    if (hinted) return "Counted as a half-win: you got there with a nudge, so it comes back soon.";
    return `Cold-correct. ${item.topic} → ${Math.round(t.mastery * 100)}%.`;
  }

  // ---- personality learning
  /**
   * Traits are inferred from behaviour, not asked about, and every one carries the evidence
   * that produced it so you can see (and delete) what Ket thinks it knows.
   */
  learnPersonality({ item, ok, ms, hinted }) {
    const tr = this.data.traits;
    const at = this.now();
    const bump = (key, amount, note) => {
      const prev = tr[key] ? tr[key].value : 0.5;
      tr[key] = { value: Math.round(clamp(prev + amount, 0, 1) * 100) / 100, evidence: (tr[key]?.evidence || 0) + 1, updatedAt: at };
      if (note) this.note(note, "traits");
    };
    const numeric = /(=\|\s*\d|solve|evaluate|compute|how many|probability|integral|derivative)/i.test(item.stem);
    if (numeric) {
      const speed = ms && ms < 12000;
      bump("numeric", (ok ? 0.05 : -0.05) + (ok && speed ? 0.02 : 0), ok && speed ? `Fast and right on a numeric question (${Math.round(ms / 1000)}s) — you recall the procedure, you do not re-derive it.` : null);
    } else {
      bump("verbal", ok ? 0.04 : -0.04, null);
    }
    if (hinted) bump("usesHints", 0.08, "You take hints and then answer correctly — so I will keep the hint one step away rather than hidden.");
    else if (!ok) bump("guesses", 0.06, null);
    const afterMiss = this.data.log.filter((l) => !l.ok).length;
    const recent = this.data.log.slice(-12);
    if (!ok && recent.filter((l) => l.ok).length >= 4) bump("persistence", 0.05, `You went ${recent.filter((l) => l.ok).length} right before missing one — you warm up, so I start each session slightly above your level.`);
    if (ok && item.difficulty >= 4) bump("seeksHard", 0.07, "You keep getting the hard ones, so I will stop padding the set with easy recall.");
    if (ms > 45000 && !ok) bump("deliberate", 0.05, "Long thinks that end wrong usually mean a missing prerequisite, not carelessness — I will go one level down.");
    if (at - (this.data.profile.lastNoteDay || 0) > dayMs) {
      this.data.profile.lastNoteDay = at;
      const weakest = Object.values(this.data.topics).sort((a, b) => a.mastery - b.mastery)[0];
      if (weakest) this.note(`Weakest today: ${weakest.name} at ${Math.round(weakest.mastery * 100)}% after ${weakest.reps} reps.`, "daily");
    }
    if (afterMiss && this.data.log.length % 25 === 0) this.note(`${afterMiss} missed answers logged; ${Object.keys(tr).length} behaviour traits tracked.`, "daily");
  }

  note(text, source = "coach") {
    if (!text) return null;
    if (this.data.notes.some((n) => n.text === text)) return null;
    const entry = { at: this.now(), text, source };
    this.data.notes.push(entry);
    if (this.data.notes.length > 60) this.data.notes = this.data.notes.slice(-60);
    return entry;
  }

  dismissNote(text) { this.data.notes = this.data.notes.filter((n) => n.text !== text); this.persist(); return { ok: true }; }

  // ---- scheduling
  dueItems(n = 6) {
    const at = this.now();
    const weak = new Map(Object.values(this.data.topics).map((t) => [t.name, 1 - t.mastery]));
    const pool = this.data.items.filter((i) => i.status !== "retired");
    return pool
      .map((i) => ({ i, w: (weak.get(i.topic) ?? 0.5) + (i.misses ? 0.25 * Math.min(3, i.misses) : 0) + (i.dueAt && i.dueAt <= at ? 0.6 : 0) + Math.random() * 0.05 }))
      .sort((a, b) => b.w - a.w)
      .slice(0, n)
      .map((x) => x.i);
  }

  /** Fill a packet from weak topics when the model gave nothing usable. */
  templatePacket(count = 4) {
    const weak = Object.values(this.data.topics).sort((a, b) => a.mastery - b.mastery);
    const out = [];
    for (let k = 0; k < count; k++) {
      const t = weak[k % Math.max(1, weak.length)];
      const topic = t ? t.name : TOPIC_KEYS[k % TOPIC_KEYS.length];
      const made = this.addTemplateItem(topic, t ? t.mastery : 0.4, k);
      if (made) out.push(made);
    }
    this.data.stats.fallbacks += count;
    this.persist();
    return out;
  }

  /**
   * Fallback questions, used when the model returns nothing usable. Written as complete
   * items (stem + options + answer + explanation together) rather than parallel arrays,
   * because a bank that can misalign an answer with its question is worse than no bank.
   */
  addTemplateItem(topic, mastery, n = 0, { preferMotif = null } = {}) {
    const bank = TEMPLATE_BANK[topic] || TEMPLATE_BANK.general;
    // When a missed chess pattern has a question written for it, use THAT question — the point
    // of the miss is to re-drill the specific idea, not any idea in the topic.
    const wanted = preferMotif
      ? bank.findIndex((x) => x.motif === preferMotif)
      : -1;
    const loose = wanted >= 0 ? wanted : (preferMotif ? bank.findIndex((x) => x.motif && (preferMotif.includes(x.motif) || x.motif.includes(preferMotif))) : -1);
    const seed = bank[loose >= 0 ? loose : n % bank.length];
    // Rotate the correct option so repeats are not positionally guessable.
    const shift = (n + this.data.items.length) % 4;
    const options = [...seed.options];
    const [correct] = options.splice(seed.answer, 1);
    options.splice(shift, 0, correct);
    const added = this.addItem({
      topic,
      stem: seed.stem,
      options,
      answer: shift,
      why: seed.why,
      difficulty: mastery > 0.6 ? Math.min(5, seed.difficulty + 1) : seed.difficulty,
      needsCloud: false,
      motif: seed.motif || null,
      source: "template",
    });
    return added.ok ? added.item : null;
  }

  // ---- item bank
  addItem(raw, { source = "local" } = {}) {
    const v = validateItem(raw);
    if (!v.ok) { this.data.stats.rejected += 1; this.persist(); return { ok: false, errors: v.errors }; }
    const id = `i-${(this.data.items.length + 1).toString(36)}-${(this.now() % 100000).toString(36)}`;
    const item = { id, ...v.item, source, hits: 0, misses: 0, seen: 0, createdAt: this.now(), dueAt: 0, status: "ready" };
    this.data.items.push(item);
    this.topic(item.topic);
    if (this.data.items.length > 800) this.data.items = this.data.items.slice(-600);
    this.data.stats.validated += 1;
    this.persist();
    return { ok: true, item };
  }

  /** Ingest a model-produced packet. Invalid items are returned for the retry prompt. */
  ingestPacket({ items, tier = "local", note = "" }) {
    const accepted = [];
    const rejected = [];
    for (const raw of Array.isArray(items) ? items : []) {
      const r = this.addItem(raw, { source: tier });
      if (r.ok) accepted.push(r.item); else rejected.push({ stem: String(raw?.stem ?? "").slice(0, 60), errors: r.errors });
    }
    const packet = { id: `p-${this.data.packets.length + 1}`, at: this.now(), tier, items: accepted.map((i) => i.id), rejected: rejected.length, note };
    this.data.packets.push(packet);
    if (this.data.packets.length > 60) this.data.packets = this.data.packets.slice(-50);
    this.persist();
    return { packet, accepted, rejected };
  }

  // ---- chess (board truth + ladder)
  chessState() { return { game: this.data.game, puzzle: this.data.puzzle, profile: this.profileChess() }; }
  profileChess() {
    const c = this.data.chess;
    return {
      elo: this.data.profile.elo, puzzleElo: this.data.profile.puzzleElo,
      games: c.games, wins: c.wins, draws: c.draws, losses: c.losses,
      puzzlesSeen: c.puzzlesSeen, puzzlesSolved: c.puzzlesSolved, streak: c.streak, best: c.best,
      missesByMotif: c.missesByMotif,
    };
  }

  recordGameResult({ result, oppElo, moves = 0, reason = "" }) {
    const p = this.data.profile;
    const c = this.data.chess;
    const expected = require("./chess.cjs").expectedScore(p.elo, oppElo);
    const score = result === "win" ? 1 : result === "draw" ? 0.5 : 0;
    const k = moves < 12 ? 18 : 24;
    const delta = Math.round(k * (score - expected));
    p.elo = clamp(p.elo + delta, 400, 2800);
    c.games += 1;
    if (result === "win") c.wins += 1; else if (result === "draw") c.draws += 1; else c.losses += 1;
    c.lastDelta = delta;
    this.note(result === "win" ? `Beat an ${oppElo} player (+${delta}). Your attacks are converting.` : result === "loss" ? `Lost to an ${oppElo} player (${delta}). ${reason || "Most of it was one blunder, which is fixable."} ` : `Held an ${oppElo} player to a draw (${delta}).`, "chess");
    this.persist();
    return { elo: p.elo, delta, expected: Math.round(expected * 100) };
  }

  recordPuzzle({ puzzle, ok, ms = 0, hinted = false }) {
    const p = this.data.profile;
    const c = this.data.chess;
    const band = Array.isArray(puzzle.eloBand) ? puzzle.eloBand : [800, 1200];
    const ref = clamp(Math.round((band[0] + band[1]) / 2) + (puzzle.plies - 1) * 150 + (puzzle.difficulty - 1) * 90, 500, 2400);
    const expected = require("./chess.cjs").expectedScore(p.puzzleElo, ref);
    const score = ok ? (hinted ? 0.6 : 1) : 0;
    const delta = Math.round((hinted ? 14 : 22) * (score - expected));
    p.puzzleElo = clamp(p.puzzleElo + delta, 400, 2800);
    c.puzzlesSeen += 1;
    if (ok) { c.puzzlesSolved += 1; c.streak += 1; c.best = Math.max(c.best || 0, c.streak); }
    else {
      c.streak = 0;
      c.missesByMotif[puzzle.motif] = (c.missesByMotif[puzzle.motif] || 0) + 1;
      // A missed pattern becomes a *question*, not just a lost puzzle: the same motif is
      // drilled verbally until mastery recovers.
      const t = this.topic("chess-tactics");
      t.reps += 1;
      t.lapses += 1;
      t.ease = clamp(t.ease - 0.1, 1.4, 3.2);
      t.interval = 0;
      t.dueAt = this.now() + dayMs * 0.5;
      this.recomputeMastery(t);
      // …and it is added for real, so the claim in the note matches what the queue contains.
      const made = this.addTemplateItem("chess-tactics", t.mastery, c.missesByMotif[puzzle.motif], { preferMotif: puzzle.motif });
      if (made) {
        made.motif = made.motif || puzzle.motif;
        made.dueAt = this.now() + dayMs * 0.5;
        made.fromPuzzle = puzzle.id || null;
        this.persist();
      }
      this.note(made
        ? `Missed a "${puzzle.motif}" puzzle — queued "${made.stem.slice(0, 58)}${made.stem.length > 58 ? "…" : ""}" to re-drill the pattern, due in about twelve hours.`
        : `Missed a "${puzzle.motif}" puzzle — will re-test the pattern tomorrow.`, "chess");
    }
    this.persist();
    return { puzzleElo: p.puzzleElo, delta, streak: c.streak, expected: Math.round(expected * 100) };
  }

  // ---- live chess: the game state lives here, the browser only draws it
  /** Everything the board needs to render, including the legal moves (so the renderer never
   *  reimplements the rules and can never show a move the engine disagrees with). */
  chessView() {
    const chess = require("./chess.cjs");
    const g = this.data.game;
    if (!g) return null;
    const st = chess.fromFen(g.fen);
    const legal = chess.legalMoves(st);
    const stt = chess.status(st);
    // A resigned or adjudicated game is over even though the POSITION is not. Without this
    // the board kept offering legal moves after a resignation and never showed the result card.
    const signed = g.result === "win" ? (g.color === "w" ? "1-0" : "0-1") : g.result === "loss" ? (g.color === "w" ? "0-1" : "1-0") : g.result === "draw" ? "1/2-1/2" : null;
    const over = stt.over || g.status === "over";
    return {
      fen: g.fen, turn: st.turn, color: g.color, oppElo: g.oppElo, over,
      legal: over ? [] : legal.map((m) => ({ from: chess.nameOf(m.from), to: chess.nameOf(m.to), san: chess.sanOf(st, m), capture: Boolean(m.capture), castle: m.castle || null, promo: m.promo || null })),
      san: g.san, lastMove: g.lastMove || null, history: g.history || [],
      check: chess.inCheck(st), result: stt.result || signed, reason: stt.over ? stt.reason : g.status === "over" ? g.reason || "finished" : null,
      evalCp: Math.round(chess.evaluate(st)), // centipawns from white's point of view
      captured: g.captured || { w: [], b: [] }, moves: g.san.length, status: g.status,
    };
  }

  startGame({ oppElo = null, color = "w" } = {}) {
    const chess = require("./chess.cjs");
    const p = this.data.profile;
    const finalColour = color === "b" ? "b" : "w";
    this.data.game = {
      fen: chess.START_FEN, color: finalColour,
      oppElo: oppElo == null ? Math.max(500, Math.min(2000, Math.round((p.elo + 120) / 50) * 50)) : clamp(Number(oppElo) || 800, 400, 2400),
      san: [], history: [], lastMove: null, captured: { w: [], b: [] }, status: "playing", startedAt: this.now(),
    };
    // Black to move first when the learner plays black.
    if (finalColour === "b") this.engineMove();
    this.persist();
    return this.chessView();
  }

  engineMove() {
    const chess = require("./chess.cjs");
    const g = this.data.game;
    if (!g || g.status !== "playing") return null;
    const st = chess.fromFen(g.fen);
    if (colorToPlayIsPlayer(st, g)) return null;
    const prof = chess.eloProfile(g.oppElo);
    const pick = chess.bestMove(st, { depth: prof.depth, blunder: prof.blunder, nodeBudget: 25000 });
    if (!pick) return this.finishGame(st, g);
    return this.applyToGame(pick.move);
  }

  chessMove({ uci } = {}) {
    const chess = require("./chess.cjs");
    const g = this.data.game;
    if (!g || g.status !== "playing") return { ok: false, error: "no game in progress" };
    const st = chess.fromFen(g.fen);
    if (st.turn !== g.color) return { ok: false, error: "it is not your move" };
    const move = chess.legalMoves(st).find((m) => chess.uciOf(m) === String(uci || "").toLowerCase().slice(0, 5));
    if (!move) return { ok: false, error: "illegal move" };
    this.applyToGame(move);
    if (this.data.game.status !== "playing") return { ok: true, view: this.chessView() };
    this.engineMove();
    return { ok: true, view: this.chessView() };
  }

  /** Shared apply for player and engine moves: keeps SAN, capture tray and undo history. */
  applyToGame(move) {
    const chess = require("./chess.cjs");
    const g = this.data.game;
    const st = chess.fromFen(g.fen);
    const san = chess.sanOf(st, move);
    const before = st.board.slice();
    const next = chess.makeMove(st, move);
    g.history.push(g.fen);
    if (g.history.length > 240) g.history.shift();
    if (move.capture) {
      const victim = before[move.ep ? (chess.isWhite(move.piece) ? move.to + 16 : move.to - 16) : move.to];
      const tray = chess.isWhite(victim) ? "w" : "b";
      g.captured[tray] = [...(g.captured[tray] || []), victim];
    }
    g.fen = chess.toFen(next);
    g.san.push(san);
    g.lastMove = { from: chess.nameOf(move.from), to: chess.nameOf(move.to), san };
    const stt = chess.status(next);
    if (stt.over) this.finishGame(next, g, stt);
    return san;
  }

  finishGame(state, g, stt = null) {
    const chess = require("./chess.cjs");
    const result = stt || chess.status(state);
    if (!result.over && !g.pendingResult) return null;
    const winner = result.result === "1-0" ? "w" : result.result === "0-1" ? "b" : "draw";
    g.status = "over";
    g.result = winner === "draw" ? "draw" : winner === g.color ? "win" : "loss";
    g.reason = result.reason || g.reason || "resigned";
    const ladder = this.recordGameResult({ result: g.result, oppElo: g.oppElo, moves: g.san.length, reason: g.reason });
    g.ladder = ladder;
    this.persist();
    return { ...ladder, result: g.result, reason: g.reason };
  }

  chessUndo() {
    const chess = require("./chess.cjs");
    const g = this.data.game;
    if (!g || !(g.history || []).length) return { ok: false, error: "nothing to undo" };
    // Roll back to the last position where it is the player's turn.
    let fen = g.history.pop();
    while (g.history.length && chess.fromFen(fen).turn !== g.color) fen = g.history.pop();
    g.fen = fen;
    g.san = g.san.slice(0, Math.max(0, g.san.length - (chess.fromFen(fen).turn === g.color ? 2 : 1)));
    g.lastMove = null;
    g.status = "playing";
    delete g.result; // a takeback after a resignation restarts the game, not the result card
    delete g.reason;
    this.persist();
    return { ok: true, view: this.chessView() };
  }

  chessResign() {
    const g = this.data.game;
    if (!g || g.status !== "playing") return { ok: false, error: "no game in progress" };
    g.reason = "resigned";
    const out = this.finishGame(require("./chess.cjs").fromFen(g.fen), g, { over: true, result: g.color === "w" ? "0-1" : "1-0", reason: "resigned" });
    return { ok: true, result: out, view: this.chessView() };
  }

  // ---- puzzles: mined, proven by the engine, and answered with a proof tree
  puzzleBank(size = 12, seedOffset = 0) {
    const chess = require("./chess.cjs");
    const at = this.now();
    if (this.data.puzzleBank && this.data.puzzleBank.until > at && this.data.puzzleBank.list.length > 4) {
      return this.data.puzzleBank.list;
    }
    const list = chess.minePuzzles({
      count: size, elo: this.data.profile.puzzleElo, seed: 20261224 + seedOffset + Math.floor(at / 60000), maxScan: 900,
    });
    this.data.puzzleBank = { until: at + 10 * 60000, list, seedOffset: seedOffset + 1 };
    this.persist();
    return list;
  }

  puzzleNew({ id = null } = {}) {
    const bank = this.puzzleBank();
    const seenIds = new Set((this.data.puzzleLog || []).map((p) => p.id));
    const pick = (id && bank.find((x) => x.id === id)) || bank.find((x) => !seenIds.has(x.id)) || bank[0];
    if (!pick) return null;
    this.data.puzzle = { ...pick, progress: { ply: 0, fen: pick.fen, san: [], state: "awaiting", tried: [], hinted: false } };
    this.persist();
    return this.puzzleView();
  }

  puzzleView() {
    const chess = require("./chess.cjs");
    const p = this.data.puzzle;
    if (!p) return null;
    const st = chess.fromFen(p.progress.fen);
    const legal = chess.legalMoves(st);
    return {
      id: p.id, fen: p.progress.fen, side: st.turn, turn: st.turn, check: chess.inCheck(st), theme: p.theme, plies: p.plies, motif: p.motif,
      san: p.san, uci: p.uci, defenses: p.defenses || [], difficulty: p.difficulty, eloBand: p.eloBand || null,
      progress: p.progress, solved: p.progress.state === "solved", failed: p.progress.state === "failed",
      legal: legal.map((m) => ({ from: chess.nameOf(m.from), to: chess.nameOf(m.to), san: chess.sanOf(st, m), capture: Boolean(m.capture) })),
      lastMove: p.progress.lastMove || null,
      ask: p.theme === "mate" ? `Mate in ${p.plies} — ${st.turn === "w" ? "white" : "black"} to play` : `Win material — ${st.turn === "w" ? "white" : "black"} to play`,
    };
  }

  /**
   * Answer a puzzle against its proof tree. Steps, not plies, drive this:
   *   mate-in-1 / win-material → one correct move ends it
   *   mate-in-2                → key move, we play the recorded defence, then the mate
   * A wrong move gets exactly one free retry (unless a hint was taken), then counts as missed.
   */
  puzzleMove({ uci } = {}) {
    const chess = require("./chess.cjs");
    const p = this.data.puzzle;
    if (!p) return { ok: false, error: "no puzzle loaded" };
    if (p.progress.state === "solved" || p.progress.state === "failed") return { ok: false, error: "puzzle already finished" };
    const st = chess.fromFen(p.progress.fen);
    const wantUci = p.progress.expect || p.uci;
    const move = chess.legalMoves(st).find((m) => chess.uciOf(m) === String(uci || "").toLowerCase().slice(0, 5));
    if (!move) return { ok: false, error: "illegal move" };
    const san = chess.sanOf(st, move);
    const isKey = chess.uciOf(move) === wantUci;
    p.progress.tried.push({ uci: chess.uciOf(move), san, ok: isKey });
    p.progress.lastMove = { from: chess.nameOf(move.from), to: chess.nameOf(move.to), san };

    if (!isKey) {
      p.progress.retries = (p.progress.retries || 0) + 1;
      // One free retry, and none once a hint has been taken — otherwise a puzzle is unmissable.
      if (p.progress.retries <= 1 && !p.progress.hinted) {
        this.persist();
        return {
          ok: false, retry: true, view: this.puzzleView(),
          error: p.theme === "mate"
            ? `No mate after ${san}. Checks and captures first — one more try before this counts as missed.`
            : `Not the point — ${san} wins nothing. One more try.`,
        };
      }
      p.progress.state = "failed";
      const ms = this.now() - (p.progress.startedAt || this.now());
      const outcome = this.recordPuzzle({ puzzle: p, ok: false, ms, hinted: Boolean(p.progress.hinted) });
      this.data.puzzleLog = [...(this.data.puzzleLog || []), { id: p.id, motif: p.motif, ok: false, ms, tried: p.progress.tried.length, at: this.now() }].slice(-200);
      this.data.puzzleDone = [...(this.data.puzzleDone || []), { id: p.id, motif: p.motif, at: this.now() }].slice(-400);
      this.persist();
      return { ok: true, solved: false, outcome, view: this.puzzleView(), explanation: this.puzzleExplanation(p, true) };
    }

    p.progress.san.push(san);
    p.progress.startedAt ||= this.now();
    const after = chess.makeMove(st, move);

    // Second half of a mate-in-2: play the proven defence, then ask for the mate.
    if (p.theme === "mate" && p.plies === 2 && !p.progress.expect) {
      const replies = chess.legalMoves(after);
      const def = (p.defenses || []).find((d) => replies.some((m) => chess.uciOf(m) === d.reply)) || (p.defenses || [])[0];
      const reply = def ? replies.find((m) => chess.uciOf(m) === def.reply) : null;
      if (def && reply) {
        p.progress.fen = chess.toFen(chess.makeMove(after, reply));
        p.progress.san.push(def.replySan || "…");
        p.progress.opponentSan = def.replySan || null;
        p.progress.expect = def.mate;
        p.progress.mateSan = def.mateSan;
        p.progress.ply = 1;
        p.progress.lastMove = { from: "", to: "", san: def.replySan || "…" };
        this.persist();
        return { ok: true, solved: false, awaitingReply: true, view: this.puzzleView() };
      }
    }

    p.progress.fen = chess.toFen(after);
    p.progress.ply += 1;
    p.progress.expect = null;
    const mateGiven = p.theme === "mate" ? chess.status(after).reason === "checkmate" : true;
    p.progress.state = mateGiven ? "solved" : "failed";
    const ok = mateGiven;
    const ms = this.now() - (p.progress.startedAt || this.now());
    const outcome = this.recordPuzzle({ puzzle: p, ok, ms, hinted: Boolean(p.progress.hinted) });
    if (ok) {
      this.data.profile.elo = clamp(this.data.profile.elo + Math.round((p.difficulty || 1) * 4), 400, 2800);
      this.note(`Solved a ${p.theme === "mate" ? `mate-in-${p.plies}` : "win-material"} puzzle (${p.motif}).`, "chess");
    }
    this.data.puzzleLog = [...(this.data.puzzleLog || []), { id: p.id, motif: p.motif, ok, ms, hinted: Boolean(p.progress.hinted), at: this.now() }].slice(-200);
    // the time-to-solve is stored per attempt above, so the profile line can report the median
    this.data.chess.lastSolveMs = ok ? ms : this.data.chess.lastSolveMs || 0;
    this.persist();
    return { ok: true, solved: ok, outcome, view: this.puzzleView(), explanation: this.puzzleExplanation(p, !ok) };
  }

  puzzleHint() {
    const chess = require("./chess.cjs");
    const p = this.data.puzzle;
    if (!p) return { ok: false, error: "no puzzle loaded" };
    p.progress.hinted = true;
    const st = chess.fromFen(p.progress.fen);
    const key = chess.legalMoves(st).find((m) => chess.uciOf(m) === (p.progress.expect || p.uci));
    const square = key ? chess.nameOf(key.from) : null;
    this.persist();
    return { ok: true, square, firstLetter: key ? chess.sanOf(st, key)[0] : null, hint: `The piece that does it starts on ${square || "a square you already attack"}.` };
  }

  /** Static, always-correct explanation. The local model adds colour on top (narrateChess). */
  puzzleExplanation(p, missed) {
    const lead = p.theme === "mate" ? `The mate is in ${p.plies}: ${p.san}${p.plies === 2 ? ` (and against any defence, ${p.progress?.mateSan || "the follow-up"} is mate)` : ""}.` : `The point is ${p.san}, winning material.`;
    return missed ? `${lead} The pattern is ${p.motif}.` : `${lead} That pattern (${p.motif}) shows up most when a piece is undefended or the king has no flight square.`;
  }

  // ---- the script the local model follows (editable, versioned, shown in the UI)
  scriptGet() { return { script: this.data.script, default: DEFAULT_SCRIPT, edited: this.data.script !== DEFAULT_SCRIPT }; }
  scriptSet(text) {
    const t = String(text ?? "");
    if (t.trim().length < 60) return { ok: false, error: "the script is too short to steer the model" };
    this.data.script = t.slice(0, 6000);
    this.note("You edited the question-writing script. I will follow it exactly from the next packet.", "script");
    this.persist();
    return { ok: true, script: this.data.script };
  }

  recordModelCall({ tier, ok, reason = "" }) {
    if (tier === "local") this.data.stats.localCalls += 1; else this.data.stats.cloudCalls += 1;
    // A call that failed on the wire is an error, not a rejected question: `rejected` means the
    // model answered and the validator refused it. Mixing them hides how much junk the writer emits.
    if (!ok) this.data.stats.errors = (this.data.stats.errors || 0) + 1;
    if (reason) this.note(reason, tier);
    this.persist();
    return this.data.stats;
  }

  // ---- what the UI and the director read
  snapshot() {
    const topics = Object.values(this.data.topics)
      .map((t) => ({ ...t, dueIn: t.dueAt ? Math.max(0, Math.round((t.dueAt - this.now()) / dayMs * 10) / 10) : null }))
      .sort((a, b) => a.mastery - b.mastery);
    const recent = this.data.log.slice(-40);
    const correct = recent.filter((l) => l.ok).length;
    const avgMs = recent.length ? Math.round(recent.reduce((a, l) => a + (l.ms || 0), 0) / recent.length) : 0;
    return {
      profile: this.data.profile,
      chess: this.profileChess(),
      topics,
      weakTopics: topics.filter((t) => t.mastery < 0.6).slice(0, 6),
      items: this.data.items.slice(-260),
      due: this.dueItems(8),
      traits: this.data.traits,
      notes: this.data.notes.slice(-14).reverse(),
      packets: this.data.packets.slice(-8).reverse(),
      stats: this.data.stats,
      activity: { last40: correct, attempts: recent.length, avgMs, streak: (() => { let s = 0; for (let i = recent.length - 1; i >= 0 && recent[i].ok; i--) s++; return s; })() },
      script: this.data.script,
      clock: this.now(),
    };
  }

  /** The personal-data block the local model is handed. 4k tok/s prefill makes this affordable. */
  learnerBlock({ maxItems = 12 } = {}) {
    const s = this.snapshot();
    const missed = s.items.filter((i) => (i.misses || 0) > 0).sort((a, b) => b.misses - a.misses).slice(0, Math.max(1, Math.min(6, maxItems)));
    const lines = [
      `Elo ${s.profile.elo} · puzzle Elo ${s.profile.puzzleElo} · games ${s.chess.games} (${s.chess.wins}W/${s.chess.draws}D/${s.chess.losses}L)`,
      `Mastery: ${s.topics.map((t) => `${t.name} ${Math.round(t.mastery * 100)}% (${t.correct}/${t.reps})`).join(", ") || "no topics yet"}`,
      `Answer pattern: last ${s.activity.attempts || 0} answers → ${s.activity.last40} correct, average ${Math.round((s.activity.avgMs || 0) / 1000)}s, current streak ${s.activity.streak}.`,
      `Traits: ${Object.entries(s.traits).map(([k, v]) => `${k} ${Math.round(v.value * 100)}% over ${v.evidence} events`).join(", ") || "learning"}.`,
      `Missed most: ${missed.map((m) => `"${m.stem.slice(0, 60)}" (${m.misses}×, chose ${JSON.stringify(m.options?.[m.wrongChoices?.[0]] ?? "?")})`).join(" | ") || "nothing repeated yet"}`,
      `Chess patterns missed: ${Object.entries(s.chess.missesByMotif).map(([k, v]) => `${k}×${v}`).join(", ") || "none"}`,
    ];
    if (s.notes.length) lines.push(`Recent observations: ${s.notes.slice(0, 4).map((n) => n.text).join(" ")}`.slice(0, 900));
    return lines.join("\n");
  }
}

module.exports = { CoachStore, validateItem, needsCloud, DEFAULT_SCRIPT, SRS_INTERVALS, TOPIC_KEYS };
