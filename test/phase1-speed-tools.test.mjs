// Phase 1 speed + tool upgrade contract: local Swift Qwen4 defaults, no forced thinking
// or 4096 max_tokens, cached model probe, lean local budgets, strict nested schemas,
// critic auto-skip, and duplicate-key tool-argument normalization.
import { describe, it, expect, vi } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const providers = require("../electron/providers.cjs");
const { createLiveAdapters, DEFAULT_MAX_TOKENS } = require("../electron/engine/adapters.cjs");
const { runCoreLoop, DEFAULT_MAX_TOKENS: LOOP_DEFAULT_MAX_TOKENS } = require("../electron/engine/core-loop.cjs");
const { reviewEdits } = require("../electron/engine/critic.cjs");
const { validateToolArgs, TOOL_SCHEMAS } = require("../electron/engine/schema.cjs");
const { ENGINE_TOOL_DEFS } = require("../electron/engine/tools.cjs");
const {
  LOCAL_READ_CHAR_BUDGET,
  LOCAL_PERSIST_RESULT_THRESHOLD,
} = require("../electron/engine/tool-gateway.cjs");
const pool = require("../electron/cloud-pool.cjs");

describe("Phase 1 local model defaults", () => {
  it("default local entry is swift-qwen4 with cache_prompt on the 8080 protocol", () => {
    const entry = pool.LOCAL_ENTRY || pool.localEntryFor([]);
    expect(entry.url).toBe("http://127.0.0.1:8080/v1");
    expect(entry.model).toBe("swift-qwen4");
    const body = providers.requestBody({ url: entry.url, model: entry.model, messages: [{ role: "user", text: "hi" }] });
    expect(body.model).toBe("swift-qwen4");
    expect(body.cache_prompt).toBe(true);
    const noModel = providers.requestBody({ url: entry.url, messages: [{ role: "user", text: "hi" }] });
    expect(noModel.model).toBe("swift-qwen4");
  });

  it("resolveLocalModel auto-detects from /v1/models and caches the probe", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ id: "swift-qwen4-35b-a3b-gsq-rco-iq3_xxs" }] }),
    });
    try {
      const url = "http://127.0.0.1:18081/v1";
      const a = await providers.resolveLocalModel({ url, model: "swift-qwen4" });
      const b = await providers.resolveLocalModel({ url, model: "" });
      expect(a).toBe("swift-qwen4-35b-a3b-gsq-rco-iq3_xxs");
      expect(b).toBe("swift-qwen4-35b-a3b-gsq-rco-iq3_xxs");
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("adapters and core loop default to 2048 max tokens and reasoning_effort none", async () => {
    expect(DEFAULT_MAX_TOKENS).toBe(2048);
    expect(LOOP_DEFAULT_MAX_TOKENS).toBe(2048);

    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({ text: "ok", toolCalls: [] });
    try {
      const adapters = createLiveAdapters({
        entries: [{ id: "loc", url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen4-test", apiKey: "" }],
        settings: {},
      });
      await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      const cfg = spy.mock.calls[0][0];
      expect(cfg.maxTokens).toBe(2048);
      expect(cfg.sampling.reasoning_effort).toBe("none");
      expect(cfg.sampling.chat_template_kwargs.enable_thinking).toBe(false);
    } finally {
      spy.mockRestore();
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ket-p1-effort-"));
    try {
      const gateway = require("../electron/engine/tool-gateway.cjs").createToolGateway({ projectDir: tmp, mode: "auto" });
      let seen;
      await runCoreLoop({
        userText: "say done",
        projectDir: tmp,
        gateway,
        callModel: async (params) => { seen = params; return { text: "done", toolCalls: [] }; },
      });
      expect(seen.maxTokens).toBe(2048);
      expect(seen.reasoningEffort).toBe("none");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("PolyStrata requestBody does not force thinking or 4096 max_tokens, while explicit low enables thinking", () => {
    const withTools = providers.requestBody({
      url: "http://127.0.0.1:8080/v1",
      protocol: "openai",
      model: "swift-qwen4",
      messages: [{ role: "user", text: "hi" }],
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object" } }],
      maxTokens: 1200,
    });
    expect(withTools.chat_template_kwargs.enable_thinking).toBe(false);
    expect(withTools.reasoning_effort).toBe("none");
    expect(withTools.max_tokens).toBe(1200);

    const explicit = providers.requestBody({
      url: "http://127.0.0.1:8080/v1",
      protocol: "openai",
      model: "swift-qwen4",
      messages: [{ role: "user", text: "hi" }],
      maxTokens: 700,
      sampling: { reasoning_effort: "low" },
    });
    expect(explicit.chat_template_kwargs.enable_thinking).toBe(true);
    expect(explicit.reasoning_effort).toBe("low");
    expect(explicit.max_tokens).toBe(700);
  });

  it("repairJson success skips the extra LLM repair call and duplicate keys keep the last value", async () => {
    const spy = vi.spyOn(providers, "completeWithFallback").mockResolvedValue({
      text: "",
      toolCalls: [
        { id: "c1", name: "read_file", arguments: '{"path":"a.txt",}' },
        { id: "c2", name: "read_file", arguments: '{"path":"a.txt","path":"b.txt"}' },
      ],
    });
    try {
      const adapters = createLiveAdapters({
        entries: [{ id: "loc", url: "http://127.0.0.1:8080/v1", protocol: "openai", model: "qwen4-test", apiKey: "" }],
        settings: {},
      });
      const res = await adapters.callModel({ messages: [{ role: "user", content: "hi" }] });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(res.toolCalls[0].args).toEqual({ path: "a.txt" });
      expect(res.toolCalls[1].args).toEqual({ path: "b.txt" });
      const serialized = JSON.stringify(res.toolCalls[1].args);
      expect(serialized).toBe('{"path":"b.txt"}');
    } finally {
      spy.mockRestore();
    }
  });
});

describe("Phase 1 tool definitions, schemas, budgets, critic", () => {
  it("TOOL_SCHEMAS is derived from ENGINE_TOOL_DEFS and read_file documents offset/limit", () => {
    for (const def of ENGINE_TOOL_DEFS) expect(TOOL_SCHEMAS[def.name]).toBeTruthy();
    expect(TOOL_SCHEMAS.spawn_subagents).toBeTruthy();
    const readDef = ENGINE_TOOL_DEFS.find((d) => d.name === "read_file");
    expect(readDef.inputSchema.properties.offset).toBeTruthy();
    expect(readDef.inputSchema.properties.limit).toBeTruthy();
    expect(TOOL_SCHEMAS.read_file.properties.offset).toBeTruthy();
    expect(TOOL_SCHEMAS.read_file.properties.limit).toBeTruthy();
  });

  it("strict enum + nested validation returns clear hints", () => {
    const badEnum = validateToolArgs("task_plan", {
      action: "set",
      tasks: [{ title: "Step", status: "bogus" }],
    });
    expect(badEnum.ok).toBe(false);
    expect(badEnum.error).toContain("tasks[0].status");
    expect(badEnum.error).toContain("pending");
    expect(badEnum.error).toContain("Pick one of the listed values");

    const badAgent = validateToolArgs("spawn_subagents", {
      agents: [{ title: "t", prompt: "do it", tier: "wizard" }],
    });
    expect(badAgent.ok).toBe(false);
    expect(badAgent.error).toContain("agents[0].tier");
    expect(badAgent.error).toContain("coder, planner");

    const missingNested = validateToolArgs("task_plan", {
      action: "set",
      tasks: [{ status: "pending" }],
    });
    expect(missingNested.ok).toBe(false);
    expect(missingNested.error).toContain("tasks[0].title");

    const good = validateToolArgs("spawn_subagents", {
      agents: [{ title: "t", prompt: "do it", tier: "planner" }],
    });
    expect(good.ok).toBe(true);
  });

  it("local read/persist budgets are 5000 chars with next_offset continuation hints", async () => {
    expect(LOCAL_READ_CHAR_BUDGET).toBe(5000);
    expect(LOCAL_PERSIST_RESULT_THRESHOLD).toBe(5000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-p1-read-"));
    try {
      fs.writeFileSync(path.join(dir, "big.txt"), "line of text\n".repeat(2000), "utf8");
      const gw = require("../electron/engine/tool-gateway.cjs").createToolGateway({
        projectDir: dir,
        mode: "auto",
        readCharBudget: LOCAL_READ_CHAR_BUDGET,
        persistThreshold: LOCAL_PERSIST_RESULT_THRESHOLD,
      });
      const res = await gw.execute("read_file", { path: "big.txt" });
      expect(res.ok).toBe(true);
      expect(res.truncated).toBe(true);
      expect(res.content.length).toBeLessThanOrEqual(5000);
      expect(res.next_offset).toBeGreaterThan(1);
      expect(res.hint).toContain(`offset=${res.next_offset}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("critic auto-skips the local LLM review on clean single-file edits and still catches syntax errors", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-p1-critic-"));
    try {
      fs.writeFileSync(path.join(dir, "ok.js"), "const x = 1;\n", "utf8");
      const callLocal = vi.fn(async () => ({ text: "BUG: nope" }));
      const clean = await reviewEdits({ projectDir: dir, editedFiles: ["ok.js"], isVerified: false, callLocal });
      expect(clean.ok).toBe(true);
      expect(callLocal).not.toHaveBeenCalled();

      fs.writeFileSync(path.join(dir, "bad.js"), "const = ;\n", "utf8");
      const broken = await reviewEdits({ projectDir: dir, editedFiles: ["bad.js"], isVerified: true, callLocal });
      expect(broken.ok).toBe(false);
      expect(broken.issues[0]).toContain("Syntax error in bad.js");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
