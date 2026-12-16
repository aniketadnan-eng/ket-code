import { describe, it, expect, vi, afterEach } from "vitest";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runDoctor, selectProviders, applyElectronIdentity, resolveUserDataPath } = require("../../scripts/doctor.cjs");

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
    // local: plain + tool + final = 3 calls; cloud: 3; local image check: 1.
    expect(callModel).toHaveBeenCalledTimes(7);
    expect(askWeb).toHaveBeenCalledTimes(1);
    expect(res.exitCode).toBe(0);
    expect(res.results.map((r) => `${r.provider}:${r.status}`)).toEqual([
      "local:PASS",
      "cloud:PASS",
      "web:PASS",
      "image:PASS",
    ]);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^PASS local /);
    expect(lines[0]).toMatch(/latency=\d+ms/);
    expect(lines[0]).toContain("qwen4-35b-a3b");
    expect(lines[1]).toMatch(/^PASS cloud /);
    expect(lines[1]).toContain("My model");
    expect(lines[2]).toMatch(/^PASS web /);
    expect(lines[3]).toMatch(/^PASS image /);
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

describe("Task 2b: doctor identity and key errors", () => {
  const USER_DATA = "C:\\Users\\test\\AppData\\Roaming\\KetCode";

  it("sets app name and userData in order before use, matching main.cjs resolution", () => {
    const calls = [];
    const fakeElectron = {
      app: {
        setName: vi.fn((name) => calls.push(`setName:${name}`)),
        setPath: vi.fn((key, value) => calls.push(`setPath:${key}:${value}`)),
      },
    };
    const env = { APPDATA: "C:\\Users\\test\\AppData\\Roaming" };
    const expected = path.join(env.APPDATA, "KetCode");
    expect(resolveUserDataPath(env)).toBe(expected);
    const used = applyElectronIdentity(fakeElectron, env);
    expect(used).toBe(expected);
    expect(fakeElectron.app.setName).toHaveBeenCalledWith("KetCode");
    expect(fakeElectron.app.setPath).toHaveBeenCalledWith("userData", expected);
    expect(calls).toEqual(["setName:KetCode", `setPath:userData:${expected}`]);

    // KETCODE_DATA_DIR override is the same value main.cjs uses.
    const calls2 = [];
    const fake2 = {
      app: {
        setName: vi.fn((n) => calls2.push(n)),
        setPath: vi.fn((k, v) => calls2.push(`${k}:${v}`)),
      },
    };
    const env2 = { APPDATA: env.APPDATA, KETCODE_DATA_DIR: "D:\\ket-data" };
    expect(resolveUserDataPath(env2)).toBe("D:\\ket-data");
    applyElectronIdentity(fake2, env2);
    expect(calls2).toEqual(["KetCode", "userData:D:\\ket-data"]);
  });

  it("reports an empty/undecryptable key as FAIL without any network call", async () => {
    const lines = [];
    const callModel = vi.fn(goodCallModel());
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, { ...CLOUD_ENTRY, apiKey: "", keyError: true }],
      settings: {},
      userDataPath: USER_DATA,
      adapters: { callModel, askWeb: vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" })) },
      print: (l) => lines.push(l),
    });
    // Only the local provider was called (3 text + 1 image check); cloud must not hit callModel.
    expect(callModel).toHaveBeenCalledTimes(4);
    const cloud = res.results.find((r) => r.provider === "cloud");
    expect(cloud.status).toBe("FAIL");
    expect(cloud.reason).toContain("API key for My model could not be decrypted (safeStorage) - re-save it in KetCode settings");
    expect(cloud.reason).toContain(USER_DATA);
    expect(res.exitCode).toBe(1);
    expect(lines.some((l) => /^FAIL cloud /.test(l) && /could not be decrypted \(safeStorage\)/.test(l))).toBe(true);
  });

  it("reports a real 401 with a non-empty key as provider rejected the key (401)", async () => {
    const lines = [];
    const res = await runDoctor({
      entries: [LOCAL_ENTRY, CLOUD_ENTRY],
      settings: {},
      userDataPath: USER_DATA,
      createAdapters: ({ provider }) => {
        if (provider === "cloud") {
          return { callModel: vi.fn(async () => { throw new Error("401 Unauthorized"); }) };
        }
        if (provider === "local") return { callModel: goodCallModel() };
        return { askWeb: vi.fn(async () => ({ ok: true, service: "gemini", answer: "pong" })) };
      },
      print: (l) => lines.push(l),
    });
    const cloud = res.results.find((r) => r.provider === "cloud");
    expect(cloud.status).toBe("FAIL");
    expect(cloud.reason).toBe("provider rejected the key (401)");
    expect(lines.some((l) => /^FAIL cloud /.test(l) && /provider rejected the key \(401\)/.test(l))).toBe(true);
    expect(res.exitCode).toBe(1);
  });
});
