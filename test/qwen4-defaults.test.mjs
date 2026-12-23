// Hermes upgrade test: clean Qwen 4 defaults for the local PolyStrata orchestrator and the
// 12,000-char single-tool-result truncation. Calls the REAL exported requestBody() - no network,
// no fetch stubs.
import { describe, expect, it } from "vitest";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const { requestBody, isLocalEndpoint } = req("providers.cjs");

const QWEN_CFG = {
  url: "http://127.0.0.1:8080/v1",
  protocol: "openai",
  model: "qwen4-35b-a3b-gsq-rco-iq3_xxs",
  temperature: 0.4, // caller value - the PolyStrata defaults must override it
  messages: [{ role: "user", text: "hi" }],
};

describe("Hermes: Qwen4 PolyStrata sampling defaults", () => {
  it("isLocalEndpoint recognizes the PolyStrata orchestrator", () => {
    expect(isLocalEndpoint("http://127.0.0.1:8080/v1")).toBe(true);
    expect(isLocalEndpoint("http://127.0.0.1:20128/v1")).toBe(true);
    expect(isLocalEndpoint("https://api.openai.com/v1")).toBe(false);
  });

  it("the PolyStrata request carries the clean Qwen 4 NON-THINKING chat sampling", () => {
    const body = requestBody({ ...QWEN_CFG });
    expect(body.temperature).toBe(0.7);          // overrides the caller 0.4
    expect(body.top_p).toBe(0.8);
    expect(body.top_k).toBe(20);
    expect(body.presence_penalty).toBe(1.5);
    expect(body.reasoning_effort).toBe("none");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body.reasoning_budget_tokens).toBeUndefined(); // chat mode carries no thinking budget
  });

  it("the enforced Qwen 4 anti-loop dials win over a caller-supplied sampling field (FIX 2)", () => {
    const body = requestBody({ ...QWEN_CFG, sampling: { temperature: 0.2 } });
    expect(body.temperature).toBe(0.7); // FIX 2: non-thinking temperature is ENFORCED - the caller cannot override it
    expect(body.top_p).toBe(0.8); // untouched fields stay at the PolyStrata chat default
    expect(body.reasoning_effort).toBe("none");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
  });

  it("a local qwen4 endpoint is a PolyStrata target by MODEL NAME (FIX 1) and gets the enforced non-thinking dials", () => {
    const body = requestBody({ ...QWEN_CFG, url: "http://127.0.0.1:1234/v1" });
    expect(body.temperature).toBe(0.7); // the qwen4 model name marks it PolyStrata -> enforced dials override the caller 0.4
    expect(body.reasoning_effort).toBe("none");
    expect(body.reasoning_budget_tokens).toBeUndefined();
  });

  it("ordinary chat keeps reasoning off even when tool schemas are present and preserves the small cap", () => {
    const body = requestBody({
      ...QWEN_CFG,
      maxTokens: 1200,
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: {} } }],
      sampling: { reasoning_effort: "off" },
    });
    expect(body.reasoning_effort).toBe("none");
    expect(body.chat_template_kwargs).toEqual({ enable_thinking: false });
    expect(body.max_tokens).toBe(1200);
    expect(body.temperature).toBe(0.7);
    expect(body.top_p).toBe(0.8);
    expect(body.top_k).toBe(20);
    expect(body.presence_penalty).toBe(1.5);
    expect(body.min_p).toBe(0);
    expect(body.repetition_penalty).toBe(1);
  });

  it.each(["low", "xhigh"])("an explicit %s effort enables PolyStrata thinking even without tools", (effort) => {
    const body = requestBody({ ...QWEN_CFG, sampling: { reasoning_effort: effort } });
    expect(body.reasoning_effort).toBe(effort);
    expect(body.chat_template_kwargs.enable_thinking).toBe(true);
  });

  it("coding turns keep Qwen reasoning enabled at the configured low effort", () => {
    const body = requestBody({
      ...QWEN_CFG,
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: {} } }],
      sampling: { reasoning_effort: "low" },
    });
    expect(body.chat_template_kwargs.enable_thinking).toBe(true);
    expect(body.reasoning_effort).toBe("low");
    expect(body.temperature).toBe(1.0);
    expect(body.top_p).toBe(0.95);
    expect(body.presence_penalty).toBe(0);
    expect(body.min_p).toBe(0);
    expect(body.repetition_penalty).toBe(1);
  });

  it("generic local inference keeps top_p and reasoning effort but strips PolyStrata-only sampler keys", () => {
    const body = requestBody({
      ...QWEN_CFG,
      url: "http://127.0.0.1:9090/v1",
      model: "local-other-model",
      sampling: { reasoning_effort: "low", min_p: 0, repetition_penalty: 1, chat_template_kwargs: { enable_thinking: true } },
    });
    expect(body.top_p).toBe(0.8);
    expect(body.top_k).toBeUndefined();
    expect(body.min_p).toBeUndefined();
    expect(body.repetition_penalty).toBeUndefined();
    expect(body.chat_template_kwargs).toBeUndefined();
    expect(body.reasoning_effort).toBe("low");
  });

  it("unknown cloud-compatible routes strip local extensions and unverified reasoning values, including with tools", () => {
    const body = requestBody({
      ...QWEN_CFG,
      url: "http://127.0.0.1:20128/v1",
      model: "upstream-unknown-model",
      tools: [{ name: "read_file", description: "read", inputSchema: { type: "object", properties: {} } }],
      sampling: { reasoning_effort: "xhigh", chat_template_kwargs: { enable_thinking: true }, top_k: 20, min_p: 0, repetition_penalty: 1 },
    });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.chat_template_kwargs).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(body.min_p).toBeUndefined();
    expect(body.repetition_penalty).toBeUndefined();
  });

  it("a cloud endpoint is never touched by the local defaults", () => {
    const body = requestBody({ ...QWEN_CFG, url: "https://api.example.com/v1" });
    expect(body.temperature).toBe(0.4);
    expect(body.top_p).toBeUndefined();
    expect(body.reasoning_effort).toBeUndefined();
  });

  it("a non-OpenAI protocol on the orchestrator carries no reasoning fields", () => {
    const body = requestBody({ ...QWEN_CFG, protocol: "anthropic" });
    expect(body.reasoning_effort).toBeUndefined();
    expect(body.reasoning_budget_tokens).toBeUndefined();
  });

  it("omitted protocol defaults to openai so local requests keep cache_prompt", () => {
    const { protocol, ...noProto } = QWEN_CFG;
    expect(requestBody({ ...noProto }).cache_prompt).toBe(true);
    expect(requestBody({ ...noProto, url: "http://127.0.0.1:1234/v1", model: "other" }).cache_prompt).toBe(true);
    expect(requestBody({ ...QWEN_CFG, protocol: "anthropic" }).cache_prompt).toBeUndefined();
    expect(requestBody({ ...QWEN_CFG, url: "https://api.example.com/v1" }).cache_prompt).toBeUndefined();
  });

  it("a single oversized tool result is truncated within the 12,000-char cap on every protocol", () => {
    const big = { role: "tool", toolCallId: "t1", toolName: "read_file", text: "x".repeat(15000) };
    const openai = requestBody({ ...QWEN_CFG, messages: [big] });
    expect(openai.messages[0].content.length).toBeLessThanOrEqual(12000); // 15,000-char input can never reach the cap untouched
    const gemini = requestBody({ ...QWEN_CFG, protocol: "gemini", messages: [big] });
    expect(gemini.contents[0].parts[0].functionResponse.response.result.length).toBeLessThanOrEqual(12000);
    const anthropic = requestBody({ ...QWEN_CFG, protocol: "anthropic", messages: [big] });
    expect(anthropic.messages[0].content[0].content.length).toBeLessThanOrEqual(12000);
  });

  it("the request body is deterministic so the KV/prefetch cache prefix stays stable", () => {
    expect(JSON.stringify(requestBody({ ...QWEN_CFG }))).toBe(JSON.stringify(requestBody({ ...QWEN_CFG })));
  });
});
