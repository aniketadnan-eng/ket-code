import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { createCloudHealth } = require("../../electron/engine/cloud-reliability.cjs");

const localEntry = { id: "local", name: "Local", url: "http://127.0.0.1:8080/v1", model: "local-qwen", local: true };
const cloudEntry = { id: "cloud", name: "Cloud", url: "https://cloud.example/v1", model: "cloud-coder", local: false };

const SCENARIOS = {
  "cloud up": { down: [] },
  "cloud down": { down: ["cloud"] },
  "cloud slow": { slow: ["cloud"] },
  "local down": { down: ["local"] },
  "both down": { down: ["cloud", "local"] },
};

const INTENTS = {
  chat: "hi",
  task: "fix the bug in src/app.js",
  vague: "make it nicer",
};

function workerSet(name) {
  if (name === "both") return [cloudEntry, localEntry];
  if (name === "cloud-only") return [cloudEntry];
  return [localEntry];
}

function roleEntriesFor(name) {
  if (name === "cloud-only") return { coder: cloudEntry };
  if (name === "local-only") return { chat: localEntry, local: localEntry };
  return { coder: cloudEntry, chat: localEntry, local: localEntry };
}

function expectedWorker(strategy, workers, intent, cloudHealthy) {
  const hasCloud = workers !== "local-only";
  const hasLocal = workers !== "cloud-only";
  if (intent === "chat") return "fast-reply";
  if (strategy === "local-first") return hasLocal ? "local" : "cloud";
  if (strategy === "cloud-first") {
    if (!hasCloud) return "local";
    return cloudHealthy ? "cloud" : hasLocal ? "local" : "cloud";
  }
  // auto: task/vague -> cloud unless cloud is absent or circuit is open
  if (hasCloud && cloudHealthy) return "cloud";
  return hasLocal ? "local" : "cloud";
}

describe("routing matrix: strategy x worker availability x intent", () => {
  const rows = [];
  for (const strategy of ["auto", "cloud-first", "local-first"]) {
    for (const workers of ["both", "cloud-only", "local-only"]) {
      for (const [intentName, userText] of Object.entries(INTENTS)) {
        for (const [scenario, cfg] of Object.entries(SCENARIOS)) {
          rows.push({ strategy, workers, intentName, intent: intentName, userText, scenario, cfg });
        }
      }
    }
  }

  it.each(rows)("$strategy / $workers / $intent / $scenario", async ({ strategy, workers, intent, userText, cfg }) => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-matrix-"));
    const entries = workerSet(workers);
    const roleEntries = roleEntriesFor(workers);
    const called = [];
    const events = [];
    const makeCaller = ([entry]) => async () => {
      called.push(entry.id);
      if ((cfg.slow || []).includes(entry.id)) {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error(`${entry.id} timeout`);
      }
      if ((cfg.down || []).includes(entry.id)) throw new Error(`${entry.id} down`);
      return { text: `answer from ${entry.id}`, toolCalls: [] };
    };
    const callModel = async () => {
      const e = entries[0];
      called.push(e ? e.id : "none");
      throw new Error("pool down");
    };
    try {
      const res = await runTurn({
        userText,
        mode: "auto",
        projectDir: ws,
        entries,
        settings: { pipeline: { strategy, maxSteps: 4 }, skills: { enabled: false } },
        strategy,
        cloudHealth: createCloudHealth(),
        callModel,
        makeCaller,
        ctx: { projectDir: ws, roleEntry: (r) => roleEntries[r] || null },
        onEvent: (e) => events.push(e),
      });
      if (intent === "chat") {
        expect(res.ok).toBe(true);
        expect(res.text).toMatch(/ready whenever/i);
        expect(called).toEqual([]);
        return;
      }
      const primary = expectedWorker(strategy, workers, intent, true);
      const isDown = (id) => (cfg.down || []).includes(id) || (cfg.slow || []).includes(id);
      const primaryDown = isDown(primary);
      const hasBoth = workers === "both";
      // Which worker can take over when the primary fails?
      let fallback = null;
      if (hasBoth && primary === "cloud" && strategy !== "local-first") fallback = "local";
      if (hasBoth && primary === "local" && strategy === "local-first") fallback = "cloud";
      if (!primaryDown) {
        expect(res.ok).toBe(true);
        expect(res.tier).toBe(primary);
        expect(res.text).toContain(`answer from ${primary}`);
      } else if (fallback && !isDown(fallback)) {
        expect(res.ok).toBe(true);
        expect(res.tier).toBe(fallback);
        expect(res.text).toContain(`answer from ${fallback}`);
        if (primary === "local") expect(res.fallbackFrom).toBe("local");
        else expect(["coder", "chat", "cloud"]).toContain(res.fallbackFrom);
      } else {
        // Both workers failed, or there is no fallback: must return a normal error result.
        expect(res.ok).toBe(false);
        expect(String(res.error || "")).toMatch(/down|timeout/);
        expect(String(res.text || "").trim().length).toBeGreaterThan(0);
        expect(events.some((e) => e.error)).toBe(true);
      }
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("shows the circuit-open note and skips Cloud when the breaker is open", async () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), "ket-matrix-open-"));
    const health = createCloudHealth();
    health.recordFailure("x");
    health.recordFailure("x");
    health.recordFailure("x");
    expect(health.isOpen()).toBe(true);
    const called = [];
    const events = [];
    const makeCaller = ([entry]) => async () => {
      called.push(entry.id);
      return { text: `answer from ${entry.id}`, toolCalls: [] };
    };
    try {
      const res = await runTurn({
        userText: "fix the bug in src/app.js",
        mode: "auto",
        projectDir: ws,
        entries: [cloudEntry, localEntry],
        settings: { pipeline: { strategy: "auto", maxSteps: 4 }, skills: { enabled: false } },
        strategy: "auto",
        cloudHealth: health,
        callModel: async () => ({ text: "x", toolCalls: [] }),
        makeCaller,
        ctx: { projectDir: ws, roleEntry: (r) => ({ coder: cloudEntry, chat: localEntry, local: localEntry }[r] || null) },
        onEvent: (e) => events.push(e),
      });
      expect(res.ok).toBe(true);
      expect(res.tier).toBe("local");
      expect(called).toEqual(["local"]);
      expect(events.some((e) => e.stage === "Cloud unavailable, using Local")).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
