import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { filterZeroCost, isDefinitelyLocal, isExplicitlyFree } = require("../electron/cost-guard.cjs");
const { Keystore, memorySafe } = require("../electron/keystore.cjs");

const model = (costTier, url, id) => ({ name: "Model", costTier, url, model: id });
describe("zero-spend model guard", () => {
  it("allows an explicitly selected local inference endpoint and OpenRouter-style :free ids", () => {
    expect(isDefinitelyLocal(model("unknown", "http://127.0.0.1:8080/v1", "qwen"))).toBe(true);
    expect(isExplicitlyFree(model("unknown", "http://127.0.0.1:20128/v1", "google/gemini-flash:free"))).toBe(true);
  });
  it("does not mistake a local cloud proxy for local inference", () => {
    expect(isDefinitelyLocal(model("unknown", "http://127.0.0.1:20128/v1", "qwen4-cloud"))).toBe(false);
  });
  it("filters paid and unclassified models out", () => {
    const list = [
      model("local", "http://192.168.1.5:9000/v1", "qwen"),
      model("free", "https://api.example/v1", "free-model"),
      model("paid", "https://api.example/v1", "expensive"),
      model("unknown", "https://api.example/v1", "unknown"),
    ];
    expect(filterZeroCost(list).map((x) => x.model)).toEqual(["qwen", "free-model"]);
  });
  it("persists a user's model cost classification without exposing its API key", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-cost-"));
    try {
      const store = new Keystore(dir, { safe: memorySafe() });
      const row = store.save({ name: "Free router", url: "https://api.example/v1", model: "model-x", protocol: "openai", apiKey: "secret", costTier: "free" });
      expect(row.costTier).toBe("free");
      expect(row.apiKey).toBeUndefined();
      expect(store.secret(row.id).apiKey).toBe("secret");
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
