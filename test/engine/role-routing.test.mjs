import { describe, it, expect, vi } from "vitest";
import { createRequire } from "module";

const require = createRequire(import.meta.url);
const { routeRole, reviewCloudAnswer } = require("../../electron/engine/router.cjs");

describe("Item 3: Role routing and background local review", () => {
  it("routes no-tool messages to cloud with local fallback and background review", () => {
    const r = routeRole({
      userText: "Explain event loop phases in Node.js",
      hasTools: false,
      isBigTask: false,
      cloudAvailable: true,
      localAvailable: true,
      webConsultAvailable: true,
    });
    expect(r.role).toBe("cloud");
    expect(r.fallback).toBe("local");
    expect(r.backgroundReview).toBe(true);
  });

  it("falls back to local when cloud is unavailable for no-tool messages", () => {
    const r = routeRole({
      userText: "Explain event loop phases",
      hasTools: false,
      cloudAvailable: false,
      localAvailable: true,
    });
    expect(r.role).toBe("local");
    expect(r.backgroundReview).toBe(false);
  });

  it("routes tool work to local qwen", () => {
    const r = routeRole({
      userText: "Fix the bug in electron/main.cjs",
      hasTools: true,
      cloudAvailable: true,
      localAvailable: true,
    });
    expect(r.role).toBe("local");
  });

  it("routes big tasks to web_consult when available", () => {
    const r = routeRole({
      userText: "Architect a full plugin system",
      hasTools: true,
      isBigTask: true,
      cloudAvailable: true,
      localAvailable: true,
      webConsultAvailable: true,
    });
    expect(r.role).toBe("web_consult");
    expect(r.fallback).toBe("local");
  });

  it("reviewCloudAnswer stays silent when cloud answer is ok", async () => {
    const callLocal = vi.fn(async () => ({ text: "OK" }));
    const res = await reviewCloudAnswer({
      userText: "What is 2+2?",
      cloudAnswer: "4",
      callLocal,
    });
    expect(res.hasError).toBe(false);
    expect(res.correction).toBe("");
  });

  it("reviewCloudAnswer returns correction only on real error", async () => {
    const callLocal = vi.fn(async () => ({ text: "ERROR: 2+2 is 4, not 5." }));
    const res = await reviewCloudAnswer({
      userText: "What is 2+2?",
      cloudAnswer: "5",
      callLocal,
    });
    expect(res.hasError).toBe(true);
    expect(res.correction).toContain("4");
  });
});
