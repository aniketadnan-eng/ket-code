// Ket memory part 2: one shared profile file for Ket Code, Study, Routine and Talk.
// Loaded at session start, capped at ~2000 chars, merges entries when full,
// and the user can view, edit and delete it.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const memory = require("../../electron/engine/memory.cjs");
const { ENGINE_TOOL_DEFS } = require("../../electron/engine/tools.cjs");
const { runTurn } = require("../../electron/engine/index.cjs");

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-profile-"));

describe("shared profile", () => {
  it("stores one shared profile file and can view, edit and delete it", () => {
    const dataDir = tmp();
    try {
      let r = memory.addProfileEntry("Likes concise answers.", { dataDir });
      expect(r.ok).toBe(true);
      expect(r.path).toBe(path.join(dataDir, "memory-profile.md"));
      r = memory.addProfileEntry("Studies CSE173.", { dataDir });
      expect(r.ok).toBe(true);

      const view = memory.readProfile({ dataDir });
      expect(view.entries).toEqual(["Likes concise answers.", "Studies CSE173."]);
      expect(view.text).toContain("Likes concise answers.");
      expect(fs.existsSync(path.join(dataDir, "memory-profile.md"))).toBe(true);

      const upd = memory.updateProfileEntry(1, "Studies CSE173 at university.", { dataDir });
      expect(upd.ok).toBe(true);
      expect(memory.readProfile({ dataDir }).entries[1]).toBe("Studies CSE173 at university.");

      const del = memory.deleteProfileEntry(0, { dataDir });
      expect(del.ok).toBe(true);
      expect(memory.readProfile({ dataDir }).entries).toEqual(["Studies CSE173 at university."]);

      const save = memory.setProfileText("- Prefers local models.\n- Uses Windows.\n", { dataDir });
      expect(save.ok).toBe(true);
      expect(memory.readProfile({ dataDir }).entries).toEqual(["Prefers local models.", "Uses Windows."]);

      const cleared = memory.clearProfile({ dataDir });
      expect(cleared.ok).toBe(true);
      expect(memory.readProfile({ dataDir }).entries).toEqual([]);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("caps the profile at about 2000 chars and merges entries when full", () => {
    const dataDir = tmp();
    try {
      const entries = [];
      for (let i = 0; i < 30; i += 1) {
        const e = `Preference number ${i}: ${"detail ".repeat(8).trim()} value-${i}`;
        entries.push(e);
        const r = memory.addProfileEntry(e, { dataDir });
        expect(r.ok).toBe(true);
      }
      const profile = memory.readProfile({ dataDir });
      expect(profile.text.length).toBeLessThanOrEqual(memory.PROFILE_CAP);
      expect(profile.entries.length).toBeLessThan(30);
      // The newest entry survives the merge.
      expect(profile.text).toContain("value-29");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("rejects a manual edit over the cap instead of storing more than the cap", () => {
    const dataDir = tmp();
    try {
      const over = "- " + "x".repeat(memory.PROFILE_CAP + 50) + "\n";
      const r = memory.setProfileText(over, { dataDir });
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/2000|cap|limit/i);
      expect(memory.readProfile({ dataDir }).text.length).toBeLessThanOrEqual(memory.PROFILE_CAP);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("is loaded into the system prompt at session start for every Ket app mode", async () => {
    const dataDir = tmp();
    const ws = tmp();
    try {
      memory.addProfileEntry("Prefers direct answers.", { dataDir });
      for (const mode of ["ask", "edit", "auto"]) {
        let captured = null;
        const res = await runTurn({
          userText: "please fix the bug in app.js",
          mode,
          sessionId: `profile-${mode}`,
          dataDir,
          settings: { projects: { current: ws } },
          homeDir: ws,
          ctx: { dataDir },
          callModel: vi.fn(async (params) => {
            captured = params;
            return { text: "hi", toolCalls: [] };
          }),
        });
        expect(res.ok).toBe(true);
        expect(String(captured?.systemPrompt ?? "")).toContain("Prefers direct answers.");
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("exposes memory_profile tool that adds and views entries through the engine", async () => {
    const dataDir = tmp();
    const ws = tmp();
    try {
      expect(ENGINE_TOOL_DEFS.some((t) => t.name === "memory_profile")).toBe(true);
      let step = 0;
      const res = await runTurn({
        userText: "remember I like short answers",
        mode: "auto",
        sessionId: "profile-tool",
        dataDir,
        settings: { projects: { current: ws } },
        homeDir: ws,
        ctx: { dataDir },
        callModel: vi.fn(async () => {
          step += 1;
          if (step === 1) {
            return {
              text: "",
              toolCalls: [{ id: "p1", name: "memory_profile", args: { action: "add", entry: "Likes short answers." } }],
            };
          }
          return { text: "Saved.", toolCalls: [] };
        }),
      });
      expect(res.ok).toBe(true);
      expect(res.toolResults[0].result.ok).toBe(true);
      expect(memory.readProfile({ dataDir }).entries).toContain("Likes short answers.");
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
