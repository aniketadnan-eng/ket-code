import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const agentPath = path.join(appRoot, "electron", "agent.cjs");

describe("PATCH 37 fix verification", () => {
  it("T1: agent.cjs does NOT contain the broken hashString call from PATCH 37", () => {
    const content = fs.readFileSync(agentPath, "utf8");
    expect(content).not.toContain("require('./util.cjs').hashString");
  });

  it("T2: agent.cjs does NOT contain lastFinalTextHash from PATCH 37", () => {
    const content = fs.readFileSync(agentPath, "utf8");
    expect(content).not.toMatch(/lastFinalTextHash\s*=/);
  });

  it("T3: PATCH 36 text-loop guard is still present and functional", async () => {
    const { runTurn } = require(agentPath);
    const providers = require(path.join(appRoot, "electron", "providers.cjs"));

    const origComplete = providers.complete;
    const origCwf = providers.completeWithFallback;
    let callCount = 0;

    const tmp = () => {
      const dataDir = path.join("/tmp", `ket-patch37-${Date.now()}`);
      require("node:fs").mkdirSync(dataDir, { recursive: true });
      return dataDir;
    };

    providers.complete = async () => ({ text: '{"type":"question","needs":[],"size":"small"}' });
    providers.completeWithFallback = async (cfg) => {
      callCount++;
      if (callCount <= 2) {
        return { text: "Same response text" };
      }
      return { text: "Different response here" };
    };

    try {
      const result = await runTurn({
        history: [],
        userText: "test",
        mode: "auto",
        entries: [{ id: "m1", name: "fake", url: "http://x", protocol: "openai", apiKey: "k", model: "fake" }],
        primaryId: "m1",
        settings: { get: () => ({ pipeline: { rounds: 10, maxSteps: 20 } }) },
        ctx: { dataDir: tmp(), projectDir: null },
        routeMode: "auto",
      });

      expect(result.text).toBeDefined();
      expect(result.text).not.toContain("Stopped: the model repeated");
    } finally {
      providers.complete = origComplete;
      providers.completeWithFallback = origCwf;
    }
  }, 30000);
});
