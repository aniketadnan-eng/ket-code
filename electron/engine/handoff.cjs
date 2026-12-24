"use strict";

// Fixed handoff for Ket. Code picks the lane. The model does not.
// chat + routine stay local. maths, PDF solving, Islamic rulings go to the bigger model.

const DATE_RE = /\b(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-.]\d{1,2}(?:[\/\-.]\d{2,4})?|today|tomorrow|tonight|next week|this week|next month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june|july|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2})\b/i;
const ISLAMIC_RE = /\b(fatwa|fiqh|halal|haram|makruh|mustahabb|shari['’]?a|islamic\s+ruling|is it permissible|is this (?:haram|halal|permissible|forbidden)|ruling on)\b/i;
const PDF_RE = /\bpdf\b/i;
const PDF_TASK_RE = /\b(solve|answer|do|finish|question|problem|homework|worksheet|exercise|work\s+out)\b/i;
const MATH_TASK_RE = /\b(solve|calculate|compute|simplify|integrate|integral|derivative|differentiate|equation|algebra|calculus|factorise|factorize|prove)\b/i;
const MATH_EXPR_RE = /\d\s*[+\-*\/^=×÷]\s*\d/;
const ROUTINE_WORD_RE = /\b(routine|timetable|schedule)\b/i;
const COURSE_CHANGE_RE = /\b(ended|ending|finished|starting|starts|began|begins|begin|dropped|switch(?:ed|ing)?)\b/i;
const CHAT_RE = /^(hi|hey|hello|yo|thanks|thank you|thx|ok|okay|good (?:morning|afternoon|evening|night)|how are you|what'?s up|whats up|who are you)\b[!?. ]*$/i;
const SOURCE_RE = /\b(source\s*[:：]|qur['’]?an|quran|surah\s+[a-z0-9]|sahih|bukhari|muslim|abu\s+dawud|tirmidhi|nasa['’]?i|ibn\s+majah|muwatta|ibn\s+kathir|al-nawawi|nawawi|reliance of the traveller|fatawa)\b/i;

const ISLAMIC_BLOCK = "I can't give that ruling without a named source. Name the book, hadith collection, or scholar to use.";
const ISLAMIC_SOURCE_RULE = "Islamic ruling: name a specific source in the answer (a book, a hadith collection such as Sahih al-Bukhari, or a scholar). If you cannot name one, do not give a ruling.";

function isRoutineText(text) {
  const t = String(text || "");
  if (ROUTINE_WORD_RE.test(t)) return true;
  if (/\b(class|course|module)\b/i.test(t) && COURSE_CHANGE_RE.test(t)) return true;
  if (COURSE_CHANGE_RE.test(t) && /\b[A-Za-z]{2,}\s*\d{2,4}\b/.test(t) && !/\b(question|problem|page|chapter|exercise|item|step|line)\s+\d{2,4}\b/i.test(t)) return true;
  if (COURSE_CHANGE_RE.test(t) && /\b\d{2,4}\s+is\s+start/i.test(t)) return true;
  return false;
}

function routineDateQuestion(text) {
  const t = String(text || "").trim();
  if (!isRoutineText(t)) return null;
  if (/\b(list|show|what'?s on|what is on)\b/i.test(t) && !COURSE_CHANGE_RE.test(t)) return null;
  if (!/\b(start(?:ing|s)?|begins?|begin|add|new)\b/i.test(t)) return null;
  if (DATE_RE.test(t)) return null;
  const m = t.match(/\b((?:[A-Za-z][A-Za-z.&]{1,20}\s+)?\d{2,4})\s+is\s+start/i)
    || t.match(/\bstart(?:ing|s)?\s+((?:[A-Za-z][A-Za-z.&]{1,20}\s+)?\d{2,4})\b/i);
  const name = m ? m[1].trim() : "";
  return name ? `When does ${name} start?` : "When does that start?";
}

function decideHandoff(text, opts = {}) {
  const t = String(text || "").trim();
  const files = Array.isArray(opts.files) ? opts.files : [];
  const pdfFile = files.some((f) => /\.pdf$/i.test(String(typeof f === "string" ? f : (f && (f.name || f.path)) || "")) || (f && f.mime) === "application/pdf");
  if (ISLAMIC_RE.test(t)) return { lane: "islamic", worker: "cloud", reason: "islamic-ruling-to-bigger-model", needsNamedSource: true, ask: null };
  if ((PDF_RE.test(t) && (PDF_TASK_RE.test(t) || pdfFile)) || (pdfFile && PDF_TASK_RE.test(t))) return { lane: "pdf", worker: "cloud", reason: "pdf-to-bigger-model", needsNamedSource: false, ask: null };
  const routine = isRoutineText(t);
  if (!routine && (MATH_TASK_RE.test(t) || (MATH_EXPR_RE.test(t) && /\?|\b(what|find|how much)\b/i.test(t)))) return { lane: "maths", worker: "cloud", reason: "maths-to-bigger-model", needsNamedSource: false, ask: null };
  if (routine) return { lane: "routine", worker: "local", reason: "routine-stays-local", needsNamedSource: false, ask: routineDateQuestion(t) };
  if (CHAT_RE.test(t)) return { lane: "chat", worker: "local", reason: "chat-stays-local", needsNamedSource: false, ask: null };
  return { lane: "open", worker: null, reason: "no-fixed-handoff", needsNamedSource: false, ask: null };
}

function applyWorker(decision, handoff) {
  const base = decision && typeof decision === "object" ? decision : {};
  if (!handoff || handoff.lane === "open" || (handoff.worker !== "local" && handoff.worker !== "cloud")) return base;
  if (/^forced-/.test(String(base.reason || ""))) return base;
  const stayLocal = handoff.worker === "local";
  return { ...base, worker: handoff.worker, role: stayLocal ? "local" : "coder", reason: handoff.reason, fallback: stayLocal ? null : (base.fallback || "local"), fixedHandoff: true };
}

function buildTurnLog({ model, tools, durationMs, handoff } = {}) {
  const names = [];
  const seen = new Set();
  for (const item of Array.isArray(tools) ? tools : []) {
    const n = typeof item === "string" ? item : item && item.name;
    if (!n || seen.has(n)) continue;
    seen.add(n);
    names.push(String(n));
  }
  return { model: model ? String(model) : "unknown", tools: names, duration_ms: Number(durationMs) || 0, handoff: handoff && handoff.reason ? String(handoff.reason) : "no-fixed-handoff", lane: handoff && handoff.lane ? String(handoff.lane) : "open", worker: handoff && handoff.worker ? handoff.worker : null };
}

module.exports = { decideHandoff, routineDateQuestion, hasNamedIslamicSource: (text) => SOURCE_RE.test(String(text || "")), applyWorker, buildTurnLog, isRoutineText, ISLAMIC_BLOCK, ISLAMIC_SOURCE_RULE };
