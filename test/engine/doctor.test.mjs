import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { runDoctor, selectProviders } = require("../../scripts/doctor.cjs");

afterEach(() => {
  vi.restoreAllMocks();
});

const LOCAL_ENTRY = {
  id: "local",
  name: "qwen",
  url: "http://127.0.0.1:8080/v1",
  protocol: "openai",
  model: "qwen4-35b-a3b",
  apiKey: "",
};
const CLOUD_ENTRY = {
  id: "cloud",
  name: "My model",
  url: "http://127.0.0.1:31415/v1/chat/completions",
  protocol: "openai",
  model: "auto:faster",
  apiKey: "super-secret-key-123",
};

function goodCallModel() {
  return vi.fn(async ({ messages, tools }) => {
    const last = messages[messages.length - 1];
    if (Array.isArray(tools) && tools.length) {
      expect(tools.some((t) => t.name === "echo")).toBe(true);
      return { text: "", toolCalls: [{ id: "call-1", name: "echo", args: { text: "ping" } }] };
    }
    if (last?.role === "tool") return { text: "ping", toolCalls: [] };
    return { text: "pong", toolCalls: [] };
  });
}

describe("Task 2: doctor script", () => {
  it("selects local (:8080) and cloud ('My model' / FreeLLMAPI) entries", () => {
    const { localEntry, cloudEntry } = selectProviders([LOCAL_ENTRY, CLOUD_ENTRY]);
    expect(localEntry.id).toBe("local");
    expect(cloudEntry.id).toBe("cloud");
  });

  it("calls adapters.callModel for local and cloud and never uses its own fetch", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("doctor must not call fetch directly");
    });
    const callModel = goodCallModel();
    const askWeb = vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" }));
    const lines = [];
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      adapters: { callModel, askWeb },
      print: (l) => lines.push(l),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    // local: plain + tool + final = 3 calls; cloud: same = 3 calls.
    expect(callModel).toHaveBeenCalledTimes(6);
    expect(askWeb).toHaveBeenCalledTimes(1);
    expect(res.exitCode).toBe(0);
    expect(res.results.map((r) => `${r.provider}:${r.status}`)).toEqual([
      "local:PASS",
      "cloud:PASS",
      "web:PASS",
    ]);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatch(/^PASS local /);
    expect(lines[0]).toMatch(/latency=\d+ms/);
    expect(lines[0]).toContain("qwen4-35b-a3b");
    expect(lines[1]).toMatch(/^PASS cloud /);
    expect(lines[1]).toContain("My model");
    expect(lines[2]).toMatch(/^PASS web /);
  });

  it("reports an empty reply as FAIL and exits non-zero", async () => {
    const lines = [];
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      adapters: {
        callModel: vi.fn(async () => ({ text: "", toolCalls: [] })),
        askWeb: vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" })),
      },
      print: (l) => lines.push(l),
    });
    const local = res.results.find((r) => r.provider === "local");
    expect(local.status).toBe("FAIL");
    expect(local.reason).toMatch(/empty/i);
    expect(res.exitCode).toBe(1);
    expect(res.ok).toBe(false);
    expect(lines.some((l) => /^FAIL local /.test(l) && /empty/i.test(l))).toBe(true);
  });

  it("treats a web consult failure as WARN only (exit 0)", async () => {
    const lines = [];
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      adapters: {
        callModel: goodCallModel(),
        askWeb: vi.fn(async () => ({ ok: false, service: "gemini", error: "not logged in" })),
      },
      print: (l) => lines.push(l),
    });
    const web = res.results.find((r) => r.provider === "web");
    expect(web.status).toBe("WARN");
    expect(res.exitCode).toBe(0);
    expect(res.ok).toBe(true);
    expect(lines.some((l) => /^WARN web /.test(l) && /not logged in/.test(l))).toBe(true);
  });

  it("never prints API keys in output or error reasons", async () => {
    const lines = [];
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      adapters: {
        callModel: vi.fn(async () => {
          throw new Error("401 unauthorized key super-secret-key-123");
        }),
        askWeb: vi.fn(async () => ({ ok: false, service: "gemini", error: "Bearer sk-live-secret999 failed" })),
      },
      print: (l) => lines.push(l),
    });
    const all = lines.join("\n");
    expect(all).not.toContain("super-secret-key-123");
    expect(all).not.toContain("sk-live-secret999");
    expect(all).toContain("[redacted]");
    expect(res.exitCode).toBe(1);
  });
});
