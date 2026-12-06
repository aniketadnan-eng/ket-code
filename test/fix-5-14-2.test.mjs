// KetCode V5.14.2 — regression tests for this fix-pack:
//   1. the silent-stop fix (stall watchdog + fallback walk + bounded consults)
//   2. voice input (one-time whisper model download)
//   3. route modes (Web Help / Self / Auto)
//   4. the crafted, polite, human web-AI prompts
//   5. open_app (run/open applications)
//   6. the Ket event log
// Everything runs in temp dirs with fake fetch/exec — no network, no windows.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const req = (m) => require(path.join(__dirname, "..", "electron", m));

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "ket52-")); }

// ---------------------------------------------------------------- 1. silent stop
describe("V5.14.2: the silent-stop fix", () => {
  const agents = req("agent.cjs");
  const providers = req("providers.cjs");
  const origComplete = providers.completeWithFallback;

  afterEach(() => { providers.completeWithFallback = origComplete; });

  it("a stall is a RETRYABLE error, never a user-abort (no .aborted leak)", async () => {
    const t0 = Date.now();
    try {
      await agents.withStallWatchdog(
        ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }),
        null, null, 250,
      );
      expect.unreachable();
    } catch (e) {
      expect(e.stalled).toBe(true);
      expect(e.aborted).toBeUndefined();      // the old leak: this ended turns in silence
      expect(Date.now() - t0).toBeLessThan(3000);
    }
  }, 10000);

  it("a user Stop still surfaces as aborted", async () => {
    // a fake outer signal that really aborts the run (like fetch does on user Stop)
    const listeners = [];
    const outerSignal = {
      get aborted() { return listeners.aborted === true; },
      addEventListener(_t, fn) { listeners.push(fn); if (listeners.aborted === true) fn(); },
      removeEventListener() {},
    };
    setTimeout(() => { listeners.aborted = true; for (const fn of listeners) fn(); }, 100);
    try {
      await agents.withStallWatchdog(
        ({ signal }) => new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); }),
        null, outerSignal, 250,
      );
      expect.unreachable();
    } catch (e) { expect(e.aborted).toBe(true); }
  }, 5000);

  it("a stalled model is retried once on the same model, then the walk moves on", async () => {
    const calls = [];
    providers.completeWithFallback = async (cfg, _onEvent, { signal }) => {
      calls.push(cfg.model);
      if (calls.length <= 2) {
        // the first model stalls twice (like free proxies do)
        return new Promise((_resolve, reject) => { signal.addEventListener("abort", () => reject(signal.reason)); });
      }
      return { text: "ok from model 2", toolCalls: [], empty: false };
    };
    const res = await agents.callWithFallbacks({
      entries: [
        { id: "a", name: "m1", url: "http://x", protocol: "openai", model: "m1", apiKey: "k" },
        { id: "b", name: "m2", url: "http://x", protocol: "openai", model: "m2", apiKey: "k" },
      ],
      primaryId: "a", cfg: {}, stallMs: 250,
    });
    expect(res.text).toBe("ok from model 2");
    expect(calls.filter((m) => m === "m1").length).toBe(2);   // stall + ONE retry
    expect(calls.filter((m) => m === "m2").length).toBe(1);   // then the next model
  }, 15000);

  it("routeForMode: Self excludes every web tool; Web consults first (except code-gen routes); Auto is unchanged", () => {
    const settings = { get: () => ({ webfirst: { classes: { code_gen: "web-first", image: "web-first", long_text: "web-first", second_opinion: "models-only" } } }) };
    const self = agents.routeForMode("self", { kind: "task", needs: ["code_gen"], size: "large", settings });
    expect(self.excluded).toEqual(agents.WEB_TOOLS);
    expect(self.consultFirst).toBe(false);

    const web = agents.routeForMode("web", { kind: "question", needs: [], size: "small", settings });
    expect(web.consultFirst).toBe(true);

    const webCode = agents.routeForMode("web", { kind: "task", needs: ["code_gen"], size: "large", settings });
    expect(webCode.consultFirst).toBe(false);                       // webgen already drives a web AI
    expect(webCode.tools).toContain("web_generate_code");

    const webRoutine = agents.routeForMode("web", { kind: "routine", needs: [], size: "small", settings });
    expect(webRoutine.consultFirst).toBe(false);                    // routine needs LOCAL tools

    const auto = agents.routeForMode("auto", { kind: "task", needs: ["code_gen"], size: "large", settings });
    expect(auto.tools).toEqual(["web_generate_code"]);
    expect(auto.consultFirst).toBeUndefined();
  });
});

describe("V5.14.2: webconsult can never hang forever (the busy-flag freeze)", () => {
  const { WebConsult } = req("webconsult.cjs");

  function hangingWindow(dataDir) {
    const win = {
      loadURL: () => new Promise(() => {}),              // never settles — the old freeze
      webContents: { executeJavaScript: async () => new Promise(() => {}), getURL: () => "" },
      on: () => {}, setBounds: () => {}, show: () => {}, hide: () => {},
    };
    return win;
  }

  it("a hung page load times out and busy CLEARS — the next consult is not blocked", async () => {
    const dir = tmp();
    const wc = new WebConsult(dir, { makeWindow: hangingWindow });
    const t0 = Date.now();
    const r = await wc.ask("please help", { timeoutMs: 150, loginWaitMs: 50, editorWaitMs: 50, overheadMs: 250 });
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/timed out/i);
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(wc.busy).toBe(false);                          // the old code froze busy forever
    const r2 = await wc.ask("please help again", { timeoutMs: 150, loginWaitMs: 50, editorWaitMs: 50, overheadMs: 250 });
    expect(r2.reason).not.toMatch(/already running/i);   // the #1 aftereffect of a hung consult
  }, 10000);
});

// ---------------------------------------------------------------- 2. voice model
describe("V5.14.2: voice — one-time whisper model download", () => {
  const vm = req("voicemodel.cjs");

  function fakeFetch(files) {
    return async (url) => {
      const rel = String(url).replace(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/main\//, "");
      if (!(rel in files)) return { ok: false, status: 404, statusText: "Not Found", headers: new Map() };
      const body = files[rel];
      return {
        ok: true, status: 200, statusText: "OK",
        headers: new Map([["content-length", String(body.length)]]),
        body: (async function* () { yield Buffer.from(body, "utf8"); })(),
      };
    };
  }

  it("downloads every required file into the transformers.js layout, with progress", async () => {
    const dir = tmp();
    const files = {
      "config.json": "{}", "preprocessor_config.json": "{}", "tokenizer.json": "{}",
      "generation_config.json": "{}",
      "onnx/encoder_model_quantized.onnx": "ENCODER", "onnx/decoder_model_merged_quantized.onnx": "DECODER",
    };
    const progress = [];
    const r = await vm.downloadWhisper(dir, { fetchImpl: fakeFetch(files), onProgress: (p) => progress.push(p) });
    expect(r.ok).toBe(true);
    expect(vm.isDownloaded(dir)).toBe(true);
    expect(fs.readFileSync(path.join(dir, "onnx-community", "whisper-tiny.en", "onnx", "encoder_model_quantized.onnx"), "utf8")).toBe("ENCODER");
    expect(progress.at(-1).done).toBe(true);
  }, 10000);

  it("an already-downloaded file is skipped (resumable) and no partial .part files survive", async () => {
    const dir = tmp();
    const files = {
      "config.json": "{}", "preprocessor_config.json": "{}", "tokenizer.json": "{}",
      "generation_config.json": "{}",
      "onnx/encoder_model_quantized.onnx": "ENCODER", "onnx/decoder_model_merged_quantized.onnx": "DECODER",
    };
    fs.mkdirSync(path.join(dir, "onnx-community", "whisper-tiny.en"), { recursive: true });
    fs.writeFileSync(path.join(dir, "onnx-community", "whisper-tiny.en", "config.json"), "{}");
    let fetched = 0;
    const r = await vm.downloadWhisper(dir, {
      fetchImpl: async (url) => { fetched += 1; return fakeFetch(files)(url); },
    });
    expect(r.ok).toBe(true);
    expect(fetched).toBe(Object.keys(files).length - 1);     // config.json was already there
    const parts = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); e.isDirectory() ? walk(p) : parts.push(p); } };
    walk(dir);
    expect(parts.every((p) => !p.endsWith(".part"))).toBe(true);
  }, 10000);

  it("a 404 on a REQUIRED file fails with the file name; optional files are skipped", async () => {
    const dir = tmp();
    const r = await vm.downloadWhisper(dir, {
      fetchImpl: fakeFetch({ "config.json": "{}", "preprocessor_config.json": "{}", "tokenizer.json": "{}", "generation_config.json": "{}", "onnx/encoder_model_quantized.onnx": "E" }),
    });
    expect(r.ok).toBe(false);                              // decoder_model_quantized.onnx is required
    expect(r.error).toContain("decoder_model_merged_quantized.onnx");
  }, 10000);

  it("locateModel finds <userData>/models — the download location", () => {
    const { STTService } = req("voice.cjs");
    const dir = tmp();
    const modelRoot = path.join(dir, "models");
    fs.mkdirSync(path.join(modelRoot, "onnx-community", "whisper-tiny.en"), { recursive: true });
    fs.writeFileSync(path.join(modelRoot, "onnx-community", "whisper-tiny.en", "config.json"), "{}");
    const fakeApp = { getPath: () => dir, getAppPath: () => dir };
    const stt = new STTService({ app: fakeApp });
    expect(stt.available).toBe(true);
    expect(stt.modelPath).toBe(modelRoot);
  });
});

// ---------------------------------------------------------------- 3. open_app
describe("V5.14.2: open_app (run and open applications)", () => {
  const tools = req("tools.cjs");

  it("is a registered write-class tool", () => {
    const t = tools.findTool("open_app");
    expect(t).not.toBe(null);
    expect(t.approval).toBe("write");
  });

  it("URLs open in the default browser (electron shell, with a platform fallback)", async () => {
    const opened = [];
    const r = await tools.openTarget("https://example.com/x", { shellImpl: { openExternal: async (u) => { opened.push(u); } } });
    expect(r.ok).toBe(true);
    expect(r.mode).toBe("url");
    expect(opened).toEqual(["https://example.com/x"]);
  });

  it("an existing file opens with its default app; a missing target reports not-found", async () => {
    const dir = tmp();
    const f = path.join(dir, "notes.txt");
    fs.writeFileSync(f, "hi");
    const ok = await tools.openTarget(f, { shellImpl: { openPath: async () => "" } });
    expect(ok.ok).toBe(true);
    expect(ok.mode).toBe("path");
    const miss = await tools.openTarget(path.join(dir, "nope", "ghost.txt"), { shellImpl: { openPath: async () => "" } });
    expect(miss.ok).toBe(false);
    expect(miss.error).toMatch(/not found/i);
  });

  it("a bare app name launches via the platform command", async () => {
    const cmds = [];
    const r = await tools.openTarget("notepad.exe", {
      args: ["C:\\x.txt"],
      shellImpl: { openPath: async () => "not a file" },
      execImpl: (cmd, _o, cb) => { cmds.push(cmd); cb(null, "", ""); },
    });
    expect(r.ok).toBe(true);
    expect(r.mode).toBe("app");
    expect(cmds[0]).toContain("notepad.exe");
  });
});

// ---------------------------------------------------------------- 4. crafted prompts
describe("V5.14.2: crafted, polite, human web-AI prompts", () => {
  const wp = req("webprompt.cjs");

  it("craftConsultPrompt: human, polite, self-contained, files included, secrets scrubbed", () => {
    const p = wp.craftConsultPrompt({
      task: "Solve question 3 of the attached pdf worksheet",
      files: [{ rel: "worksheet.md", text: "Q3: prove that sk-abcdef123456 is redacted" }],
    });
    expect(p).toMatch(/please/i);
    expect(p).toContain("Solve question 3 of the attached pdf worksheet");
    expect(p).toContain("--- worksheet.md ---");
    expect(p).not.toContain("sk-abcdef123456");
    expect(p).toMatch(/thank you/i);
  });

  it("craftWebHelpPrompt: includes the user's words, a conversation recap and the please-frame", () => {
    const p = wp.craftWebHelpPrompt({
      userText: "why does my node script crash with ERR_MODULE_NOT_FOUND",
      history: [{ role: "user", text: "i installed the dep" }, { role: "assistant", text: "try require" }],
    });
    expect(p).toMatch(/please/i);
    expect(p).toContain("ERR_MODULE_NOT_FOUND");
    expect(p).toContain("i installed the dep");
    expect(p).toMatch(/thank you/i);
  });

  it("craftCodePrompt keeps the parser contract (TASK SPEC, OUTPUT FILES, path-comment rule)", () => {
    const p = wp.craftCodePrompt({ spec: "a calculator", language: "javascript", outputPaths: ["calc.js"] });
    expect(p).toContain("TASK SPEC:");
    expect(p).toContain("a calculator");
    expect(p).toContain("OUTPUT FILES (use these exact paths):");
    expect(p).toMatch(/first line inside each block must be a comment with the file path/i);
    expect(p).toMatch(/please/i);
    const { parseGeneratedFiles } = req("webgen.cjs");
    // round-trip: an answer following the rules still parses (paths + content intact)
    const reply = "```js\n// calc.js\nfunction add(a,b){return a+b}\n```";
    expect(parseGeneratedFiles(reply)[0]).toEqual({ path: "calc.js", content: "function add(a,b){return a+b}\n", lines: 2 });
  });

  it("craftFixPrompt keeps the ERROR DIGEST marker (the fix-round contract)", () => {
    const p = wp.craftFixPrompt("SPEC", "SyntaxError: Unexpected token }");
    expect(p).toContain("ERROR DIGEST:");
    expect(p).toContain("SyntaxError: Unexpected token }");
    expect(p).toMatch(/please/i);
  });

  it("craftFixAdvicePrompt carries the EXACT error verbatim", () => {
    const p = wp.craftFixAdvicePrompt({ task: "run my tests", failedTool: "run_command", error: "exit code 1: TypeError: cannot read properties of undefined (reading 'map')" });
    expect(p).toContain("TypeError: cannot read properties of undefined (reading 'map')");
    expect(p).toContain("run_command");
    expect(p).toMatch(/please/i);
  });
});

// ---------------------------------------------------------------- 5. the Ket log
describe("V5.14.2: the Ket event log", () => {
  it("logs turn events as JSON lines and reads them back newest-first", () => {
    const ketlog = req("ketlog.cjs");
    const dir = tmp();
    ketlog.logEvent(dir, { kind: "turn:start", text: "fix my code" });
    ketlog.logEvent(dir, { kind: "model:fail", text: "429 Rate limited", meta: { model: "a" } });
    const rows = ketlog.readEvents(dir);
    expect(rows.length).toBe(2);
    expect(rows[0].kind).toBe("turn:start");
    expect(rows[1].kind).toBe("model:fail");
    expect(rows[1].meta.model).toBe("a");
    expect(fs.readFileSync(path.join(dir, "ket-events.log"), "utf8").endsWith("\n")).toBe(true);
  });

  it("never throws, even without a dir", () => {
    const ketlog = req("ketlog.cjs");
    expect(ketlog.logEvent(null, { kind: "x" })).toBe(false);
  });
});

// ---------------------------------------------------------------- 6. settings schema
describe("V5.14.2: settings know the new keys", () => {
  it("routing.mode, pipeline.stallSec and voice.modelConsented survive sanitize()", () => {
    const { Settings } = req("settings.cjs");
    const s = new Settings(tmp());
    const out = s.set({ routing: { mode: "web" }, pipeline: { stallSec: 60 }, voice: { modelConsented: true } });
    expect(out.routing.mode).toBe("web");
    expect(out.pipeline.stallSec).toBe(60);
    expect(out.voice.modelConsented).toBe(true);
    // garbage is clamped to safe defaults, never crashes
    const out2 = s.set({ routing: { mode: "bogus" }, pipeline: { stallSec: "NaN" } });
    expect(out2.routing.mode).toBe("auto");
    expect(out2.pipeline.stallSec).toBe(45);
  });
});

// ------------------------------------------------- 7. end to end: never a silent stop
describe("V5.14.2: runTurn end to end — Web Help answers, Self never touches the web AI", () => {
  const agents = req("agent.cjs");
  const providers = req("providers.cjs");
  const origComplete = providers.complete;
  const origCompleteWithFallback = providers.completeWithFallback;

  afterEach(() => {
    providers.complete = origComplete;
    providers.completeWithFallback = origCompleteWithFallback;
  });

  function fakeCtx(webPool) {
    const settings = {
      get: () => ({
        pipeline: { rounds: 1, maxSteps: 5, stallSec: 20 },
        agents: { enabled: false },          // no zcode in the test env
        webconsult: { enabled: true, autoOnFailure: true },
      }),
    };
    return {
      settings,
      projectDir: tmp(),
      dataDir: tmp(),
      webPool,
      usage: { record() {}, isCapped: () => false },
      roleModelId: () => "",
    };
  }
  const entry = { id: "a", name: "freepool", url: "http://127.0.0.1:1/v1", protocol: "openai", model: "m1", apiKey: "k" };

  it("WEB mode: every local model is DOWN, the web AI answered first — its reply is delivered, never silence", async () => {
    const sent = [];
    providers.complete = async () => { const e = new Error("502 bad gateway"); e.status = 502; throw e; };                       // decider fails: best-effort
    providers.completeWithFallback = async () => { const e = new Error("502 upstream error"); e.status = 502; throw e; };          // the chat model is down
    const pool = {
      askText: async (prompt) => {
        sent.push(prompt);
        return { ok: true, answer: "The answer is 4, with the full working shown.", service: "Gemini (web)" };
      },
    };
    const events = [];
    const r = await agents.runTurn({
      history: [], userText: "what is 2+2?", mode: "ask", entries: [entry], primaryId: "a",
      settings: fakeCtx(pool).settings, ctx: fakeCtx(pool), routeMode: "web",
      onEvent: (e) => events.push(e),
    });
    expect(sent.length).toBe(1);                                  // consulted ONCE, before the local models
    expect(sent[0]).toMatch(/please/i);                           // the crafted, polite prompt
    expect(sent[0]).toContain("what is 2+2?");
    expect(r.text).toContain("The answer is 4");
    expect(r.text).toContain("Gemini (web)");                     // attributed
    expect(events.some((e) => e.stage === "Asking web AI")).toBe(true);
  }, 20000);

  it("SELF mode: the web AI is NEVER contacted; the exact model error is thrown verbatim (visible, with Retry)", async () => {
    const sent = [];
    providers.complete = async () => { const e = new Error("429 Rate limited"); throw e; };
    providers.completeWithFallback = async () => { const e = new Error("429 Rate limited — quota exceeded on freepool"); e.status = 429; throw e; };
    const pool = { askText: async (p) => { sent.push(p); return { ok: true, answer: "x" }; } };
    const ctx = fakeCtx(pool);
    try {
      await agents.runTurn({
        history: [], userText: "write me a poem", mode: "ask", entries: [entry], primaryId: "a",
        settings: ctx.settings, ctx, routeMode: "self", onEvent: () => {},
      });
      expect.unreachable();
    } catch (e) {
      expect(sent.length).toBe(0);                                // the web AI was never asked
      expect(e.message).toContain("429 Rate limited");           // the EXACT error, verbatim
      expect(e.message).toMatch(/what you can do/i);             // guidance, not silence
    }
  }, 20000);
});
