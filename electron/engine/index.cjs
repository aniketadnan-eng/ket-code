"use strict";

/**
 * KetCode Engine v2 — Entry Point
 *
 * Implements the exact `runTurn(opts)` contract expected by `electron/main.cjs`
 * and `electron/orchwiring.cjs`:
 *   returns { ok: boolean, text: string, toolResults: Array, stopped?: boolean, usage?: object }
 *   emits events via `opts.onEvent(payload)` including `{ tier: { id, label, model } }`
 */

async function runTurn(opts = {}) {
  const { onEvent, signal } = opts;
  const emit = typeof onEvent === "function" ? onEvent : () => {};

  if (signal?.aborted) {
    return { ok: false, aborted: true, text: "", toolResults: [] };
  }

  // Phase 2 will delegate to core-loop.cjs + tool-gateway.cjs
  emit({ tier: { id: "v2", label: "Engine v2", model: opts.entries?.[0]?.model || "default" } });
  return {
    ok: true,
    text: "",
    toolResults: [],
    stopped: false,
  };
}

module.exports = { runTurn };
