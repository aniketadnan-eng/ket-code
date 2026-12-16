// KetCode V5.14 — web-first tests: web pool (rotation, caps, cooldown, pacing,
// parallelism), webgen (privacy gate, scrubber, parsing, staging, gates, token rule),
// routing (decider + web-first router) and the web tools. Temp dirs + stubbed web only.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-web-"));
const req = (m) => require(path.join(appRoot, "electron", m));

// ---- stubs -----------------------------------------------------------------------
/** Stub webconsult driver: records asks, scripts replies/failures. */
function stubConsult({ reply = "ok", failTimes = 0, delayMs = 0, imageReply = null } = {}) {
  const calls = [];
  let n = 0;
  return {
    calls,
    async ask(prompt, opts = {}) {
      calls.push({ prompt, opts, at: Date.now() });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      n += 1;
      if (n <= failTimes) return { ok: false, reason: "no answer (stub)", service: "Stub" };
      return { ok: true, answer: typeof reply === "function" ? reply(n, prompt) : reply, service: "Stub" };
    },
    async askImage(prompt, opts = {}) {
      calls.push({ prompt, opts, at: Date.now(), image: true });
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      n += 1;
      if (imageReply) return imageReply(n);
      return { ok: true, dataUrl: "data:image/png;base64," + Buffer.from("stub-img").toString("base64"), service: "Stub" };
    },
  };
}

function makePool({ factory, minGapMs = 0, ...rest } = {}) {
  const { WebPool } = req("webpool.cjs");
  return new WebPool(tmp(), { createConsult: factory, minGapMs, jitterFn: () => 0, ...rest });
}

const REPLY_2_FILES = [
  "Here you go:",
  "```js",
  "// calc.js",
  "function add(a, b) { return a + b; } // MARKER_PRIVATE_CODE",
  "```",
  "",
  "```js",
  "// calc.test.js",
  'const { test } = require("node:test");',
  "```",
  "",
  "Done.",
].join("\n");

const gateOk = async () => ({ ok: true, skipped: false, exit: 0, out: "ok", errOut: "" });

// ---- webpool: rotation, filters, caps, cooldown -------------------------------------
describe("webpool: selection", () => {
  it("prefers the fewest-used eligible service and skips capped / cooling / signed-out / disabled", () => {
    const pool = makePool();
    expect(pool.pick("code")).toBe("gemini");
    pool.state.services.gemini.dailyCount = 2;
    expect(pool.pick("code")).toBe("chatgpt");
    pool.state.services.chatgpt.signedIn = false;      // known signed-out -> skipped
    expect(pool.pick("code")).toBe("zai");
    pool.state.services.zai.cooldownUntil = Date.now() + 60000; // cooling down -> skipped
    expect(pool.pick("code")).toBe("deepseek");
    pool.state.services.deepseek.dailyCount = 40;      // at the default cap -> skipped
    pool.state.services.gemini.dailyCount = 40;        // and now every code service is blocked
    expect(pool.pick("code")).toBe(null);
    pool.state.services.deepseek.dailyCap = 0;         // 0 = unlimited
    expect(pool.pick("code")).toBe("deepseek");
    expect(pool.pick("text")).not.toBe("copilot");     // copilot is image-only
    pool.state.services.gemini.enabled = false;
    expect(pool.pick("image")).toBe("copilot");        // gemini disabled -> copilot
  });

  it("honours `prefer` only when eligible, else rotates", () => {
    const pool = makePool();
    expect(pool.pick("code", { prefer: "deepseek" })).toBe("deepseek");
    pool.state.services.deepseek.signedIn = false;
    expect(pool.pick("code", { prefer: "deepseek" })).toBe("gemini");
  });

  it("unknown sign-in state counts as eligible (first run)", () => {
    const pool = makePool();
    expect(pool.state.services.gemini.signedIn).toBe(null);
    expect(pool.isEligible("gemini", "code")).toBe(true);
  });
});

describe("webpool: counters, cooldown, caps", () => {
  it("two consecutive failures cool the service down for 1 h and say so", async () => {
    const pool = makePool({ factory: () => stubConsult({ failTimes: 2 }) });
    const r1 = await pool.askCode("build x", { prefer: "gemini" });
    const r2 = await pool.askCode("build x", { prefer: "gemini" });
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    expect(String(r2.cooldownNote)).toMatch(/cooling it down/i);
    const st = pool.state.services.gemini;
    expect(st.cooldownUntil).toBeGreaterThan(Date.now());
    expect(pool.pick("code")).not.toBe("gemini");
  });

  it("a success resets fails, marks signed-in and verifies the capability", async () => {
    const pool = makePool({ factory: () => stubConsult({ failTimes: 1, reply: "```js\n// a.js\nx\n```" }) });
    const r1 = await pool.askCode("build x", { prefer: "gemini" });
    expect(r1.ok).toBe(false);                          // first try fails once
    const r = await pool.askCode("build x", { prefer: "gemini" });
    expect(r.ok).toBe(true);                            // same service now succeeds
    const st = pool.state.services.gemini;
    expect(st.consecutiveFails).toBe(0);
    expect(st.signedIn).toBe(true);
    expect(st.caps.code).toBe("ok");
    expect(pool.state.totals.codeResponseChars).toBeGreaterThan(0);
  });

  it("a login wall marks signed-out without a failure counter; signInRequested re-arms it", async () => {
    const pool = makePool({ factory: () => stubConsult({ reply: "x" }) });
    pool.consults.set("gemini", { async ask() { return { ok: false, needsLogin: true, reason: "login", service: "S" }; } });
    const r = await pool.askCode("x");
    expect(r.ok).toBe(false);
    expect(pool.state.services.gemini.signedIn).toBe(false);
    expect(pool.state.services.gemini.consecutiveFails).toBe(0);
    pool.signInRequested("gemini");
    expect(pool.state.services.gemini.signedIn).toBe(null);
  });

  it("stops at the daily cap (the 41st job with default caps is blocked)", async () => {
    const pool = makePool({ factory: () => stubConsult({ reply: "```js\n// a.js\nok\n```" }) });
    for (const id of ["gemini", "chatgpt", "zai", "deepseek"]) pool.setCap(id, 3);
    for (let i = 0; i < 12; i += 1) {
      const r = await pool.askCode("x");
      expect(r.ok).toBe(true);
    }
    const r = await pool.askCode("x");
    expect(r.ok).toBe(false);
    expect(r.noService).toBe(true);
    expect(r.reason).toMatch(/daily cap/i);
  });
});

describe("webpool: pacing and parallelism", () => {
  it("two jobs land on two services and run in parallel", async () => {
    const pool = makePool({ factory: () => stubConsult({ reply: "ok", delayMs: 250 }), minGapMs: 200 });
    const t0 = Date.now();
    const [a, b] = await Promise.all([pool.askText("q1"), pool.askText("q2")]);
    const elapsed = Date.now() - t0;
    expect(a.ok && b.ok).toBe(true);
    expect(new Set([a.serviceId, b.serviceId]).size).toBe(2); // different services
    expect(elapsed).toBeLessThan(450);                        // serialised would be 500+
  }, 8000);

  it("two jobs on ONE service run serially with the minimum gap", async () => {
    const shared = stubConsult({ reply: "ok", delayMs: 120 });
    const pool = makePool({ factory: () => shared, minGapMs: 260 });
    const [j1, j2] = await Promise.all([
      pool.askText("q1", { prefer: "gemini" }),
      pool.askText("q2", { prefer: "gemini" }),
    ]);
    expect(j1.serviceId).toBe("gemini");
    expect(j2.serviceId).toBe("gemini");
    const [c1, c2] = shared.calls;
    expect(c2.at - c1.at).toBeGreaterThanOrEqual(240); // gap respected (jitter 0)
  }, 8000);

  it("logs every send to web-sends.log", async () => {
    const pool = makePool({ factory: () => stubConsult({ reply: "ok" }) });
    await pool.askText("hello log");
    const log = fs.readFileSync(pool.logFile, "utf8");
    expect(log).toContain("hello log");
    expect(log).toMatch(/=== .* gemini text \d+ chars ===/);
  });
});

// ---- webgen: privacy gate ----------------------------------------------------------
describe("webgen: privacy gate", () => {
  const { privacyGate, scrubSecrets } = req("webgen.cjs");

  it("blocks .env / *.pem / *.key / keystore / node_modules even when named explicitly", () => {
    for (const p of [".env", ".env.production", "config/.env.local", "cert.pem", "id_rsa.key", "my.keystore.json", "node_modules/x/y.js"]) {
      expect(privacyGate("", p).ok).toBe(false);
    }
    expect(privacyGate("", "src/app.js").ok).toBe(true);
  });

  it("scrubs sk-… / freellmapi-… keys, bearer tokens, private keys and key literals", () => {
    const out = scrubSecrets([
      'const k1 = "sk-abcdefghijklmnopqrstuvwx";',
      "const k2 = 'freellmapi-ZZ90abcdefghij';",
      'fetch(h, { headers: { Authorization: "Bearer eyJhbGciOi.9x" } })',
      '"api_key": "abcdEFGH12345"',
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEpAIBAAKCAQEA7dummy",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n"));
    expect(out).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(out).toContain("sk-<REDACTED>");
    expect(out).not.toContain("freellmapi-ZZ90abcdefghij");
    expect(out).toContain("freellmapi-<REDACTED>");
    expect(out).not.toContain("eyJhbGciOi");
    expect(out).not.toContain("abcdEFGH12345");
    expect(out).not.toContain("MIIEpAIBAAKCAQEA7dummy");
    expect(out).toContain("<REDACTED PRIVATE KEY>");
  });
});

// ---- webgen: parsing ---------------------------------------------------------------
describe("webgen: reply parsing", () => {
  const { parseGeneratedFiles } = req("webgen.cjs");

  it("parses fenced blocks with path comments (and dedupes by path)", () => {
    const files = parseGeneratedFiles(REPLY_2_FILES, {});
    expect(files.map((f) => f.path)).toEqual(["calc.js", "calc.test.js"]);
    expect(files[0].content).toContain("function add");
  });

  it("falls back to comment-headed sections when the site renders fences away", () => {
    const files = parseGeneratedFiles("Sure!\n# app.py\nprint('hi')\n\n# test_app.py\nimport unittest\n", { language: "python" });
    expect(files.map((f) => f.path)).toEqual(["app.py", "test_app.py"]);
    expect(files[0].content).toContain("print('hi')");
  });

  it("ignores version-comment false positives and takes the path from the fence info string", () => {
    expect(parseGeneratedFiles("```js\n// v1.2.3\nx\n```", {})).toEqual([]);
    const files = parseGeneratedFiles("```src/app.js\nconsole.log(1);\n```", {});
    expect(files[0]?.path).toBe("src/app.js");
  });
});

// ---- webgen: generate loop (staging + gates + the token rule) -----------------------
describe("webgen: generate", () => {
  const { generate, applyStaged, discardStaged, diffStaged, sentText } = req("webgen.cjs");

  function setup({ reply = REPLY_2_FILES, gateRunner = gateOk } = {}) {
    const projectDir = tmp();
    const dataDir = tmp();
    const consult = stubConsult({ reply });
    const pool = makePool({ factory: () => consult });
    return { projectDir, dataDir, consult, pool, gateRunner };
  }

  it("stages the parsed files; NOTHING is written into the project until Apply", async () => {
    const { projectDir, dataDir, pool, gateRunner } = setup();
    const before = fs.readdirSync(projectDir);
    const r = await generate({ spec: "calculator with tests", language: "javascript", outputPaths: ["calc.js", "calc.test.js"], projectDir, dataDir, pool, execGate: gateRunner });
    expect(r.ok).toBe(true);
    expect(r.files.map((f) => f.path)).toEqual(["calc.js", "calc.test.js"]);
    expect(r.files[0].content).toBeUndefined();            // no code in the result
    expect(fs.existsSync(path.join(r.stagingDir, "files", "calc.js"))).toBe(true);
    expect(fs.readdirSync(projectDir)).toEqual(before);    // project untouched
    // Apply writes into the project; the diff card data works; discard removes staging
    const d = diffStaged(r.stagingDir, projectDir);
    expect(d.ok).toBe(true);
    expect(d.files[0].isNew).toBe(true);
    const ap = applyStaged(r.stagingDir, projectDir);
    expect(ap.ok).toBe(true);
    expect(fs.readFileSync(path.join(projectDir, "calc.js"), "utf8")).toContain("function add");
    expect(discardStaged(r.stagingDir, dataDir).ok).toBe(true);
    expect(fs.existsSync(r.stagingDir)).toBe(false);
  });

  it("THE token rule: the model-facing result never contains the generated code", async () => {
    const { projectDir, dataDir, pool, gateRunner } = setup();
    const r = await generate({ spec: "calculator", language: "javascript", projectDir, dataDir, pool, execGate: gateRunner });
    const json = JSON.stringify(r); // this is exactly what goes into the model's messages
    expect(json).not.toContain("MARKER_PRIVATE_CODE");
    expect(json).not.toContain("function add");
    expect(r.sentLines).toBeGreaterThan(5);
    expect(r.sentChars).toBeGreaterThan(50);
    // the sent text IS available to the user (Copy button) via the send log
    const s = sentText(r.stagingDir, 1);
    expect(s.ok).toBe(true);
    expect(s.text).toContain("TASK SPEC:");
  });

  it("sends only allowed context files: .env is refused even when explicitly listed", async () => {
    const projectDir = tmp();
    fs.writeFileSync(path.join(projectDir, ".env"), "SECRET=1\n", "utf8");
    fs.writeFileSync(path.join(projectDir, "server.key"), "-----BEGIN\n", "utf8");
    fs.writeFileSync(path.join(projectDir, "app.js"), "console.log(1)\n", "utf8");
    const consult = stubConsult({ reply: REPLY_2_FILES });
    const pool = makePool({ factory: () => consult });
    const r = await generate({ spec: "x", language: "javascript", files: [".env", "server.key", "app.js"], projectDir, dataDir: tmp(), pool, execGate: gateOk });
    expect(r.ok).toBe(true);
    expect(r.skippedFiles.some((s) => s.startsWith(".env"))).toBe(true);
    expect(r.skippedFiles.some((s) => s.includes("server.key"))).toBe(true);
    expect(consult.calls[0].prompt).toContain("app.js");
    expect(consult.calls[0].prompt).not.toContain("SECRET=1");
  });

  it("@-mentioned files go through the same gate", async () => {
    const projectDir = tmp();
    fs.writeFileSync(path.join(projectDir, "notes.md"), "studying\n", "utf8");
    const consult = stubConsult({ reply: REPLY_2_FILES });
    const pool = makePool({ factory: () => consult });
    const r = await generate({
      spec: "x", language: "javascript", projectDir, dataDir: tmp(), pool, execGate: gateOk,
      mentioned: [
        { path: path.join(projectDir, "notes.md"), rel: "notes.md", text: "studying\n" },
        { path: path.join(projectDir, ".env"), rel: ".env", text: "SECRET=1\n" },
      ],
    });
    expect(r.ok).toBe(true);
    expect(consult.calls[0].prompt).toContain("studying");
    expect(consult.calls[0].prompt).not.toContain("SECRET=1");
  });

  it("feeds a max-40-line digest back to the SAME service; fix round makes it pass", async () => {
    let gateFails = 1;
    const gateRunner = async () => {
      if (gateFails > 0) { gateFails -= 1; return { ok: false, skipped: false, exit: 1, out: "", errOut: "AssertionError: expected 3\n  at Test.run (line 2)" }; }
      return { ok: true, skipped: false, exit: 0, out: "ok", errOut: "" };
    };
    const { projectDir, dataDir, consult, pool } = setup({ gateRunner });
    const r = await generate({ spec: "calculator", language: "javascript", projectDir, dataDir, pool, execGate: gateRunner });
    expect(r.ok).toBe(true);
    expect(r.rounds).toBe(2);
    expect(consult.calls.length).toBe(2);                       // same service, twice
    expect(consult.calls[1].prompt).toMatch(/ERROR DIGEST/);
    expect(consult.calls[1].prompt).toContain("AssertionError: expected 3");
  });

  it("gives up after 3 fix rounds, hands the failure to the model (first 20 lines only)", async () => {
    const failGate = async () => ({ ok: false, skipped: false, exit: 1, out: "", errOut: Array.from({ length: 60 }, (_, i) => `err line ${i}`).join("\n") });
    const { projectDir, dataDir, consult, pool } = setup({ gateRunner: failGate });
    const r = await generate({ spec: "calculator", language: "javascript", projectDir, dataDir, pool, execGate: failGate });
    expect(r.ok).toBe(false);
    expect(r.rounds).toBe(4);                                    // initial + 3 fixes
    expect(consult.calls.length).toBe(4);
    expect(r.failureHead.split("\n").length).toBeLessThanOrEqual(20);
    expect(r.hint).toMatch(/write_file|yourself/i);
    expect(JSON.stringify(r)).not.toContain("MARKER_PRIVATE_CODE"); // still no code leak
  });

  it("rejects paths that try to escape the staging folder", async () => {
    const evil = "```js\n// ../escape.js\nboom\n```";
    const { projectDir, dataDir, pool } = setup({ reply: evil });
    const r = await generate({ spec: "x", language: "javascript", projectDir, dataDir, pool, execGate: gateOk });
    expect(r.ok).toBe(true);
    expect(r.files).toEqual([]);
    expect(fs.existsSync(path.join(dataDir, "escape.js"))).toBe(false);
    expect(fs.existsSync(path.join(path.dirname(r.stagingDir), "escape.js"))).toBe(false);
  });
});

// ---- webgen: images ------------------------------------------------------------------
describe("webgen: web images", () => {
  const { saveImage, rememberImage, getImage } = req("webgen.cjs");
  it("saves to <project>/assets and serves the chat via an in-memory id", () => {
    const dataUrl = "data:image/png;base64," + Buffer.from("fakepng").toString("base64");
    const r = saveImage(dataUrl, { projectDir: tmp(), dataDir: tmp() });
    expect(r.ok).toBe(true);
    expect(r.file.endsWith(".png")).toBe(true);
    expect(fs.readFileSync(r.file).toString()).toBe("fakepng");
    const id = rememberImage(dataUrl);
    expect(getImage(id)).toBe(dataUrl);
  });
});

// ---- web tools -------------------------------------------------------------------------
describe("tools: web_image through the pool", () => {
  const { findTool } = req("tools.cjs");
  const ctxBase = (pool, projectDir) => ({
    webPool: pool, webConsult: {}, projectDir, dataDir: tmp(),
    settings: { get: () => ({ webconsult: { enabled: true } }) },
  });

  it("saves the image and keeps the base64 OUT of the model-facing result", async () => {
    const dataUrl = "data:image/png;base64," + Buffer.from("fakepng").toString("base64");
    const pool = makePool({ factory: () => ({ async askImage() { return { ok: true, dataUrl, service: "Gemini (web)" }; } }) });
    const r = await findTool("web_image").run({ prompt: "a cat" }, ctxBase(pool, tmp()));
    expect(r.ok).toBe(true);
    expect(r.imageId).toBeTruthy();
    expect(r.savedTo).toContain("assets");
    expect(JSON.stringify(r)).not.toContain("base64");   // nothing huge enters the model context
  });

  it("falls through to Copilot on a login wall; an answer-without-image is reported, not retried", async () => {
    const consults = {
      gemini: { async askImage() { return { ok: false, needsLogin: true, reason: "login wall", service: "Gemini (web)" }; } },
      copilot: { async askImage() { return { ok: false, reason: "answered without an image", service: "Copilot (web)" }; } },
    };
    const pool = makePool({ factory: (id) => consults[id] });
    const r = await findTool("web_image").run({ prompt: "a cat" }, ctxBase(pool, tmp()));
    expect(r.ok).toBe(false);
    expect(r.hint).toMatch(/do not retry/i);
    expect(pool.state.services.gemini.signedIn).toBe(false); // pool learned the login state
  });
});

// ---- routing ----------------------------------------------------------------------------
describe("routing: decider + web-first", () => {
  const { parseDecision, routeWebFirst } = req("agent.cjs");
  const settingsWith = (classes) => ({ get: () => ({ webfirst: { classes } }) });

  it("parseDecision reads the extended JSON and tolerates weak replies", () => {
    const d = parseDecision('{"type":"task","summary":"build calculator","needs":["code_gen"],"size":"large"}');
    expect(d).toMatchObject({ type: "task", needs: ["code_gen"], size: "large" });
    expect(parseDecision('{"type":"question"}').needs).toEqual([]);
    expect(parseDecision("task whatever").type).toBe("task");
    expect(parseDecision("garbage").type).toBe("question");
    expect(parseDecision('{"type":"task","needs":["banana","image"],"size":"large"}').needs).toEqual(["image"]);
  });

  it("a large code task goes to web_generate_code when web-first is on", () => {
    const on = routeWebFirst({ kind: "task", needs: ["code_gen"], size: "large", settings: settingsWith({ code_gen: "web-first" }) });
    expect(on.tools).toContain("web_generate_code");
    expect(on.excluded).not.toContain("web_generate_code");
    expect(on.directives.join(" ")).toMatch(/web_generate_code/);
  });

  it("with 'models only' it does NOT (the tool is excluded for the turn)", () => {
    const off = routeWebFirst({ kind: "task", needs: ["code_gen"], size: "large", settings: settingsWith({ code_gen: "models-only" }) });
    expect(off.tools).not.toContain("web_generate_code");
    expect(off.excluded).toContain("web_generate_code");
    expect(off.directives).toEqual([]);
  });

  it("small code edits stay on models; images route web-first by default", () => {
    const s = settingsWith({});
    expect(routeWebFirst({ kind: "task", needs: ["code_gen"], size: "small", settings: s }).excluded).toContain("web_generate_code");
    const img = routeWebFirst({ kind: "task", needs: ["image"], settings: s });
    expect(img.tools).toContain("web_image");
    expect(img.excluded).not.toContain("web_image");
    expect(routeWebFirst({ kind: "task", needs: ["image"], settings: settingsWith({ image: "models-only" }) }).excluded).toContain("web_image");
  });

  it("long text routes to web_consult; routine/power/PC always stays on models", () => {
    const s = settingsWith({});
    const lt = routeWebFirst({ kind: "task", needs: ["long_text"], settings: s });
    expect(lt.tools).toContain("web_consult");
    expect(lt.directives.join(" ")).toMatch(/web_consult/);
    const rt = routeWebFirst({ kind: "routine", needs: ["code_gen", "image", "long_text"], size: "large", settings: s });
    expect(rt.excluded).toContain("web_generate_code");
    expect(rt.excluded).toContain("web_image");
    expect(rt.tools).toEqual([]);
  });

  it("the settings schema carries the shipped defaults", () => {
    const { defaults } = req("settings.cjs");
    expect(defaults().webfirst.classes).toEqual({ code_gen: "web-first", image: "web-first", long_text: "web-first", second_opinion: "models-only" });
  });

  it("toolDefs honours excludeNames — a models-only turn never offers the web tool", () => {
    const { toolDefs } = req("tools.cjs");
    const all = toolDefs({}).map((t) => t.name);
    expect(all).toContain("web_generate_code");
    expect(all).toContain("web_image");
    const filtered = toolDefs({ excludeNames: ["web_generate_code", "web_image"] }).map((t) => t.name);
    expect(filtered).not.toContain("web_generate_code");
    expect(filtered).not.toContain("web_image");
    expect(filtered).toContain("web_consult"); // the stuck-tool stays available
    expect(filtered).toContain("write_file");
  });
});
