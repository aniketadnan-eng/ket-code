import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { Settings } = require(path.join(appRoot, "electron", "settings.cjs"));
const { makeStreamGuard, ToolCallTagFilter } = require(path.join(appRoot, "electron", "breakers.cjs"));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-pick-"));

describe("V5.14.8: the composer model pick survives a restart", () => {
  it("keeps models.pick after a save, and reloads it from a fresh store instance", () => {
    const dir = tmp();
    const a = new Settings(dir);
    a.set({ models: { pick: "qwen" } });
    a.flush();
    // a brand-new store reads settings.json from disk - this is what a restart does
    expect(new Settings(dir).get().models.pick).toBe("qwen");
  });

  it("keeps a cloud pick and any other entry id unchanged", () => {
    const dir = tmp();
    const a = new Settings(dir);
    a.set({ models: { pick: "cloud" } });
    a.flush();
    expect(new Settings(dir).get().models.pick).toBe("cloud");
    a.set({ models: { pick: "m-3f9a1c" } });
    a.flush();
    expect(new Settings(dir).get().models.pick).toBe("m-3f9a1c");
  });

  it("defaults to auto when nothing was ever picked", () => {
    expect(new Settings(tmp()).get().models.pick).toBe("auto");
  });

  it("does not lose the pick when other settings change around it", () => {
    const dir = tmp();
    const a = new Settings(dir);
    a.set({ models: { pick: "qwen" } });
    a.set({ routing: { mode: "self" } });
    a.set({ permissionMode: "ask" });
    a.flush();
    const fresh = new Settings(dir).get();
    expect(fresh.models.pick).toBe("qwen");
    expect(fresh.routing.mode).toBe("self");
    expect(fresh.permissionMode).toBe("ask");
  });

  it("still drops unknown keys, and keeps fallbackOrder + dailyCap as before", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({
      models: { pick: "qwen", notARealKey: 1, fallbackOrder: ["a", "b"], dailyCap: 50 },
    }));
    const s = new Settings(dir).get();
    expect(s.models.pick).toBe("qwen");
    expect(s.models.notARealKey).toBeUndefined();
    expect(s.models.fallbackOrder).toEqual(["a", "b"]);
    expect(s.models.dailyCap).toBe(50);
  });
});

describe("V5.14.8: raw XML tool markup never reaches the visible stream", () => {
  it("strips a whole <function_calls> block while normal text passes through", () => {
    const out = [];
    const g = makeStreamGuard({ emit: (ev) => ev.token && out.push(ev.token), stripToolTags: true });
    g.onEvent({ text: "Let me check that." });
    g.onEvent({ text: '<function_calls><invoke name="read_file">{"path":"a.js"}</invoke></function_calls>' });
    g.onEvent({ text: " Done." });
    const visible = out.join("");
    expect(visible).toBe("Let me check that. Done.");
    expect(visible).not.toMatch(/function_calls|<invoke/);
  });

  it("strips markup split across stream deltas (a partial tag is never shown)", () => {
    const out = [];
    const g = makeStreamGuard({ emit: (ev) => ev.token && out.push(ev.token), stripToolTags: true });
    for (const piece of ["before ", "<func", "tion_calls>", '{"a":1}', "</function_", "calls>", " after"]) {
      g.onEvent({ text: piece });
    }
    const visible = out.join("");
    expect(visible).toBe("before  after");
    expect(visible).not.toContain("function_calls");
  });

  it("only hides the tags - the raw reply text is still available for text-mode parsing", () => {
    const f = new ToolCallTagFilter();
    const shown = f.feed('x<tool_call>{"name":"run_command"}</tool_call>y') + f.flush();
    expect(shown).toBe("xy");
  });
});
