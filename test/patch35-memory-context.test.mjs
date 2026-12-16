// PATCH 35 — cross-session memory context (Hermes-style).
// Bug shape: Ket starts every new session knowing nothing — remembered facts
// (memory.json via memory_write) are never shown to the model, and the system
// prompt never tells it to save durable facts. These tests fail on the unfixed
// tree and pass after the patch. Preservation tests pass before AND after.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-mc-"));
const providers = require(path.join(appRoot, "electron", "providers.cjs"));
const { runTurn, systemPrompt } = require(path.join(appRoot, "electron", "agent.cjs"));
const { Memory } = require(path.join(appRoot, "electron", "tools.cjs"));

async function drive({ memory, userText = "hello" }) {
  const settings = { get: () => ({ pipeline: { rounds: 1, maxSteps: 25 }, webconsult: { enabled: false } }) };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir: null, settings, webAttachments: [], memory };
  const origDec = providers.complete;
  const origMain = providers.completeWithFallback;
  const calls = [];
  providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
  providers.completeWithFallback = async (cfg) => {
    calls.push(cfg);
    return { text: "hi there" };
  };
  let out;
  try {
    out = await runTurn({ history: [], userText, mode: "auto", entries, primaryId: "m1", settings, ctx, routeMode: "auto" });
  } finally {
    providers.complete = origDec;
    providers.completeWithFallback = origMain;
  }
  return { out, calls };
}

const systemText = (calls) => String(calls[0].messages.find((m) => m.role === "system")?.text ?? "");

describe("patch35 memory context", () => {
  it("BUG-SHAPE: remembered facts reach the model in a fresh session", async () => {
    const { calls } = await drive({ memory: { read: () => "prefers concise answers: yes\nstudy focus: CSE173" } });
    const sys = systemText(calls);
    expect(sys).toContain("prefers concise answers");
    expect(sys).toContain("study focus: CSE173");
  });

  it("BUG-SHAPE: system prompt tells the agent to save durable facts", () => {
    const p = systemPrompt({ mode: "auto", tools: [], projectDir: null, now: new Date(), fullAccess: false });
    expect(p).toMatch(/memory_write/);
  });

  it("BUG-SHAPE: very long memory is capped, not dumped whole", async () => {
    const big = "k: " + "x".repeat(9000);
    const { calls } = await drive({ memory: { read: () => big } });
    const sys = systemText(calls);
    expect(sys).toContain("memory_read"); // truncation marker present
    expect(sys).not.toContain("x".repeat(4500)); // the full dump never reaches the model
    expect(sys.length).toBeLessThan(6500); // base prompt + capped block only
  });

  it("PRESERVATION: empty memory adds no memory block", async () => {
    const { calls } = await drive({ memory: { read: () => "" } });
    expect(systemText(calls)).not.toContain("Remembered facts from previous sessions");
  });

  it("PRESERVATION: a ctx without memory never crashes the turn", async () => {
    const { out, calls } = await drive({ memory: undefined });
    expect(calls.length).toBeGreaterThan(0);
    expect(String(out?.text ?? "")).toBe("hi there");
  });

  it("PRESERVATION: a throwing memory store never breaks the turn", async () => {
    const { out, calls } = await drive({ memory: { read: () => { throw new Error("disk gone"); } } });
    expect(calls.length).toBeGreaterThan(0);
    expect(String(out?.text ?? "")).toBe("hi there");
    expect(systemText(calls)).not.toContain("Remembered facts from previous sessions");
  });

  it("PRESERVATION: Memory write/read roundtrip still works", () => {
    const dir = tmp();
    const m = new Memory(dir);
    m.write("home city", "Dhaka");
    expect(m.read("home city")).toBe("Dhaka");
    expect(m.read()).toContain("home city: Dhaka");
    const m2 = new Memory(dir); // reload from disk
    expect(m2.read("home city")).toBe("Dhaka");
  });
});