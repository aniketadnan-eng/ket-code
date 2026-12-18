// Night compatibility pass:
// - project context files (KETCODE.md / AGENTS.md / CLAUDE.md, walk-up to git root)
// - two-tier memory files (user profile stays in dataDir, project memory in .ketcode/memory)
// - prompt template file + stable prefix (environment tail)
// - workspace snapshot (package.json scripts)
// - Claude command folders and plugin skills / hooks / agents
// - local -> cloud fallback when the Chat role is the local model
// - per-session memory turn counter
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { runTurn } = require("../../electron/engine/index.cjs");
const { buildSystemPrompt, loadSystemTemplate } = require("../../electron/engine/prompt.cjs");
const { buildContextPromptBlock, discoverContextFiles } = require("../../electron/engine/context-files.cjs");
const { buildWorkspaceBlock, clearWorkspaceCache } = require("../../electron/engine/workspace.cjs");
const plugins = require("../../electron/plugins.cjs");

const tmpDir = (name) => fs.mkdtempSync(path.join(os.tmpdir(), `ket-${name}-`));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}

describe("context files (OpenCode/Goose/Hermes pattern)", () => {
  it("loads AGENTS.md from the git root and CLAUDE.md from the nearest folder", () => {
    const root = tmpDir("ctx-root");
    const home = tmpDir("ctx-home");
    const ws = path.join(root, "packages", "app");
    fs.mkdirSync(path.join(root, ".git"), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(root, "AGENTS.md"), "Root rule: run npm test.");
    write(path.join(ws, "CLAUDE.md"), "Nested rule: use strict mode.");
    try {
      const files = discoverContextFiles({ projectDir: ws, homeDir: home });
      const names = files.map((f) => f.name);
      expect(names).toContain("CLAUDE.md");
      expect(names).toContain("AGENTS.md");
      const block = buildContextPromptBlock({ projectDir: ws, homeDir: home });
      expect(block).toContain("Nested rule: use strict mode.");
      expect(block).toContain("Root rule: run npm test.");
      // nearest file comes first
      expect(block.indexOf("Nested rule")).toBeLessThan(block.indexOf("Root rule"));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("never walks into the home folder as a git root", () => {
    const home = tmpDir("ctx-homeguard");
    const ws = path.join(home, "tmpwork");
    fs.mkdirSync(path.join(home, ".git"), { recursive: true });
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(home, "AGENTS.md"), "Home rule should not load.");
    write(path.join(ws, "AGENTS.md"), "Work rule loads.");
    try {
      const files = discoverContextFiles({ projectDir: ws, homeDir: home });
      expect(files.map((f) => f.name)).toEqual(["AGENTS.md"]);
      expect(files[0].content).toContain("Work rule loads.");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("KETCODE.md wins over AGENTS.md in the same folder and no-git projects do not walk up", () => {
    const root = tmpDir("ctx-prio");
    const ws = path.join(root, "work");
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(root, "AGENTS.md"), "Parent rule should not load without git.");
    write(path.join(ws, "KETCODE.md"), "KetCode rule wins.");
    write(path.join(ws, "AGENTS.md"), "AGENTS rule loses.");
    try {
      const files = discoverContextFiles({ projectDir: ws, homeDir: root });
      expect(files.map((f) => f.name)).toEqual(["KETCODE.md"]);
      expect(files[0].content).toContain("KetCode rule wins.");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads user rules, SOUL.md, ~/.claude/CLAUDE.md and the project memory tier", () => {
    const root = tmpDir("ctx-user");
    const ws = path.join(root, "ws");
    fs.mkdirSync(ws, { recursive: true });
    write(path.join(root, ".ketcode", "rules.md"), "User rule: reply short.");
    write(path.join(root, ".ketcode", "SOUL.md"), "Persona: calm tutor.");
    write(path.join(root, ".claude", "CLAUDE.md"), "Claude global rule.");
    write(path.join(ws, ".ketcode", "memory", "MEMORY.md"), "Project uses pnpm.");
    try {
      const block = buildContextPromptBlock({ projectDir: ws, homeDir: root });
      expect(block).toContain("User rule: reply short.");
      expect(block).toContain("Persona: calm tutor.");
      expect(block).toContain("Claude global rule.");
      expect(block).toContain("Project uses pnpm.");
      expect(block).toContain("may be stale or unverified");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("prompt structure (separate template + stable prefix)", () => {
  it("reads the base prompt from prompts/system.md and keeps the environment line last", () => {
    expect(loadSystemTemplate()).toMatch(/Gather context first/i);
    const p = buildSystemPrompt({ mode: "ask", projectDir: "C:/proj", fullAccess: false, homeDir: "C:/nohome" });
    expect(p).toMatch(/Ket/);
    expect(p).toMatch(/secrets/i);
    expect(p.trim().split("\n").pop()).toMatch(/^Environment: Windows/);
  });

  it("workspace snapshot includes package.json scripts and is cached", () => {
    const ws = tmpDir("ws-snap");
    write(path.join(ws, "package.json"), JSON.stringify({ scripts: { test: "vitest run", build: "node build.cjs" } }));
    try {
      clearWorkspaceCache();
      const a = buildWorkspaceBlock(ws);
      expect(a).toContain("test: vitest run");
      expect(a).toContain("build: node build.cjs");
      expect(buildWorkspaceBlock(ws)).toBe(a);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});

describe("Claude commands, plugin skills, hooks and agents in runTurn", () => {
  it("expands a project .claude/commands file", async () => {
    const ws = tmpDir("cmd-ws");
    const dataDir = tmpDir("cmd-data");
    write(path.join(ws, ".claude", "commands", "quiz.md"), "---\ndescription: quiz me\n---\nQuiz about $ARGUMENTS");
    let sawExpanded = false;
    try {
      await runTurn({
        userText: "/quiz linear algebra",
        mode: "auto",
        sessionId: "cmd-1",
        dataDir,
        ctx: { dataDir },
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          const all = params.messages.map((m) => m.text ?? m.content ?? "").join("\n");
          if (/Quiz about linear algebra/.test(all)) sawExpanded = true;
          return { text: "ok", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(sawExpanded).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("loads plugin skill, expands plugin command, runs UserPromptSubmit hook and injects context", async () => {
    const ws = tmpDir("plug-ws");
    const dataDir = tmpDir("plug-data");
    const plug = path.join(dataDir, "plugins", "demo");
    write(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "demo", version: "1.0.0" }));
    write(path.join(plug, "skills", "plugskill", "SKILL.md"), "---\nname: plugskill\ndescription: plugin skill\n---\nPLUGBODY");
    write(path.join(plug, "commands", "hello.md"), "---\ndescription: hello\n---\nHello $ARGUMENTS");
    write(path.join(plug, "hooks", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ command: "node -e \"process.stdout.write('HOOKCTX')\"" }] } }));
    const calls = [];
    try {
      await runTurn({
        userText: "/hello world",
        mode: "auto",
        sessionId: "plug-1",
        dataDir,
        ctx: { dataDir },
        settings: { projects: { current: ws }, plugins: { disabled: [] } },
        homeDir: ws,
        callModel: async (params) => {
          calls.push(params);
          return { text: "ok", toolCalls: [] };
        },
        onEvent: () => {},
      });
      const sys = calls[0].messages.filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "").join("\n");
      expect(sys).toContain("HOOKCTX");
      expect(calls[0].systemPrompt || "").toContain("plugskill");
      const all = calls[0].messages.map((m) => m.text ?? m.content ?? "").join("\n");
      expect(all).toContain("Hello world");
      expect(plugins.loadAll({ pluginsDir: path.join(dataDir, "plugins") }).plugins[0].agents).toEqual([]);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("passes a plugin agent body to a spawned sub-agent", async () => {
    const ws = tmpDir("agent-ws");
    const dataDir = tmpDir("agent-data");
    const plug = path.join(dataDir, "plugins", "reviewkit");
    write(path.join(plug, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "reviewkit", version: "1.0.0" }));
    write(path.join(plug, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: reviews code\n---\nYou review code strictly.");
    const prompts = [];
    let call = 0;
    try {
      const res = await runTurn({
        userText: "review app.js with the reviewer agent",
        mode: "auto",
        fullAccess: true,
        sessionId: "agent-1",
        dataDir,
        ctx: { dataDir, projectDir: ws },
        settings: { projects: { current: ws }, plugins: { disabled: [] } },
        homeDir: ws,
        callModel: vi.fn(async (params) => {
          prompts.push(params.systemPrompt || "");
          call += 1;
          if (call === 1) {
            return { text: "", toolCalls: [{ id: "s1", name: "spawn_subagents", args: { agents: [{ title: "review", agent: "reviewer", prompt: "Review app.js" }] } }] };
          }
          return { text: "finished", toolCalls: [] };
        }),
        onEvent: () => {},
      });
      expect(res.ok).toBe(true);
      expect(prompts.some((p) => p.includes("You review code strictly."))).toBe(true);
      expect(prompts[0]).toContain("reviewer:");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe("tier fallback, extra tools, per-session memory counter", () => {
  const local = { id: "L", name: "qwen", url: "http://127.0.0.1:8080/v1", model: "qwen" };
  const cloud = { id: "C", name: "coder", url: "http://localhost:20128/v1", model: "coder" };

  it("Chat role = local model: local failure falls back to the cloud Coder role (not local again)", async () => {
    const ws = tmpDir("fb-ws");
    const roleEntries = { chat: local, coder: cloud, planner: null, local };
    let localCalls = 0;
    let cloudCalls = 0;
    try {
      const res = await runTurn({
        userText: "What is the capital of France?",
        mode: "ask",
        hasTools: false,
        sessionId: "fb-1",
        dataDir: ws,
        ctx: { dataDir: ws, roleEntry: (r) => roleEntries[r] || null, memTurns: new Map() },
        settings: { projects: { current: ws } },
        homeDir: ws,
        entries: [local],
        primaryId: "L",
        callModel: async () => ({ text: "composer dummy", toolCalls: [] }),
        makeCaller: (pool) => async () => {
          if (pool[0].id === "L") { localCalls += 1; throw new Error("local down"); }
          cloudCalls += 1;
          return { text: "cloud answer", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(localCalls).toBe(1);
      expect(cloudCalls).toBe(1);
      expect(res.text).toBe("cloud answer");
      expect(res.fallbackFrom).toBe("local");
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("extraTools are offered to the model and executed through the gateway", async () => {
    const ws = tmpDir("tool-ws");
    let offered = false;
    let ran = false;
    try {
      const res = await runTurn({
        userText: "use the echo tool",
        mode: "auto",
        sessionId: "tool-1",
        dataDir: ws,
        ctx: { dataDir: ws },
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          offered = (params.tools || []).some((t) => t.name === "mcp__demo__echo");
          if (!ran) {
            ran = true;
            return { text: "", toolCalls: [{ id: "c1", name: "mcp__demo__echo", args: {} }] };
          }
          return { text: "done", toolCalls: [] };
        },
        extraTools: [{
          name: "mcp__demo__echo",
          description: "echo tool",
          inputSchema: { type: "object", properties: {} },
          handler: async () => ({ ok: true, text: "x" }),
        }],
        onEvent: () => {},
      });
      expect(offered).toBe(true);
      expect(ran).toBe(true);
      expect(res.ok).toBe(true);
      expect((res.toolResults || []).some((t) => t.name === "mcp__demo__echo")).toBe(true);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });

  it("memory nudge counter is kept per session in ctx.memTurns", async () => {
    const ws = tmpDir("mem-ws");
    const memTurns = new Map();
    let nudgeA = false;
    let nudgeB = false;
    try {
      for (let i = 0; i < 10; i += 1) {
        await runTurn({
          userText: "fix app.js",
          mode: "auto",
          sessionId: "A",
          dataDir: ws,
          ctx: { dataDir: ws, memTurns },
          settings: { projects: { current: ws } },
          homeDir: ws,
          callModel: async (params) => {
            const sys = params.messages.filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "").join("\n");
            if (/MEMORY NUDGE/.test(sys)) nudgeA = true;
            return { text: "done", toolCalls: [] };
          },
          onEvent: () => {},
        });
      }
      await runTurn({
        userText: "fix app.js",
        mode: "auto",
        sessionId: "B",
        dataDir: ws,
        ctx: { dataDir: ws, memTurns },
        settings: { projects: { current: ws } },
        homeDir: ws,
        callModel: async (params) => {
          const sys = params.messages.filter((m) => m.role === "system").map((m) => m.text ?? m.content ?? "").join("\n");
          if (/MEMORY NUDGE/.test(sys)) nudgeB = true;
          return { text: "done", toolCalls: [] };
        },
        onEvent: () => {},
      });
      expect(nudgeA).toBe(true);
      expect(nudgeB).toBe(false);
      expect(memTurns.get("A")).toBe(0);
      expect(memTurns.get("B")).toBe(1);
    } finally {
      fs.rmSync(ws, { recursive: true, force: true });
    }
  });
});
