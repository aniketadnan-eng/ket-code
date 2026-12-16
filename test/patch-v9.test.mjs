// KetCode 5.14.12 (patch v10) — web consult fixes: real code sent, honest limits, clear errors.
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const src = (f) => fs.readFileSync(path.join(process.cwd(), f), "utf8");
const agent = () => src("electron/agent.cjs");
const webc = () => src("electron/webconsult.cjs");

describe("V10 web consult: the code really reaches the web AI", () => {
  it("agent.cjs has recentCode() and appends it to the fix-advice and escalation prompts", () => {
    const a = agent();
    expect(a).toContain("function recentCode(list, max = 6000)");
    expect(a).toContain('["write_file", "edit_file", "apply_patch"].includes(t.name)');
    expect(a).toContain("const code = recentCode(toolResults)");
    expect((a.match(/recentCode\(toolResults\)/g) ?? []).length).toBe(2);
    expect(a).toContain("The code involved (written this turn):");
    expect(a).toContain("The code written so far this turn:");
  });

  it("code consults get a 24k prompt and a 24k answer budget", () => {
    expect((agent().match(/maxChars: 24000, maxAnswerChars: 24000/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(src("electron/tools.cjs")).toContain("maxChars: 24000, maxAnswerChars: 24000");
  });

  it("a cut prompt or answer says so instead of silently losing text", () => {
    const w = webc();
    expect(w).toContain("prompt cut at ${maxChars} chars");
    expect(w).toContain("answer cut at ${maxAnswerChars} chars");
    expect(w).not.toContain('answer: cleaned.slice(0, maxAnswerChars), service');
  });
});

describe("V10 web consult: honest failures", () => {
  it("an unknown service id is an error, never a silent fallback to the first service", () => {
    const w = webc();
    expect(w).toContain('No web service with id "${serviceId}"');
    expect(w).not.toContain('find((s) => s.id === serviceId) ?? this.data.services[0]');
  });

  it("the clipboard is never left holding the sentinel", () => {
    expect(webc()).toContain("could not read the clipboard, so it cannot be restored");
  });

  it("every listed web service can be logged in from Settings", () => {
    const s = src("src/settings.jsx");
    for (const id of ["gemini", "chatgpt", "copilot", "zai", "deepseek"]) expect(s).toContain(`"${id}"`);
    // the preload already wraps the string: { service } — the handler is correct
    expect(src("electron/preload.cjs")).toContain('login: (service) => ipcRenderer.invoke("webconsult:login", { service })');
    expect(src("electron/main.cjs")).toContain('ipcMain.handle("webconsult:login"');
  });
});

describe("V10 turn bounds", () => {
  it("the step budget and the turn deadline are checked inside both tool loops", () => {
    const a = agent();
    expect((a.match(/if \(Date.now\(\) > deadline\) \{ stopped = true; break; \}/g) ?? []).length).toBe(2);
    expect((a.match(/if \(steps >= maxSteps\) break;/g) ?? []).length).toBe(2);
  });

  it("the task-loop nudge has ONE budget (the 60-nudge duplicate is gone)", () => {
    const a = agent();
    expect(a).not.toContain("maxNudges: 60");
    expect((a.match(/const taskNudge = checkTaskLoopContinuation/g) ?? []).length).toBe(1);
  });
});

describe("V10 settings honesty", () => {
  it("the turn-limit hint names the real bounds and does not claim compaction stops a turn", () => {
    const s = src("src/settings.jsx");
    expect(s).toContain("Compaction only makes the context smaller; it does not stop a turn.");
    expect(s).toContain("the 40 model-call cap");
    expect(s).not.toContain("the loop breakers and context compaction");
    expect(s).not.toContain("Steps, the stall watchdog and the loop breakers");
  });

  it("the minutes box writes once, on blur, and never writes on every key", () => {
    const s = src("src/settings.jsx");
    expect(s).toContain("onBlur={() => {");
    expect(s).toMatch(/value=\{limitMin \?\? msToMinutes/);
    expect(s).not.toMatch(/value=\{msToMinutes\(settings\.pipeline\?\.turnTimeoutMs\)\}/);
  });

  it("the helper hint matches the real default", () => {
    const s = src("src/settings.jsx");
    expect(s).toContain("the saved default is 1");
    expect(s).not.toContain("3 is a good default");
  });
});
