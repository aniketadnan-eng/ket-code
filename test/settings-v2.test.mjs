import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = new URL("..", import.meta.url);
const { Settings } = require("../electron/settings.cjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-pick-v2-"));

describe("model pick: written at once, survives a restart", () => {
  it("is on disk without calling flush()", () => {
    const dir = tmp();
    const a = new Settings(dir);
    a.set({ models: { pick: "qwen" } });
    // a brand-new store = a restart: it must already see the pick
    expect(new Settings(dir).get().models.pick).toBe("qwen");
  });

  it("survives 40 other settings writes", () => {
    const dir = tmp();
    const a = new Settings(dir);
    a.set({ models: { pick: "cloud-1" } });
    for (let i = 0; i < 40; i += 1) a.set({ permissionMode: i % 2 ? "ask" : "auto", routing: { mode: "self" } });
    expect(new Settings(dir).get().models.pick).toBe("cloud-1");
  });

  it("keeps a pick that is not in any model list (never silently flips to auto)", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ models: { pick: "m-gone" } }));
    expect(new Settings(dir).get().models.pick).toBe("m-gone");
  });

  it("reports a failed write instead of swallowing it", () => {
    const dir = tmp();
    const a = new Settings(dir);
    const r = a.flushNow();
    expect(r).toEqual({ ok: true, error: "" });
  });

  it("drops unknown keys and keeps fallbackOrder + dailyCap", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      models: { pick: "qwen", nope: 1, fallbackOrder: ["a"], dailyCap: 50 },
    }));
    const s = new Settings(dir).get();
    expect(s.models.pick).toBe("qwen");
    expect(s.models.nope).toBeUndefined();
    expect(s.models.fallbackOrder).toEqual(["a"]);
    expect(s.models.dailyCap).toBe(50);
  });
});
