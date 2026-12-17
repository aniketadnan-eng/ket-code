import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const req = createRequire(import.meta.url);
const { SessionStore } = req("../electron/sessions.cjs");

describe("crash-safe session flush", () => {
  it("flush persists a pending save to disk", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ketflush-"));
    const st = new SessionStore(dir);
    const s = st.create({ title: "t" });
    st.save({ id: s.id, title: "t", mode: 0, msgs: [{ r: "u", text: "hi" }] });
    // save is debounced; force it
    st.flush();
    const reloaded = new SessionStore(dir);
    expect(reloaded.get(s.id).msgs[0].text).toBe("hi");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
