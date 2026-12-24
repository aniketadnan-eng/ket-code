import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const {
  STRATEGIES,
  LOCAL_TOOL_NAMES,
  LOCAL_SKILLS_CATALOG_CHARS,
  LOCAL_SKILLS_MAX_COUNT,
  normalizeStrategy,
  resolveLocalToolNames,
  filterToolsByAllowlist,
  pickWorker,
} = require("../../electron/engine/strategy.cjs");

describe("strategy.cjs", () => {
  it("normalizes known and unknown strategy values", () => {
    expect(STRATEGIES).toEqual(["auto", "cloud-first", "local-first"]);
    expect(normalizeStrategy("AUTO")).toBe("auto");
    expect(normalizeStrategy("cloud-first")).toBe("cloud-first");
    expect(normalizeStrategy("local-first")).toBe("local-first");
    expect(normalizeStrategy("nonsense", "local-first")).toBe("local-first");
    expect(normalizeStrategy("", "auto")).toBe("auto");
  });

  it("exposes default 11 lean local tools and caps", () => {
    expect(LOCAL_TOOL_NAMES).toHaveLength(11);
    expect(LOCAL_TOOL_NAMES).toContain("routine");
    expect(LOCAL_SKILLS_CATALOG_CHARS).toBe(8000);
    expect(LOCAL_SKILLS_MAX_COUNT).toBe(40);
    expect(resolveLocalToolNames({})).toEqual([...LOCAL_TOOL_NAMES]);
    expect(resolveLocalToolNames({ agent: { localTools: ["read_file", "grep"] } })).toEqual(["read_file", "grep"]);
  });

  it("filters tools by allowlist", () => {
    const tools = [{ name: "read_file" }, { name: "mcp_extra" }, { name: "grep" }];
    expect(filterToolsByAllowlist(tools, ["read_file", "grep"]).map((t) => t.name)).toEqual(["read_file", "grep"]);
    expect(filterToolsByAllowlist(tools, null)).toHaveLength(3);
  });

  it("handles pickWorker across strategies, overrides, and circuit breaker", () => {
    expect(pickWorker({ strategy: "auto", intent: "chat", uncertain: false, cloudReady: true, localReady: true }).worker).toBe("local");
    expect(pickWorker({ strategy: "auto", intent: "chat", uncertain: true, cloudReady: true, localReady: true }).worker).toBe("cloud");
    expect(pickWorker({ strategy: "auto", intent: "task", cloudReady: true, localReady: true }).worker).toBe("cloud");
    expect(pickWorker({ strategy: "auto", hasAttachments: true, cloudReady: true, localReady: true }).worker).toBe("cloud");
    expect(pickWorker({ strategy: "auto", hasHistoryWithTools: true, cloudReady: true, localReady: true }).worker).toBe("cloud");
    expect(pickWorker({ strategy: "auto", intent: "task", cloudReady: true, localReady: true, cloudHealthy: false })).toMatchObject({
      worker: "local",
      reason: "cloud-unavailable-circuit-open",
      fallback: null,
    });
    expect(pickWorker({ strategy: "cloud-first", intent: "chat", cloudReady: true, localReady: true }).worker).toBe("cloud");
    expect(pickWorker({ strategy: "local-first", intent: "task", cloudReady: true, localReady: true }).worker).toBe("local");
    expect(pickWorker({ strategy: "local-first", force: "coder", cloudReady: true, localReady: true }).worker).toBe("cloud");
    expect(pickWorker({ strategy: "cloud-first", force: "local", cloudReady: true, localReady: true }).worker).toBe("local");
  });
});
