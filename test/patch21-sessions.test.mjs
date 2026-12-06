import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const req = createRequire(import.meta.url);
const { SessionStore } = req("../electron/sessions.cjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket21-"));
const mk = () => new SessionStore(tmp());
describe("patch 21 - session summary storage", () => {
  it("S1 a save without a summary keeps the stored one", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    expect(st.setSummary(s.id, "abc", 7)).toBe(true);
    st.save({ id: s.id, title: "t", mode: 0, msgs: [{ r: "u", text: "hi" }] });
    expect(st.get(s.id).summary).toBe("abc");
    expect(st.get(s.id).summaryUpTo).toBe(7);
  });
  it("S2 setSummary on an unknown id returns false and does not throw", () => {
    expect(mk().setSummary("nope", "x", 1)).toBe(false);
  });
  it("S3 a session that never had a summary gets no summary fields", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    st.save({ id: s.id, title: "t", mode: 0, msgs: [{ r: "u", text: "hi" }] });
    expect("summary" in st.get(s.id)).toBe(false);
    expect("summaryUpTo" in st.get(s.id)).toBe(false);
  });
  it("S4 messages and title are saved as before", () => {
    const st = mk();
    const s = st.create({ title: "t" });
    st.save({ id: s.id, title: "new title", mode: 0, msgs: [{ r: "u", text: "a" }, { r: "b", text: "b" }] });
    expect(st.get(s.id).title).toBe("new title");
    expect(st.get(s.id).msgs.length).toBe(2);
  });
  it("S5 the summary and its position survive a restart", () => {
    const dir = tmp();
    const a = new SessionStore(dir);
    const s = a.create({ title: "t" });
    a.setSummary(s.id, "keep me", 9);
    a.flush();
    const b = new SessionStore(dir);
    expect(b.get(s.id).summary).toBe("keep me");
    expect(b.get(s.id).summaryUpTo).toBe(9);
  });
});
