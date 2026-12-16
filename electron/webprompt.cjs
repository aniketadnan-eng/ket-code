// KetCode V5.14.2 — crafted prompts for the FREE WEB AIs (Gemini, ChatGPT, Z.ai,
// DeepSeek). The web chats are treated as big sub-agents: every prompt we paste must be
// self-contained, polite, human ("please", no bot-speak), and spell out exactly what a
// great answer looks like. A vague "solve me this pdf" gets a vague answer; the prompt
// builder below expands the ask into a complete brief (goal, context files, output
// format) while still reading like a person typed it.
const { truncate } = require("./util.cjs");
// lazy: webgen requires this module too — a top-level require here would be circular
const webgen = () => require("./webgen.cjs");
const scrub = (t) => webgen().scrubSecrets(t);

const MAX_FILE_CHARS = 6000;   // per included file
const MAX_TOTAL = 24000;       // whole prompt

/** Inlines context files (privacy-gated + scrubbed upstream) as a readable appendix. */
function fileBlock(files) {
  const kept = (files ?? []).filter((f) => f && f.rel && f.text);
  if (!kept.length) return "";
  const parts = [];
  for (const f of kept) {
    const body = truncate(String(f.text), MAX_FILE_CHARS);
    parts.push(`--- ${f.rel} ---\n${body}`);
  }
  return `\n\nTo give you the full picture, here are the files I'm working with:\n\n${parts.join("\n\n")}`;
}

/** Short recap of the recent conversation so a follow-up makes sense standalone. */
function historyBlock(history) {
  const rows = (history ?? [])
    .filter((m) => m && m.text && String(m.text).trim())
    .slice(-4)
    .map((m) => `${m.role === "user" ? "Me" : "My assistant"}: ${truncate(String(m.text), 700)}`);
  if (!rows.length) return "";
  return `\n\nQuick recap of our conversation so far:\n${rows.join("\n")}`;
}

/**
 * The general consult prompt: polite, human, complete. `task` is the model's or the
 * user's question; it gets framed as a real person asking an expert for their best work.
 */
function craftConsultPrompt({ task, files = [], history = [], focus = "" }) {
  const t = String(task ?? "").trim();
  if (!t) return "";
  const lines = [
    "Hi! Could you please help me with something? I'd really appreciate it.",
    "",
    "Here's exactly what I need:",
    t,
  ];
  if (focus) lines.push("", "The most important thing: " + String(focus).trim());
  lines.push(historyBlock(history));
  lines.push(fileBlock(files));
  lines.push(
    "",
    "Please answer in this style: short, plain and easy to follow, like explaining to a smart 5-year-old.",
    "Start with the answer in one line. Then at most 3 short bullet points or steps. Give one everyday real-life example. No emojis, no extra tips, no next steps, no long background.",
    "If I asked for code, give the complete code first, then one or two plain lines on what it does. If something is ambiguous, make a sensible assumption and say so in a few words.",
    "Thank you so much!",
  );
  return truncate(scrub(lines.filter((x) => x !== "").join("\n")), MAX_TOTAL);
}

/**
 * The web-help prompt (Web button): the web AI answers FIRST, like a senior sub-agent
 * consulted before the local model writes the final reply.
 */
function craftWebHelpPrompt({ userText, files = [], history = [] }) {
  const t = String(userText ?? "").trim();
  if (!t) return "";
  const lines = [
    "Hi! I could really use your help with this, please.",
    "",
    "Here's what I'm trying to do:",
    t,
  ];
  lines.push(historyBlock(history));
  lines.push(fileBlock(files));
  lines.push(
    "",
    "Please give me your best and most complete answer — include the full reasoning, any code or steps I need, and point out anything I should double-check. If the request is vague, interpret it the way an expert would and cover the likely intent.",
    "Thank you so much in advance, I really appreciate it!",
  );
  return truncate(scrub(lines.filter((x) => x !== "").join("\n")), MAX_TOTAL);
}

/**
 * Code generation prompt: keeps webgen's exact machine-parse rules (TASK SPEC / OUTPUT
 * FILES / RULES with the path-comment contract — the local parser depends on them) but
 * frames the whole thing politely and humanly around them.
 */
function craftCodePrompt({ spec, language, sources = [], outputPaths = [] }) {
  const { buildPrompt } = require("./webgen.cjs");
  const core = buildPrompt({ spec, language, sources, outputPaths });
  return [
    "Hey, could you please help me write some code? You'd honestly be a lifesaver.",
    "",
    "I'm going to paste exactly what I need below, including the formatting I need back (I save the files straight from your code blocks, so the format part matters).",
    "",
    core,
    "",
    "Please make it complete and runnable, and please double-check it compiles and follows the rules above — I can't easily fix it on my side. Thank you so much!",
  ].join("\n");
}

/** Fix-round prompt: polite "my checker found these errors, please fix only these". */
function craftFixPrompt(originalSpecPrompt, digest) {
  return [
    "Thanks so much for the code! Unfortunately my checker found some problems when I ran it locally. Could you please fix ONLY the errors below and send me the corrected, complete files again, in the exact same format as before (fenced blocks, first line = path comment)?",
    "",
    originalSpecPrompt,
    "",
    "ERROR DIGEST:",
    String(digest ?? "").trim(),
    "",
    "I'd really appreciate you being careful with these exact errors. Thank you again!",
  ].join("\n");
}

/**
 * The "look for a solution" prompt: an action failed with a real error; ask a web AI
 * what's causing it and how to fix it. Includes the EXACT error text — verbatim.
 */
function craftFixAdvicePrompt({ task, failedTool, error }) {
  const lines = [
    "Hi, I'm stuck on an error and could really use your help, please.",
    "",
    "What I was trying to do:",
    truncate(String(task ?? ""), 2000),
  ];
  if (failedTool) lines.push("", `The step that failed: ${failedTool}`);
  lines.push(
    "",
    "The EXACT error I'm getting:",
    "```",
    truncate(String(error ?? "(no error text)"), 4000),
    "```",
    "",
    "Please explain in plain words what's causing this and give me the concrete fix (exact commands, code changes, or settings). If there are common causes for this exact error, please list them in order of likelihood.",
    "Thank you so much — I've been going in circles on this one!",
  );
  return truncate(scrub(lines.join("\n")), MAX_TOTAL);
}

/**
 * V5.14.5: the attachment prompt — the user pasted/attached real files (a screenshot, a
 * PDF, …) and asked the web AI to solve / modify / enhance / explain them. The files are
 * UPLOADED into the chat as real files; the prompt names them, asks the user's ask, and
 * pastes any locally-extracted PDF text so a text-only path still works. `wantMedia`
 * asks for generated/edited files back so they show in Ket's chat.
 * PATCH 34 Job B: for ChatGPT, PDFs are NOT uploaded - their text rides in the prompt.
 * serviceId selects the wording; without it (unknown service) the wording is unchanged.
 */
function craftAttachmentPrompt({ userText, files = [], serviceId = "" } = {}) {
  const t = String(userText ?? "").trim() || "Please look at the attached file(s) and help me with them.";
  const kept = (files ?? []).filter((f) => f && f.name).slice(0, 4);
  const chatgpt = String(serviceId ?? "") === "chatgpt";
  const isPdf = (f) => /pdf/i.test(String(f.mime ?? "")) || /\.pdf$/i.test(f.name);
  // a PDF whose upload is skipped (ChatGPT) says so honestly instead of "open the file"
  const skipped = kept.filter((f) => chatgpt && isPdf(f));
  const lines = [
    "Hi! I've attached some files to this message — could you please help me with them?",
    "",
    `Here's what I need: ${t}`,
    "",
    `The attached file(s): ${kept.map((f) => `${f.name}${f.mime ? ` (${f.mime})` : ""}`).join(", ")}`,
  ];
  if (skipped.length) {
    lines.push("", `Note: I could not attach ${skipped.map((f) => f.name).join(", ")} to this chat as a real file — the text I could extract from ${skipped.length > 1 ? "them" : "it"} is below; please read it carefully instead of opening a file.`);
  }
  const pdfTexts = kept.filter((f) => isPdf(f));
  for (const f of pdfTexts) {
    const excerpt = String(f.text ?? "").trim();
    if (!excerpt) continue;
    const intro = skipped.includes(f)
      ? `The text of ${f.name}:`
      : `The text I could extract from ${f.name} (so you can read it even without file support):`;
    lines.push("", intro, "\"\"\"", truncate(excerpt, 20000), "\"\"\"");
    if (f.textCut) lines.push("(text cut at 20000 characters)");
  }
  const lookAt = skipped.length === kept.length
    ? "Please read the pasted text above carefully, then do exactly what I asked — solve it, modify it, enhance it, explain it, whatever the request needs. Walk me through what it shows where it matters, and tell me honestly if any part seems incomplete."
    : "Please open and look at the attached file(s) properly, then do exactly what I asked — solve it, modify it, enhance it, explain it, whatever the request needs. Walk me through what the file shows where it matters, and tell me honestly if any part of a file you could not read.";
  lines.push(
    "",
    lookAt,
    "If you create or return any image or file in your answer, that's great — it gets shown right in my chat.",
    "Thank you so much — I really appreciate it!",
  );
  return truncate(scrub(lines.join("\n")), MAX_TOTAL);
}

module.exports = {
  craftConsultPrompt, craftWebHelpPrompt, craftCodePrompt, craftFixPrompt, craftFixAdvicePrompt, craftAttachmentPrompt,
};
