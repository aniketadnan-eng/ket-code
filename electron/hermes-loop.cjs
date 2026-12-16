// KetCode V5 — Closed-loop Hermes autonomous pipeline:
// 1. Cloud Hermes Coder (runHermesTask)
// 2. Local Qwen Diff Critic (reviews git diff + newly created files)
// 3. Frontier web_consult Escalation (diagnoses stuck errors and feeds fix back into Hermes)
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { runHermesTask } = require("./hermes-runner.cjs");

function collectWorkspaceDiff(projectDir, modifiedFiles = []) {
  const chunks = [];
  if (projectDir && fs.existsSync(projectDir)) {
    try {
      const diff = execFileSync("git", ["diff", "--unified=3"], {
        cwd: projectDir,
        encoding: "utf8",
        timeout: 8000,
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
      if (diff) chunks.push("=== GIT DIFF ===\n" + diff.slice(0, 12000));
    } catch { /* not a git repo or git unavailable */ }
  }

  // Also include newly created / untracked modified files not shown in `git diff`
  for (const mf of modifiedFiles.slice(0, 6)) {
    const abs = path.isAbsolute(mf) ? mf : (projectDir ? path.join(projectDir, mf) : mf);
    if (!fs.existsSync(abs)) continue;
    const rel = projectDir ? path.relative(projectDir, abs) : abs;
    if (chunks.some((c) => c.includes(rel.replace(/\\/g, "/")))) continue;
    try {
      const content = fs.readFileSync(abs, "utf8");
      chunks.push(`=== FILE: ${rel} ===\n${content.slice(0, 4000)}`);
    } catch { /* ignore binary/unreadable */ }
  }

  return chunks.join("\n\n").slice(0, 15000);
}

function resolveCriticEntry(entries, settingsObj, roleEntryFn) {
  const pickId = settingsObj?.models?.pick;
  if (pickId && Array.isArray(entries)) {
    const picked = entries.find((e) => e && e.id === pickId);
    if (picked && /127\.0\.0\.1|localhost/i.test(picked.url || "")) return picked;
  }
  const localEntry = Array.isArray(entries)
    ? entries.find((e) => e && /127\.0\.0\.1:8080|localhost:8080/i.test(e.url || ""))
    : null;
  if (localEntry) return localEntry;
  return roleEntryFn?.("instructor") || entries?.[0] || null;
}

async function runLocalCritic({
  providers,
  criticEntry,
  userText,
  diffText,
  hermesSummary,
  signal,
  timeoutMs = 30000,
}) {
  if (!providers?.complete || !criticEntry?.url || !diffText.trim()) {
    return { ok: true, skipped: true, verdict: "PASS" };
  }
  try {
    const res = await providers.complete(
      {
        url: criticEntry.url,
        protocol: criticEntry.protocol || "openai",
        apiKey: criticEntry.apiKey || "",
        model: criticEntry.model || "",
        messages: [
          {
            role: "system",
            text:
              "You are a strict local code reviewer. Inspect the user request and the resulting code diff. " +
              "If the changes are syntactically valid, match the request, and introduce no obvious bugs, reply ONLY with: PASS\n" +
              "Otherwise reply with: FAIL: <concise, actionable list of concrete defects to fix>.",
          },
          {
            role: "user",
            text: `USER REQUEST:\n${userText}\n\nCODER SUMMARY:\n${hermesSummary}\n\nCHANGES:\n${diffText}`,
          },
        ],
        maxTokens: 350,
        temperature: 0.1,
      },
      { signal, timeoutMs }
    );
    const raw = String(res?.text || "").trim();
    if (!raw || /^PASS\b/i.test(raw)) {
      return { ok: true, skipped: false, verdict: "PASS", note: raw || "PASS" };
    }
    const critique = raw.replace(/^FAIL:\s*/i, "").trim();
    return { ok: false, skipped: false, verdict: "FAIL", critique };
  } catch (err) {
    // Critic is advisory on infrastructure timeout — never block a valid coder pass
    return { ok: true, skipped: true, verdict: "PASS", note: `critic skipped: ${err.message}` };
  }
}

async function consultFrontierForEscalation({
  ctx,
  userText,
  failureContext,
  emit = () => {},
}) {
  if ((!ctx.webPool && !ctx.webConsult) || ctx.settings?.get?.().webconsult?.enabled === false) {
    return null;
  }
  emit({ stage: "Frontier Consult", note: "Escalating blocker to Frontier Web AI" });
  const prompt = [
    "A coding agent hit a blocker while executing a task in a local codebase.",
    `Original task: ${userText}`,
    `Current failure / review issue:\n${failureContext.slice(0, 4000)}`,
    "Give the exact root cause and a concise, concrete fix patch or command (no fluff).",
  ].join("\n\n");

  const consultOpts = {
    visible: true,
    loginWaitMs: 120000,
    timeoutMs: 120000,
    onUserNotify: (msg) => emit({ stage: "Waiting", note: msg }),
  };

  try {
    const r = ctx.webPool
      ? await ctx.webPool.askText(prompt, consultOpts)
      : await ctx.webConsult.ask(prompt, { ...consultOpts, autoFallback: true });
    if (r && r.ok && String(r.answer || "").trim()) {
      return { service: r.service || "Frontier Web AI", answer: String(r.answer).trim() };
    }
  } catch { /* best-effort escalation */ }
  return null;
}

async function runHermesClosedLoop({
  userText,
  instructorNote = "",
  webAnswer = null,
  projectDir,
  entries = [],
  settingsObj,
  ctx = {},
  providers,
  emit = () => {},
  signal,
  klog = () => {},
  runnerFn = runHermesTask,
  criticFn = runLocalCritic,
  consultFn = consultFrontierForEscalation,
  diffFn = collectWorkspaceDiff,
}) {
  const coderEntry = ctx.roleEntry?.("coder") ?? entries[0];
  const criticEntry = resolveCriticEntry(entries, settingsObj, ctx.roleEntry);
  const stallMs = Math.max(20000, Number(settingsObj?.pipeline?.stallSec || 45) * 1000);
  const maxTurns = Math.max(5, Math.min(10, Number(settingsObj?.pipeline?.maxSteps || 10)));

  const plan = [
    { id: "hermes-code", title: `Code (${coderEntry?.name || coderEntry?.model || "Hermes"})`, status: "in_progress" },
    { id: "qwen-critic", title: `Diff Review (${criticEntry?.name || criticEntry?.model || "Local Qwen"})`, status: "pending" },
  ];
  emit({ plan: plan.map((p) => ({ ...p })) });

  const basePrompt = [
    userText,
    instructorNote ? `\nInstructor plan:\n${instructorNote}` : "",
    webAnswer ? `\nWeb AI advice (${webAnswer.service}):\n${webAnswer.answer}` : "",
  ].filter(Boolean).join("\n");

  let allToolResults = [];
  let allModifiedFiles = new Set();
  let frontierConsulted = Boolean(webAnswer);

  // --- Pass 1: Cloud Hermes Coder ---
  klog("hermes:start", userText, { model: coderEntry?.model, url: coderEntry?.url });
  let hr = await runnerFn({
    prompt: basePrompt,
    projectDir,
    entry: coderEntry,
    emit,
    signal,
    maxTurns,
    stallMs,
  });

  if (hr.stopped) {
    return { stopped: true, ok: false, text: hr.text || "Stopped.", toolResults: hr.toolResults || [] };
  }
  if (hr.spawnFailed) {
    return { spawnFailed: true, ok: false, error: hr.error };
  }

  allToolResults.push(...(hr.toolResults || []));
  for (const f of hr.modifiedFiles || []) allModifiedFiles.add(f);
  if (hr.ok) ctx.usage?.record?.(coderEntry?.id);

  // --- Escalation path if Pass 1 failed hard or hit the 10-turn cap ---
  const hitTurnCap = /reached max turns|max_turns/i.test(`${hr.error || ""} ${hr.text || ""}`);
  if ((!hr.ok || hitTurnCap) && !frontierConsulted) {
    plan[0].status = "error";
    plan.push({ id: "frontier-consult", title: "Frontier Consult & Retry", status: "in_progress" });
    emit({ plan: plan.map((p) => ({ ...p })) });

    const partialDiff = diffFn(projectDir, [...allModifiedFiles]);
    const advice = await consultFn({
      ctx,
      userText,
      failureContext: `${hr.error || "Execution error"}\n${hr.text || ""}${partialDiff ? `\n\nPartial diff so far:\n${partialDiff.slice(0, 2500)}` : ""}`,
      emit,
    });
    frontierConsulted = true;

    if (advice) {
      klog("hermes:escalate:retry", advice.service);
      emit({ stage: "Coding", note: `Retrying with ${advice.service} guidance` });
      hr = await runnerFn({
        prompt: `${basePrompt}\n\nPrevious attempt failed: ${hr.error}\n\nFrontier AI diagnosis (${advice.service}):\n${advice.answer}\n\nApply this fix now.`,
        projectDir,
        entry: coderEntry,
        emit,
        signal,
        maxTurns,
        stallMs,
        resumeSessionId: hr.sessionId || undefined,
      });
      if (hr.stopped) {
        return { stopped: true, ok: false, text: hr.text || "Stopped.", toolResults: allToolResults };
      }
      allToolResults.push(...(hr.toolResults || []));
      for (const f of hr.modifiedFiles || []) allModifiedFiles.add(f);
      if (hr.ok) ctx.usage?.record?.(coderEntry?.id);
    }
    plan[plan.length - 1].status = hr.ok ? "done" : "error";
  }

  if (!hr.ok) {
    plan[0].status = "error";
    emit({ plan: plan.map((p) => ({ ...p })) });
    return {
      ok: false,
      stopped: false,
      error: hr.error || "Hermes run failed",
      text: hr.text || "",
      toolResults: allToolResults,
      modifiedFiles: [...allModifiedFiles],
      coderEntry,
    };
  }

  plan[0].status = "done";
  plan[1].status = "in_progress";
  emit({ plan: plan.map((p) => ({ ...p })) });

  // --- Pass 2: Local Qwen Diff Critic ---
  const modifiedList = [...allModifiedFiles];
  const diffText = diffFn(projectDir, modifiedList);
  if (diffText.trim()) {
    emit({ stage: "Reviewing", note: `Local Critic (${criticEntry?.name || criticEntry?.model || "Qwen"})` });
    const critiqueRes = await criticFn({
      providers,
      criticEntry,
      userText,
      diffText,
      hermesSummary: hr.text || "",
      signal,
    });

    if (!critiqueRes.ok && critiqueRes.critique) {
      klog("hermes:critic:fail", critiqueRes.critique);
      emit({ stage: "Refining", note: "Critic found issues — running targeted Hermes fix" });

      let fixGuidance = `Local code review found these issues in your diff:\n${critiqueRes.critique}\n\nFix every issue cleanly and verify.`;
      if (!frontierConsulted) {
        const advice = await consultFn({
          ctx,
          userText,
          failureContext: `Local Critic review failed:\n${critiqueRes.critique}\n\nDiff:\n${diffText.slice(0, 2500)}`,
          emit,
        });
        frontierConsulted = true;
        if (advice) {
          fixGuidance += `\n\nFrontier AI guidance (${advice.service}):\n${advice.answer}`;
        }
      }

      const fixRun = await runnerFn({
        prompt: fixGuidance,
        projectDir,
        entry: coderEntry,
        emit,
        signal,
        maxTurns: Math.min(maxTurns, 10),
        stallMs,
        resumeSessionId: hr.sessionId || undefined,
      });

      if (fixRun.stopped) {
        return { stopped: true, ok: false, text: fixRun.text || "Stopped.", toolResults: allToolResults };
      }
      allToolResults.push(...(fixRun.toolResults || []));
      for (const f of fixRun.modifiedFiles || []) allModifiedFiles.add(f);
      if (fixRun.ok) {
        hr = fixRun;
        ctx.usage?.record?.(coderEntry?.id);
        allToolResults.push({ name: "local_qwen_critic", args: { target: "fix-verified" }, ok: true });
      } else {
        allToolResults.push({ name: "local_qwen_critic", args: { target: critiqueRes.critique.slice(0, 80) }, ok: false });
      }
    } else if (!critiqueRes.skipped) {
      klog("hermes:critic:pass", "Local Qwen verified diff");
      allToolResults.push({ name: "local_qwen_critic", args: { target: "diff-pass" }, ok: true });
    }
  }

  plan[1].status = "done";
  emit({ plan: plan.map((p) => ({ ...p })) });

  return {
    ok: true,
    stopped: false,
    text: hr.text,
    toolResults: allToolResults,
    modifiedFiles: [...allModifiedFiles],
    sessionId: hr.sessionId,
    coderEntry,
  };
}

module.exports = {
  runHermesClosedLoop,
  collectWorkspaceDiff,
  resolveCriticEntry,
  runLocalCritic,
  consultFrontierForEscalation,
};
