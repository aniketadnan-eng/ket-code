// Nightly self-review: note only. It writes a short suggestion note the user can
// delete, and it NEVER edits app code — even if the web AI sends code blocks back.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-sr-night-"));

function fakeApp(dir) {
  const app = path.join(dir, "app");
  fs.mkdirSync(path.join(app, "electron"), { recursive: true });
  fs.mkdirSync(path.join(app, "src"), { recursive: true });
  fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ name: "ketcode", version: "5.14.4", main: "electron/main.cjs" }), "utf8");
  fs.writeFileSync(path.join(app, "electron", "util.cjs"), "const pad = (n) => String(n).padStart(2, \"0\");\nmodule.exports = { pad };\n", "utf8");
  fs.writeFileSync(path.join(app, "electron", "main.cjs"), "// main\nrequire(\"./util.cjs\");\n", "utf8");
  fs.writeFileSync(path.join(app, "src", "entry.jsx"), "export default 1;\n", "utf8");
  return app;
}

function fakePool(answer) {
  const calls = [];
  return {
    calls,
    async askCode(prompt, opts) {
      calls.push({ prompt, opts });
      return answer;
    },
  };
}

describe("nightly self-review: suggestion note only", () => {
  it("writes a short suggestion note, lists it, and deletes it", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const { SelfReview } = req("selfreview.cjs");
    const sr = new SelfReview({ appPath: app, dataDir: path.join(dir, "data"), now: () => 1700000000000 });
    const pool = fakePool({
      ok: true,
      service: "Z.ai (web)",
      serviceId: "zai",
      answer: "1. Validate the pad argument.\n2. Add one small test for pad(0).\n3. Mention the return value in the comment.",
    });
    const r = await sr.runNightly({ pool });
    expect(r.ok).toBe(true);
    expect(r.note?.text).toContain("Validate the pad argument");
    const notes = sr.notes();
    expect(notes).toHaveLength(1);
    expect(notes[0].text).toContain("Validate the pad argument");
    expect(sr.deleteNote(notes[0].id)).toBe(true);
    expect(sr.notes()).toHaveLength(0);
    expect(sr.deleteNote("missing")).toBe(false);
  });

  it("never edits app code, even when the web AI returns code blocks", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const before = fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8");
    const { SelfReview } = req("selfreview.cjs");
    const sr = new SelfReview({ appPath: app, dataDir: path.join(dir, "data"), now: () => 1700000000000 });
    const pool = fakePool({
      ok: true,
      service: "ChatGPT (web)",
      serviceId: "chatgpt",
      answer: "Suggestion: simplify pad.\n\n```js\n// electron/util.cjs\nconst pad = (n) => String(n).padStart(2, \"0\");\nmodule.exports = { pad }; // changed\n```\n",
    });
    const r = await sr.runNightly({ pool });
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(path.join(app, "electron", "util.cjs"), "utf8")).toBe(before);
    // No review job was created and nothing was applied.
    expect(sr.status().jobs).toHaveLength(0);
    expect(fs.existsSync(path.join(dir, "data", "selfreview", "inbound"))).toBe(false);
    const note = sr.notes()[0];
    expect(note.text).toContain("Suggestion: simplify pad");
    expect(note.id).toBeTruthy();
  });

  it("asks for short suggestions only, not for tweaked files", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const { SelfReview } = req("selfreview.cjs");
    const sr = new SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool({ ok: true, service: "Z.ai (web)", answer: "Looks good. One small suggestion: add a test." });
    await sr.runNightly({ pool });
    const prompt = pool.calls[0].prompt;
    expect(prompt).toMatch(/suggestion/i);
    expect(prompt).toMatch(/do not edit/i);
    expect(prompt).not.toMatch(/TWEAK IT A LITTLE/i);
  });

  it("writes no note when the web AI does not answer", async () => {
    const dir = tmp();
    const app = fakeApp(dir);
    const { SelfReview } = req("selfreview.cjs");
    const sr = new SelfReview({ appPath: app, dataDir: path.join(dir, "data") });
    const pool = fakePool({ ok: false, service: "Z.ai (web)", reason: "needs sign-in" });
    const r = await sr.runNightly({ pool });
    expect(r.ok).toBe(false);
    expect(sr.notes()).toHaveLength(0);
  });
});
