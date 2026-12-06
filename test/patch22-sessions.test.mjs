// KetCode PATCH 22 - SessionStore.setChatUrl: one ChatGPT chat per Ket session.
// Behavior tests of the real SessionStore class (no Electron needed).
import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const req = createRequire(import.meta.url);
const { SessionStore } = req("../electron/sessions.cjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket22-"));
const mk = () => new SessionStore(tmp());

describe("patch 22 - session chatUrl storage", () => {
  it("B1 setChatUrl stores a valid /c/<id> url", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    expect(st.setChatUrl(s.id, "https://chatgpt.com/c/abc12345")).toBe(true);
    expect(st.get(s.id).chatUrl).toBe("https://chatgpt.com/c/abc12345");
  });

  it("B2 setChatUrl ignores invalid urls", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    expect(st.setChatUrl(s.id, "https://chatgpt.com/")).toBe(false);
    expect(st.setChatUrl(s.id, "not a url")).toBe(false);
    expect(st.setChatUrl(s.id, "")).toBe(false);
    expect("chatUrl" in st.get(s.id)).toBe(false);
    // a valid one after invalid ones still stores
    expect(st.setChatUrl(s.id, "https://chatgpt.com/c/abc12345")).toBe(true);
    expect(st.get(s.id).chatUrl).toBe("https://chatgpt.com/c/abc12345");
  });

  it("B3 save() without chatUrl keeps the stored chatUrl (same pattern as summary)", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    st.setChatUrl(s.id, "https://chatgpt.com/c/abc12345");
    st.save({ id: s.id, title: "t", mode: 0, msgs: [{ r: "u", text: "hi" }] });
    expect(st.get(s.id).chatUrl).toBe("https://chatgpt.com/c/abc12345");
  });

  it("B4 a session that never had a chatUrl gets NO chatUrl field", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    st.save({ id: s.id, title: "t", mode: 0, msgs: [{ r: "u", text: "hi" }] });
    expect("chatUrl" in st.get(s.id)).toBe(false);
  });

  it("B5 setChatUrl on an unknown id returns false and does not throw", () => {
    expect(mk().setChatUrl("nope", "https://chatgpt.com/c/abc12345")).toBe(false);
  });

  it("B6 the chatUrl survives a restart", () => {
    const dir = tmp();
    const a = new SessionStore(dir);
    const s = a.create({ title: "t" });
    a.setChatUrl(s.id, "https://chatgpt.com/c/abc12345");
    a.flush();
    const b = new SessionStore(dir);
    expect(b.get(s.id).chatUrl).toBe("https://chatgpt.com/c/abc12345");
  });
});
