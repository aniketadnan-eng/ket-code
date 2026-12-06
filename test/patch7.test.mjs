// KetCode V5.14.21 PATCH 7 tests. When the user names a service ("ask gemini ..."),
// web_consult must use THAT service, whatever the local model put in its tool call.
// These call the REAL tools.cjs web_consult run() with a fake pool that records `prefer`.
// detectNamedService is private, so it is exercised only through run().
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-p7-"));

// Runs the real web_consult tool; returns what the pool was asked for.
async function consult({ service, userText, userData }) {
  const { findTool } = req("tools.cjs");
  const tool = findTool("web_consult");
  const calls = [];
  const ctx = {
    webPool: {
      askText: async (prompt, opts) => {
        calls.push({ prompt, opts });
        return { ok: true, service: opts.prefer, answer: "fake answer" };
      },
    },
    webMentioned: [],
    userText,
    userData,
  };
  const args = { question: "a self-contained question", service };
  const result = await tool.run(args, ctx);
  return { result, calls };
}

describe("PATCH 7: an explicitly named service is honored", () => {
  it("1. model picks deepseek but the user said 'ask gemini' -> gemini", async () => {
    const { result, calls } = await consult({ service: "deepseek", userText: "ask gemini solve 2x+6=20" });
    expect(calls.length).toBe(1);
    expect(calls[0].opts.prefer).toBe("gemini");
    expect(result.ok).toBe(true);
  });

  it("2. a trailing 'ask gemini' is honored too", async () => {
    const { calls } = await consult({ service: "deepseek", userText: "hi what is 2+2 ask gemini" });
    expect(calls.length).toBe(1);
    expect(calls[0].opts.prefer).toBe("gemini");
  });

  it("3. no service named -> the model's choice is unchanged (and nothing is logged)", async () => {
    const dir = tmp();
    const { calls } = await consult({ service: "chatgpt", userText: "what is 2+2", userData: dir });
    expect(calls.length).toBe(1);
    expect(calls[0].opts.prefer).toBe("chatgpt");
    expect(fs.existsSync(path.join(dir, "ket-send.log"))).toBe(false);
  });

  it("4. merely mentioning gemini (e.g. 'gemini API') is NOT forced", async () => {
    const dir = tmp();
    const { calls } = await consult({ service: "deepseek", userText: "write code that calls the gemini API", userData: dir });
    expect(calls.length).toBe(1);
    expect(calls[0].opts.prefer).toBe("deepseek");
    expect(fs.existsSync(path.join(dir, "ket-send.log"))).toBe(false);
  });

  it("5. 'ask gemini and chatgpt' names only gemini after 'ask' -> gemini", async () => {
    const { calls } = await consult({ service: "chatgpt", userText: "ask gemini and chatgpt" });
    expect(calls.length).toBe(1);
    expect(calls[0].opts.prefer).toBe("gemini");
  });

  it("6. 'ask gemini, ask chatgpt' is ambiguous -> not forced, model's choice stays", async () => {
    const { calls } = await consult({ service: "zai", userText: "ask gemini, ask chatgpt" });
    expect(calls.length).toBe(1);
    expect(calls[0].opts.prefer).toBe("zai");
  });

  it("7. a forced override writes NAMED-SERVICE to ket-send.log", async () => {
    const dir = tmp();
    await consult({ service: "deepseek", userText: "ask gemini solve 2x+6=20", userData: dir });
    const logPath = path.join(dir, "ket-send.log");
    expect(fs.existsSync(logPath)).toBe(true);
    expect(fs.readFileSync(logPath, "utf8")).toContain("NAMED-SERVICE forced=gemini modelChose=deepseek");
  });
});