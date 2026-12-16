"use strict";

const { createToolGateway } = require("./tool-gateway.cjs");
const { runCoreLoop } = require("./core-loop.cjs");

/**
 * KetCode Engine v2 — Entry Point
 *
 * Implements the exact `runTurn(opts)` contract expected by `electron/main.cjs`
 * and `electron/orchwiring.cjs`:
 *   returns { ok: boolean, text: string, toolResults: Array, stopped?: boolean, usage?: object }
 *   emits events via `opts.onEvent(payload)` including `{ tier: { id, label, model } }`
 */
async function runTurn(opts = {}) {
  const {
    userText = "",
    history = [],
    mode = "ask",
    entries = [],
    settings,
    ctx = {},
    onEvent,
    signal,
    callModel,
  } = opts;

  const emit = typeof onEvent === "function" ? onEvent : () => {};
  const modelLabel = entries?.[0]?.model || "default";

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: "", toolResults: [] };
  }

  const s = typeof settings?.get === "function" ? settings.get() : settings || {};
  const projectDir = s?.projects?.current || ctx?.projectDir || process.cwd();
  const fullAccess = Boolean(s?.fullAccess);
  const alwaysAllowed = s?.alwaysAllowed || [];

  const gateway = createToolGateway({
    projectDir,
    mode,
    alwaysAllowed,
    fullAccess,
    onAsk: ctx?.onAsk || null,
    onRepoMapRefresh: ctx?.onRepoMapRefresh || null,
  });

  if (typeof callModel !== "function") {
    emit({ tier: { id: "v2", label: "Engine v2", model: modelLabel } });
    return { ok: true, text: "", toolResults: [], stopped: false };
  }

  return runCoreLoop({
    userText,
    history,
    mode,
    projectDir,
    fullAccess,
    modelLabel,
    gateway,
    callModel,
    onEvent: emit,
    signal,
  });
}

module.exports = { runTurn };
