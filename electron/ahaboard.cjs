// KetCode V5.14.5 — the AHA BOARD: Ket Study's intuitive tutor, in the spirit of
// ahaboard.ai. Three ways to learn, all built on ONE idea: the board teaches the
// way a great human tutor does — one small step at a time, intuition before
// jargon, and the student does the work (the tutor never just hands over the
// answer to homework).
//
//   TOPIC        "Explain X so it clicks" — a planned lesson in short parts
//                ("PART 2 of 6"), each part = one key idea + one tiny example +
//                one check question. The student can cut in ANY time and ask for
//                a different explanation of the SAME part.
//   EXAM PREP    Notes (pasted text / a PDF / pictures) are walked key point by
//                key point, each with the classic trap flagged, and then a quiz
//                on the shaky bits — one question at a time, misses explained.
//   HOMEWORK     A problem (typed, a screenshot, a PDF) is guided with ONE
//                SMALL HINT AT A TIME. The solution is only ever shown on an
//                explicit "I give up" — until then the tutor checks the
//                student's attempt step by step and nudges, never tells.
//
// This module is the pure engine: prompts, the part header contract, and the
// small state machine the board UI drives. No Electron, no DOM — fully testable.

const MAX_PARTS = 8;

const AHA_MODES = [
  { id: "topic", name: "Topic", tagline: "Learn a topic until it clicks — one small part at a time" },
  { id: "exam", name: "Exam prep", tagline: "Your notes, every key point, the classic traps — then a quiz" },
  { id: "homework", name: "Homework", tagline: "One hint at a time — you solve it, the board guides" },
];

/** The shared tutor style, appended to every board prompt. */
const STYLE = [
  "Tutor style, every single time:",
  "- short board cards (max ~150 words) I can read at a glance, friendly and concrete",
  "- intuition and plain words FIRST, jargon only after it makes sense",
  "- never dump a wall of text or the whole lesson at once",
  '- end every card with its own "PART x of y" line (x = this part, y = rough total), unless it is a quiz question or a hint — then end with "HINT n" or "QUIZ" instead so my board can track it.',
  "Thank you!",
].join("\n");

const openers = (core) => [
  "Hi! You're my tutor on my interactive study board, and you're great at making things click.",
  "",
  core,
  "",
  STYLE,
].join("\n");

/**
 * Builds the board's prompt for one interaction. `phase` is the interaction
 * kind; see nextAhaState for the state machine that produces them.
 */
function ahaPrompt({
  mode = "topic", phase = "start", topic = "", part = 1, parts = 6,
  userText = "", hints = 0, attempt = "", hasFile = false,
} = {}) {
  const attachNote = hasFile ? "\n\n(My problem/notes are attached to this message — please actually open and look at them.)" : "";
  switch (mode) {
    case "topic": {
      if (phase === "start") {
        return openers([
          `Please teach me "${String(topic || userText || "this topic").trim()}" intuitively, from zero.`,
          "",
          "Plan it as roughly 6 short parts (never more than 8), from the core intuition up to one worked use.",
          "Give me PART 1 ONLY right now: the ONE key idea in plain words, ONE tiny real-life example, and ONE quick check question for me to answer. Do not teach ahead.",
        ].join("\n"));
      }
      if (phase === "next") {
        return openers([
          `Nice — please continue to PART ${part} of ${parts} of "${String(topic).trim()}", same short style.`,
          "If this is a good place for it, include one worked example or a picture described in words.",
        ].join("\n"));
      }
      if (phase === "again") {
        return openers([
          `I didn't quite get PART ${part}. Please explain the SAME part a completely different way — a fresh analogy, or the idea drawn as a picture in words.`,
          "Keep it just as short, and finish with a new check question.",
        ].join("\n"));
      }
      if (phase === "ask") {
        return openers([
          `Quick question while we're on "${String(topic).trim()}":`,
          "",
          String(userText).trim(),
          "",
          `Answer in the same short style, then pick the lesson back up at PART ${part}.`,
        ].join("\n"));
      }
      break;
    }
    case "exam": {
      if (phase === "start") {
        return openers([
          "I have an exam coming up. My notes are below (and attached when my board supports files).",
          "Please walk me through EVERY key point, ONE at a time:",
          "- start with key point 1 of a rough total you decide",
          "- for each: what it means in plain words, and the classic trap students fall into on exactly that point",
          "- do NOT move to the next key point until I ask you to",
          "Start with key point 1 now. I'll say \"next\" when I'm ready.",
        ].join("\n") + attachNote + (userText ? `\n\nMY NOTES:\n"""\n${String(userText).trim()}\n"""` : ""));
      }
      if (phase === "next") {
        return openers([
          "Next key point, same style please — plain words, then the classic trap.",
          "I'll keep saying next until the notes are covered.",
        ].join("\n"));
      }
      if (phase === "quiz") {
        return openers([
          "The notes are covered — now quiz me on the shaky bits.",
          "ONE question at a time. Ask it, stop, and wait for my answer.",
          "When I answer: tell me if I was right, explain any miss simply (the trap I fell into), and only then ask the next one.",
        ].join("\n"));
      }
      if (phase === "answer") {
        return openers([
          "My answer:",
          "",
          String(attempt || userText).trim(),
          "",
          "Was I right? Explain simply if not, then ask the next quiz question.",
        ].join("\n"));
      }
      break;
    }
    case "homework": {
      if (phase === "start") {
        return openers([
          "Here is my homework problem. Please DO NOT solve it and DO NOT tell me the answer — I want to get there myself.",
          "",
          "Give me ONE small hint at a time: just a short nudge that points me in the right direction, nothing more.",
          "Start with hint 1 only now, and end your card with \"HINT 1\" on its own line. Then stop and wait for me.",
        ].join("\n") + attachNote + (userText ? `\n\nTHE PROBLEM:\n"""\n${String(userText).trim()}\n"""` : ""));
      }
      if (phase === "hint") {
        return openers([
          "I'm still stuck. Please give me the NEXT single hint — a short nudge, still no answer and no worked solution.",
          `End your card with "HINT ${hints + 1}" on its own line.`,
        ].join("\n"));
      }
      if (phase === "check") {
        return openers([
          "Here is my attempt:",
          "",
          String(attempt).trim(),
          "",
          "Please check it step by step. If something is wrong, tell me exactly WHICH step broke and give me a small nudge to fix it — still no direct answer. If it is fully correct, say so clearly and let me state the final answer myself.",
        ].join("\n"));
      }
      if (phase === "reveal") {
        return openers([
          "OK, I give up. Please walk me through the FULL solution now, one step at a time, explaining WHY each step happens.",
          "Then one short line: what should I notice faster next time?",
        ].join("\n"));
      }
      break;
    }
  }
  // anything unrecognised: still a tutor ask, never silence
  return openers(String(userText || topic || "Please teach me something useful.").trim());
}

/** "PART 3 of 6" (or "part 3/6") — the board's progress contract. */
function parsePartHeader(text) {
  const m = /PART\s+(\d+)\s*(?:OF|\/)\s*(\d+)/i.exec(String(text ?? ""));
  if (!m) return null;
  const part = Math.max(1, parseInt(m[1], 10) || 1);
  const parts = Math.min(MAX_PARTS, Math.max(1, parseInt(m[2], 10) || 1));
  return { part, parts };
}

/** The initial board state. */
function ahaInitialState() {
  return { mode: null, phase: "pick", part: 1, parts: 0, hints: 0, quizzing: false, active: false };
}

/**
 * The board's state machine. Events:
 *   start | next | again | ask | quiz | answer | hint | check | reveal | reset
 * Guards baked in: `reveal` (homework's "show me the solution") only fires from
 * an ACTIVE homework session, `hint` needs an active problem, `parts` never
 * exceeds MAX_PARTS, and `next` past the last part keeps the last part.
 */
function nextAhaState(state, event) {
  const s = { ...ahaInitialState(), ...(state ?? {}) };
  const type = event?.type;
  switch (type) {
    case "start": {
      // A PART header in event.text (or event.partHeader) sets the real lesson length.
      const h = parsePartHeader(event?.text ?? event?.partHeader ?? "");
      return { ...s, active: true, phase: "teaching", part: h ? h.part : 1, parts: h ? h.parts : 0, hints: 0, quizzing: false };
    }
    case "next": {
      if (!s.active) return s;
      // A PART header in event.text (or event.partHeader) updates part and total; otherwise advance by one.
      const h = parsePartHeader(event?.text ?? event?.partHeader ?? "");
      const total = h ? h.parts : (s.parts || MAX_PARTS);
      const nextPart = h ? h.part : (s.part ?? 1) + 1;
      return { ...s, phase: "teaching", part: Math.min(nextPart, total), parts: h ? h.parts : s.parts };
    }
    case "again":
      return s;                                  // SAME part, a different explanation
    case "ask":
      return s;
    case "quiz":
      if (!s.active) return s;
      return { ...s, phase: "quiz", quizzing: true };
    case "answer":
      return s;                                  // staying in the quiz loop
    case "hint":
      if (s.mode !== "homework" || !s.active) return s;
      return { ...s, hints: (s.hints ?? 0) + 1, phase: "hinting" };
    case "check":
      return s;
    case "reveal":
      if (s.mode !== "homework" || !s.active) return s;   // the guarded give-up
      return { ...s, phase: "revealed" };
    case "reset":
      return ahaInitialState();
    default:
      return s;
  }
}

module.exports = { AHA_MODES, MAX_PARTS, ahaPrompt, parsePartHeader, ahaInitialState, nextAhaState };
