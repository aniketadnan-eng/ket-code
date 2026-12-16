// Hermes upgrade test: sub-agents route to the "normal" cloud model with full tools. Drives the
// REAL agent.runTurn with a fake provider (spawn_subagents tool call on turn 1) and intercepts
// subagents.runSubagents to capture the roleEntry + tool list handed to the sub-agent runner.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-sub-"));
const req = (m) => require(path.join(appRoot, "electron", m));
const agent = req("agent.cjs");
const subagents = req("subagents.cjs");
const providers = req("providers.cjs");

const NORMAL = { id: "m-normal", name: "normal", url: "http://127.0.0.1:20128/v1", protocol: "openai", apiKey: "***", model: "qwen4-35b-a3b-gsq-rco-iq3_xxs" };
const CODER = { id: "m-coder", name: "coder", url: "http://127.0.0.1:1234/v1", protocol: "openai", apiKey: "***", model: "other-model" };

// spawn_subagents' inputSchema (tools.cjs:281-287) requires an "agents" array — the fixture must match that shape.
const SPAWN_CALL = { text: "", toolCalls: [{ id: "s1", name: "spawn_subagents", args: { agents: [{ role: "Coder", task: "do a thing" }] } }] };

describe("Hermes: sub-agents route to the 'normal' cloud model", () => {
  it("resolveEntryByName('normal') is the roleEntry handed to runSubagents", async () => {
    let captured = null;
    const origRunSub = subagents.runSubagents;
    subagents.runSubagents = async (agents, opts) => { captured = opts; return { ok: true, agents: [] }; };
    const origCWF = providers.completeWithFallback;
    let calls = 0;
    providers.completeWithFallback = async () => {
      calls += 1;
      if (calls === 1) return SPAWN_CALL;
      return { text: "plan complete", toolCalls: [] };
    };
    try {
      const settings = { get: () => ({ pipeline: {}, webconsult: {}, routing: {} }) };
      const ctx = {
        settings, webPool: {}, webAttachments: [], dataDir: tmp(),
        resolveEntryByName: (name) => (String(name).toLowerCase() === "normal" ? NORMAL : null),
        roleEntry: () => null, // must NOT be used when resolveEntryByName exists
      };
      const r = await agent.runTurn({
        userText: "delegate a task to a sub-agent", mode: "agent", routeMode: "auto",
        entries: [NORMAL], primaryId: "m-normal", settings, ctx,
        onEvent: () => {},
      });
      expect(r.ok !== false).toBe(true);
      expect(captured).not.toBeNull();
      expect(captured.roleEntry?.name).toBe("normal");
      expect(captured.roleEntry?.url).toBe("http://127.0.0.1:20128/v1");
      // The runner builds the worker tool list internally (runLegacy -> toolDefs);
      // real execution is proven by the "workers execute tools" test below.
      expect(captured.ctx).toBeTruthy();
      expect(Array.isArray(captured.entries)).toBe(true);
    } finally {
      subagents.runSubagents = origRunSub;
      providers.completeWithFallback = origCWF;
    }
  }, 30000);

  it("falls back to the coder role entry when there is no resolveEntryByName", async () => {
    let captured = null;
    const origRunSub = subagents.runSubagents;
    subagents.runSubagents = async (agents, opts) => { captured = opts; return { ok: true, agents: [] }; };
    const origCWF = providers.completeWithFallback;
    let calls = 0;
    providers.completeWithFallback = async () => {
      calls += 1;
      if (calls === 1) return SPAWN_CALL;
      return { text: "plan complete", toolCalls: [] };
    };
    try {
      const settings = { get: () => ({ pipeline: {}, webconsult: {}, routing: {} }) };
      const ctx = { settings, webPool: {}, webAttachments: [], dataDir: tmp(), roleEntry: () => CODER };
      await agent.runTurn({
        userText: "delegate a task", mode: "agent", routeMode: "auto",
        entries: [CODER], primaryId: "m-coder", settings, ctx, onEvent: () => {},
      });
      expect(captured?.roleEntry?.name).toBe("coder");
    } finally {
      subagents.runSubagents = origRunSub;
      providers.completeWithFallback = origCWF;
    }
  }, 30000);

  it("workers of the 'normal' entry actually execute tools and return structured results", async () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "pkg.json"), "{\"name\":\"ket\"}");
    const origCWF = providers.completeWithFallback;
    let n = 0;
    let firstReq = null;
    providers.completeWithFallback = async (req) => {
      if (firstReq === null) firstReq = req;
      n += 1;
      // First worker call: ask for a real read_file; second: final report, no tools.
      if (n === 1) return { text: "", toolCalls: [{ id: "t1", name: "read_file", args: { path: "pkg.json" } }] };
      return { text: "read complete", toolCalls: [] };
    };
    try {
      const ctx = { projectDir: dir, settings: { get: () => ({ pipeline: {} }) }, usage: { record: () => {} }, dataDir: tmp() };
      const res = await subagents.runSubagents(
        [{ role: "Coder", task: "read pkg.json" }],
        { ctx, entries: [NORMAL], roleEntry: NORMAL, emit: () => {}, mode: "auto", signal: new AbortController().signal },
      );
      expect(res.ok).toBe(true);
      const a = res.agents[0];
      expect(a.failed).toBe("");
      // The worker request went to the "normal" entry, not some other pool.
      expect(firstReq.url).toBe(NORMAL.url);
      expect(firstReq.model).toBe(NORMAL.model);
      // The worker really executed a tool and returned a structured result.
      expect(a.toolResults).toHaveLength(1);
      expect(a.toolResults[0].name).toBe("read_file");
      expect(a.toolResults[0].result.ok).toBe(true);
      expect(String(a.toolResults[0].result.text)).toContain("ket");
      expect(a.report).toContain("read complete");
    } finally {
      providers.completeWithFallback = origCWF;
    }
  }, 30000);
});
