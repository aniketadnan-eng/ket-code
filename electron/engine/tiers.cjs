"use strict";

/**
 * Role tiers for Engine v2 (clean-room adaptation of the Hermes routing idea):
 *   chat    -> model that sends the final reply
 *   planner -> smart model that reasons and writes a numbered plan
 *   coder   -> model that reads, writes and runs tools (also parallel sub-agents)
 *   local   -> small local model: vision, summaries, review, quiet fallback
 *
 * The local model has ONE slot (PolyStrata). Every local call goes through
 * runLocalSerial so two local calls never run at the same time.
 */

let localChain = Promise.resolve();

/** Run `fn` after every earlier local call finished. One local call at a time. */
function runLocalSerial(fn) {
  const run = localChain.then(fn, fn);
  localChain = run.catch(() => {});
  return run;
}

/** Saved-model entry for a role, resolved through the main process context. */
function roleEntryOf(ctx, role) {
  try {
    return typeof ctx?.roleEntry === "function" ? ctx.roleEntry(role) || null : null;
  } catch {
    return null;
  }
}

const PLANNER_SYSTEM =
  "You are the Planner for KetCode. You reason carefully and write a short, concrete plan. " +
  "Do not edit files. Do not write full code files. Use this exact shape:\n" +
  "GOAL: one line\n" +
  "STEPS:\n1. <step> (files to touch)\n2. ...\n" +
  "RISKS: one line (or 'none')\n" +
  "CHECK: how to verify the work (tests or command)\n" +
  "Keep it under 400 words. Be specific to this project, not generic.";

/** True when the user clearly asks for a plan (short regex, no model call). */
function isPlanRequest(userText) {
  const t = String(userText || "");
  return (
    /\b(?:make|create|write|give|draft|need|draw|show)\b[^.\n]{0,24}\b(?:plan|roadmap|steps?)\b/i.test(t) ||
    /\bplan\s+(?:this|it|the|out|first|before)\b/i.test(t) ||
    /\bplan\s+mode\b/i.test(t)
  );
}

function cleanPlan(text) {
  return String(text || "")
    .replace(/^```[a-z]*\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim()
    .slice(0, 6000);
}

/**
 * Ask the Planner (cloud) for a plan. If it fails, is empty or times out,
 * the local core model writes a short plan instead. Never throws.
 */
async function runPlanner({
  userText = "",
  projectDir = "",
  mode = "auto",
  repoMap = "",
  plannerCall = null,
  localCall = null,
  signal,
  maxTokens = 1800,
} = {}) {
  const goal = String(userText || "").trim();
  if (!goal) return { ok: false, error: "empty goal" };
  if (typeof plannerCall === "function") {
    try {
      const prompt =
        `Project folder: ${projectDir || "."}\nMode: ${mode}\nCurrent date: ${new Date().toISOString().slice(0, 10)}\n` +
        (repoMap ? `\nREPO MAP:\n${String(repoMap).slice(0, 3000)}\n` : "") +
        `\nUSER REQUEST:\n${goal.slice(0, 6000)}`;
      const res = await plannerCall({
        messages: [{ role: "user", text: prompt }],
        systemPrompt: PLANNER_SYSTEM,
        maxTokens,
        signal,
        onEvent: () => {},
      });
      const text = cleanPlan(res?.text);
      if (res && !res.error && text) {
        return { ok: true, plan: text, by: "planner", model: res.requestedModel || res.model || "" };
      }
    } catch (err) {
      if (err?.aborted || signal?.aborted) return { ok: false, aborted: true, error: "aborted" };
    }
  }
  if (typeof localCall === "function") {
    try {
      const res = await localCall({
        messages: [
          {
            role: "user",
            text:
              "Make a short numbered plan (max 6 steps) for this task. " +
              "Reply with the plan only.\n\nTask: " + goal.slice(0, 1500),
          },
        ],
        maxTokens: 600,
        signal,
        onEvent: () => {},
      });
      const text = cleanPlan(res?.text);
      if (res && !res.error && text) {
        return { ok: true, plan: text, by: "local", model: res.requestedModel || res.model || "" };
      }
    } catch (err) {
      if (err?.aborted || signal?.aborted) return { ok: false, aborted: true, error: "aborted" };
    }
  }
  return { ok: false, error: "no planner available" };
}

/**
 * Wrap a caller so a cloud call that gives no reply within `ms` is aborted and
 * throws a plain error. The timer stops on the first streamed token or on resolve,
 * so a long but live answer is never cut. The outer turn signal still wins.
 */
function firstReplyTimeout(call, ms = 45000) {
  if (typeof call !== "function") return call;
  return async function callWithTimeout(args = {}) {
    const outer = args.signal;
    const ctl = new AbortController();
    let timer = null;
    let timedOut = false;
    const onOuterAbort = () => {
      try {
        ctl.abort();
      } catch {
        /* already aborted */
      }
    };
    if (outer) {
      if (outer.aborted) onOuterAbort();
      else if (typeof outer.addEventListener === "function") outer.addEventListener("abort", onOuterAbort, { once: true });
    }
    const clear = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    };
    if (ms > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        try {
          ctl.abort();
        } catch {
          /* already aborted */
        }
      }, ms);
      if (typeof timer.unref === "function") timer.unref();
    }
    const userDelta = args.onTextDelta;
    try {
      return await call({
        ...args,
        signal: ctl.signal,
        onTextDelta: (d) => {
          if (d) clear();
          if (typeof userDelta === "function") userDelta(d);
        },
      });
    } catch (err) {
      if (timedOut && !(outer && outer.aborted)) {
        throw new Error(`No answer within ${Math.round(ms / 1000)} s`);
      }
      throw err;
    } finally {
      clear();
      if (outer && typeof outer.removeEventListener === "function") outer.removeEventListener("abort", onOuterAbort);
    }
  };
}

/** Trimmed repo map for planner context; empty string when unavailable. */
function loadRepoMap(projectDir) {
  try {
    const m = require("../repomap.cjs").getRepoMap(projectDir);
    return m ? String(m).slice(0, 3000) : "";
  } catch {
    return "";
  }
}

module.exports = {
  roleEntryOf,
  runLocalSerial,
  runPlanner,
  firstReplyTimeout,
  isPlanRequest,
  loadRepoMap,
  PLANNER_SYSTEM,
};
