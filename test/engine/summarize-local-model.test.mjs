// The background summariser runs on the Local entry. A local entry is usually saved with the
// generic id "qwen" (or none at all), so it must resolve the served model id the same way every
// other call path does — otherwise the session never gets a summary and history grows forever.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { maybeSummarize } = require("../../electron/summarize.cjs");

function mkMsgs(n) {
  return Array.from({ length: n }, (_, i) => ({ r: i % 2 ? "b" : "u", text: `message ${i} about the build`, t: Date.now() }));
}

describe("summarizer resolves the local model id", () => {
  it("probes /models for a local entry with a generic id and passes the real one", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sum-"));
    const store = { setSummary: () => {} };
    const seen = [];
    const providers = {
      resolveLocalModel: async ({ model }) => { seen.push(`resolve:${model}`); return "swift-qwen4-35b-a3b-iq3"; },
      complete: async (cfg) => { seen.push(`complete:${cfg.model}:${cfg.local}`); return { text: "Summary: fixed the build." }; },
    };
    const res = await maybeSummarize({
      sessionId: "s1",
      session: { msgs: mkMsgs(30), summary: "", summaryUpTo: 0 },
      entry: { url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen", apiKey: "" },
      store,
      providers,
    });
    expect(res.ok).toBe(true);
    expect(seen).toContain("resolve:qwen");
    expect(seen.some((s) => s === "complete:swift-qwen4-35b-a3b-iq3:true")).toBe(true);
  });

  it("leaves a cloud entry's model id untouched and marks it cloud", async () => {
    const store = { setSummary: () => {} };
    let cfg = null;
    const providers = {
      resolveLocalModel: async () => { throw new Error("must not probe a cloud endpoint"); },
      complete: async (c) => { cfg = c; return { text: "Cloud summary." }; },
    };
    await maybeSummarize({
      sessionId: "s2",
      session: { msgs: mkMsgs(30), summary: "", summaryUpTo: 0 },
      entry: { url: "https://api.example.com/v1", protocol: "openai", model: "gpt-x", apiKey: "k" },
      store,
      providers,
    });
    expect(cfg.model).toBe("gpt-x");
    expect(cfg.local).toBe(false);
  });

  it("a failed probe still sends the saved id (no summary is better than a crash)", async () => {
    const store = { setSummary: () => {} };
    let cfg = null;
    const providers = {
      resolveLocalModel: async () => { throw new Error("offline"); },
      complete: async (c) => { cfg = c; return { text: "Summary." }; },
    };
    const res = await maybeSummarize({
      sessionId: "s3",
      session: { msgs: mkMsgs(30), summary: "", summaryUpTo: 0 },
      entry: { url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen", apiKey: "" },
      store,
      providers,
    });
    expect(res.ok).toBe(true);
    expect(cfg.model).toBe("qwen");
  });

  it("a stub without resolveLocalModel (older callers) keeps working", async () => {
    const store = { setSummary: () => {} };
    const res = await maybeSummarize({
      sessionId: "s4",
      session: { msgs: mkMsgs(30), summary: "", summaryUpTo: 0 },
      entry: { url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen", apiKey: "" },
      store,
      providers: { complete: async () => ({ text: "ok summary" }) },
    });
    expect(res.ok).toBe(true);
  });
});
