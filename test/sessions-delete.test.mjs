import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const req = createRequire(import.meta.url);
const { SessionStore } = req("../electron/sessions.cjs");

describe("sessions: a deleted session stays deleted", () => {
  it("delete then purge removes it for good (undo no longer restores it)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sess-"));
    const st = new SessionStore(dir, { undoMs: 50 });
    const s = st.create({ mode: 0, title: "t" });
    st.delete(s.id);
    expect(st.list(0).some((x) => x.id === s.id)).toBe(false);
    expect(st.purge(s.id)).toBe(true);
    expect(st.undoDelete(s.id)).toBe(null);
    expect(st.list(0).some((x) => x.id === s.id)).toBe(false);
  });
  it("undo inside the window restores it, and a later purge does not delete it again", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ket-sess-"));
    const st = new SessionStore(dir, { undoMs: 5000 });
    const s = st.create({ mode: 0, title: "keep" });
    st.delete(s.id);
    expect(st.undoDelete(s.id)?.id).toBe(s.id);
    expect(st.purge(s.id)).toBe(false);
    expect(st.list(0).some((x) => x.id === s.id)).toBe(true);
  });
});
