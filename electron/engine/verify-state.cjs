"use strict";

/**
 * Tracks file edits vs. verification runs and fires at most ONE
 * automatic continuation nudge if the model stops with narration-only text
 * or edited files without running a check (fixing B4).
 */

const VERIFY_CMD_RE = /\b(vitest|jest|mocha|pytest|unittest|cargo\s+test|go\s+test|npm\s+(?:test|run\s+(?:build|lint|test|check))|node\s+(?:--check|--test|-e\b)|tsc|eslint)\b/i;

function createVerifyState() {
  const editedFiles = new Set();
  let verified = false;
  let nudgeFired = false;

  function recordToolCall(toolName, args = {}, result = {}) {
    if (!result) return;
    if (toolName === "edit_file" || toolName === "write_file") {
      if (result.ok !== false && args.path) {
        editedFiles.add(String(args.path));
        verified = false; // New edit invalidates prior verification — must re-check
      }
    } else if (toolName === "read_file" || toolName === "list_dir" || toolName === "grep") {
      // Reading does not count as verification of an edit.
    } else if (toolName === "run_command") {
      const exitCode = result.exitCode ?? result.code ?? result.exit;
      const hasExitStatus = exitCode != null;
      const succeeded = result.ok !== false && (!hasExitStatus || Number(exitCode) === 0) && !result.timedOut;
      if (VERIFY_CMD_RE.test(String(args.command || ""))) verified = succeeded;
    }
  }

  /**
   * Decide whether to fire a single continuation nudge when the model
   * finishes a step without tool calls.
   * @returns {{ shouldNudge: boolean, reason?: string, prompt?: string }}
   */
  // Narration-only stop: the model said it would use a tool but called none.
  // Only fires when the user actually asked for work, and the promise names an action.
  // "let me know" or "I'll assist you" in a chat answer must NOT trigger a second reply.
  const ACTION_REQUEST_RE =
    /\b(?:fix|edit|write|create|add|remove|delete|update|change|rename|move|run|test|build|install|check|read|find|search|grep|inspect|review|debug|refactor|open|list|show|look at|apply|implement|commit|clean|summari[sz]e|analy[sz]e)\b/i;
  const NARRATION_RE =
    /\b(?:let me(?: now)? (?:check|look|read|run|search|find|inspect|open|try|test|fix|edit|update|write|create|execute|do)|i(?:'ll| will)(?: now)? (?:check|look|read|run|search|find|inspect|open|try|test|fix|edit|update|write|create|execute|do)|next,? i (?:will|am going to))\b/i;
  function checkNudge({ hadToolCallsInTurn, text, userText = "" }) {
    if (nudgeFired) return { shouldNudge: false };

    if (editedFiles.size > 0 && !verified) {
      nudgeFired = true;
      return {
        shouldNudge: true,
        reason: "unverified_edits",
        prompt:
          "You edited files without running a verification check. Run a targeted test (`npx vitest run <file>`) or check now before finishing.",
      };
    }

    if (
      !hadToolCallsInTurn &&
      String(text || "").trim().length > 0 &&
      ACTION_REQUEST_RE.test(String(userText || "")) &&
      NARRATION_RE.test(text)
    ) {
      nudgeFired = true;
      return {
        shouldNudge: true,
        reason: "narration_only",
        prompt: "Do not just narrate your next step — execute the tool call now.",
      };
    }

    return { shouldNudge: false };
  }

  return {
    recordToolCall,
    checkNudge,
    get editedCount() {
      return editedFiles.size;
    },
    get isVerified() {
      return verified;
    },
    get nudgeFired() {
      return nudgeFired;
    },
  };
}

module.exports = { createVerifyState, VERIFY_CMD_RE };
