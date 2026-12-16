import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-e1-"));
const providers = require(path.join(appRoot, "electron", "providers.cjs"));
const { runTurn } = require(path.join(appRoot, "electron", "agent.cjs"));

async function drive({
  rounds = 1,
  maxSteps = 25,
  modelHandler,
  userText = "list files in workspace",
  routeMode = "auto",
  signal,
  webPool,
}) {
  const settings = {
    get: () => ({ pipeline: { rounds, maxSteps }, webconsult: { enabled: false } }),
  };
  const entries = [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }];
  const ctx = { dataDir: tmp(), projectDir: null, settings, webPool, webAttachments: [] };

  const origDec = providers.complete;
  const origMain = providers.completeWithFallback;
  const calls = [];
  let idx = 0;

  providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
  providers.completeWithFallback = async (cfg) => {
    const i = idx++;
    calls.push({ index: i, tools: cfg.tools, messages: cfg.messages });
    return await modelHandler(i, cfg);
  };

  let out;
  try {
    out = await runTurn({
      history: [],
      userText,
      mode: "auto",
      entries,
      primaryId: "m1",
      settings,
      ctx,
      routeMode,
      signal,
    });
  } finally {
    providers.complete = origDec;
    providers.completeWithFallback = origMain;
  }
  return { out, calls };
}

const toolCall = (id) => ({
  text: "",
  toolCalls: [{ id, name: "list_dir", args: { path: "." } }],
});

describe("E1: final tool-free summary when round budget runs out", () => {
  it("(1) model always asks for tools -> after cap, exactly one extra tool-free call happens and its text becomes the reply", async () => {
    const { out, calls } = await drive({
      rounds: 1, // loop runs round 0 and round 1 (2 model calls)
      modelHandler: (i) => {
        if (i < 2) return toolCall(`c${i}`);
        return { text: "Summary: listed directory twice and reached budget." };
      },
    });
    expect(calls.length).toBe(3); // 2 loop calls + 1 summary call
    expect(calls[0].tools).toBeDefined();
    expect(calls[1].tools).toBeDefined();
    expect(calls[2].tools).toBeUndefined(); // tool-free
    const lastUserMsg = calls[2].messages[calls[2].messages.length - 1];
    expect(lastUserMsg.role).toBe("user");
    expect(lastUserMsg.text).toContain("Tool budget reached");
    expect(out.text).toBe("Summary: listed directory twice and reached budget.");
  }, 30000);

  it("(2) normal turn that ends with text -> NO extra call", async () => {
    const { out, calls } = await drive({
      rounds: 1,
      modelHandler: (i) => {
        if (i === 0) return toolCall("c0");
        return { text: "All done normally." };
      },
    });
    expect(calls.length).toBe(2);
    expect(out.text).toBe("All done normally.");
  }, 30000);

  it("(3) summary call throws -> digest plus 'Could not write a summary' line, no extra retry", async () => {
    const { out, calls } = await drive({
      rounds: 1,
      modelHandler: (i) => {
        if (i < 2) return toolCall(`c${i}`);
        throw new Error("summary boom");
      },
    });
    expect(calls.length).toBe(3); // no retry on summary failure
    expect(out.text).toMatch(/[✓✗] list_dir/);
    expect(out.text).toContain("Could not write a summary: summary boom");
  }, 30000);

  it("(4) aborted/stopped turn -> no extra call", async () => {
    const ac = new AbortController();
    const { out, calls } = await drive({
      rounds: 1,
      signal: ac.signal,
      modelHandler: (i) => {
        if (i === 0) {
          ac.abort();
          return toolCall("c0");
        }
        return toolCall("c1");
      },
    });
    expect(calls.length).toBe(1);
    expect(out.stopped).toBe(true);
  }, 30000);

  it("(5) named web ask path is unaffected (no extra summary call)", async () => {
    const { out, calls } = await drive({
      rounds: 1,
      userText: "ask gemini what is 2+2",
      routeMode: "auto",
      modelHandler: () => ({ text: "I think it is 4." }),
    });
    expect(calls.length).toBe(0); // fastQ path bypasses model on round 0 and triggers no extra summary call
  }, 30000);

  it("(6) source-level: 'Could not write a summary' appears once and summaryFailReason is only used after its declaration", () => {
    const src = fs.readFileSync(path.join(appRoot, "electron", "agent.cjs"), "utf8");
    const msgMatches = src.match(/Could not write a summary/g) || [];
    expect(msgMatches.length).toBe(1);
    const declIdx = src.indexOf("let summaryFailReason");
    expect(declIdx).toBeGreaterThan(-1);
    const firstUseIdx = src.indexOf("summaryFailReason");
    expect(firstUseIdx).toBe(declIdx + "let ".length);
  });

  it("(7) maxSteps break while model still wants tools -> triggers one tool-free summary call", async () => {
    const { out, calls } = await drive({
      rounds: 5,
      maxSteps: 1,
      modelHandler: (i) => {
        if (i < 2) return toolCall(`c${i}`);
        return { text: "Summary after maxSteps." };
      },
    });
    expect(calls.length).toBe(3);
    expect(calls[2].tools).toBeUndefined();
    expect(out.text).toBe("Summary after maxSteps.");
  }, 30000);
});
