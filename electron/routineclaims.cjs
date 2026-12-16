// Routine claims - pure prompt/parse/judge helpers (model call injectable).

const CLAIM_CATEGORIES = ["healthy", "obligation", "late", "none"];

function filterClaimableTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => {
    if (!t || t.done || t.claim) return false;
    if (t.category === "class" || t.category === "break") return false;
    if (t.kind === "class" || t.kind === "break") return false;
    return true;
  });
}

function buildPrompt(text, tasks) {
  const offered = filterClaimableTasks(tasks).map((t) => ({
    id: t.id,
    title: t.title,
    date: t.date,
    time: t.time || (t.startMin != null ? `${Math.floor(t.startMin / 60)}:${String(t.startMin % 60).padStart(2, "0")}` : "any time"),
    xp: t.xp,
    failed: Boolean(t.failed),
  }));
  const system = [
    "You judge a user's routine claim against their quest list.",
    'Reply with ONLY JSON: {"taskId":"...","category":"healthy|obligation|late|none","reason":"one short line"}.',
    "Categories:",
    "- healthy: friends, family, or exercise",
    "- obligation: unplanned guest, illness, or emergency",
    "- late: did the quest itself late with a valid reason",
    "- none: games, scrolling, no reason, or unclear",
  ].join("\n");
  const user = [
    `User claim: ${String(text || "").trim()}`,
    `Tasks: ${JSON.stringify(offered)}`,
  ].join("\n");
  return {
    offered,
    messages: [
      { role: "system", text: system },
      { role: "user", text: user },
    ],
  };
}

function parseJudgement(raw, offeredTaskIds) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) throw new Error("Empty model response");
  const match = s.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("No JSON object in model response");
  let obj;
  try {
    obj = JSON.parse(match[0]);
  } catch (e) {
    throw new Error(`Invalid JSON in model response: ${e.message}`);
  }
  if (!obj || typeof obj !== "object") throw new Error("Model response is not a JSON object");
  const taskId = obj.taskId;
  const ids = Array.isArray(offeredTaskIds) ? offeredTaskIds : [];
  if (taskId == null || !ids.some((id) => String(id) === String(taskId))) {
    throw new Error(`Unknown taskId in model response: ${String(taskId)}`);
  }
  const matchedId = ids.find((id) => String(id) === String(taskId));
  const category = String(obj.category || "").trim();
  if (!CLAIM_CATEGORIES.includes(category)) {
    throw new Error(`Unknown category in model response: ${category}`);
  }
  if (typeof obj.reason !== "string" || !obj.reason.trim()) {
    throw new Error("Missing reason string in model response");
  }
  return { taskId: matchedId, category, reason: obj.reason.trim() };
}

async function judge(text, tasks, completeFn, cfg) {
  if (typeof completeFn !== "function") throw new Error("completeFn is required");
  const { offered, messages } = buildPrompt(text, tasks);
  if (!offered.length) throw new Error("No eligible tasks from today or yesterday to claim");
  const res = await completeFn({ ...cfg, messages }, { timeoutMs: 30000 });
  const rawText = res && typeof res === "object" ? (res.text ?? res.content ?? "") : String(res ?? "");
  return parseJudgement(rawText, offered.map((t) => t.id));
}

module.exports = { CLAIM_CATEGORIES, filterClaimableTasks, buildPrompt, parseJudgement, judge };
