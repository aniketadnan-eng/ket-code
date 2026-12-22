// Phase 5: session saves keep fields they do not own, and repeated fixes become skills.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const appRoot = path.join(__dirname, "..");
const req = (m) => require(path.join(appRoot, "electron", m));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-growth-"));

function toolSession(id, text) {
  return {
    id,
    title: text,
    msgs: [
      { r: "u", text },
      {
        r: "b",
        text: "done",
        tools: [
          { name: "read_file", state: "done", result: { ok: true } },
          { name: "edit_file", state: "done", result: { ok: true } },
          { name: "run_command", state: "done", result: { ok: true, exitCode: 0 } },
        ],
      },
    ],
  };
}

describe("session save preserves fields it does not own", () => {
  it("keeps chatUrl, summary, permissionMode and custom flags on a partial save", () => {
    const { SessionStore } = req("sessions.cjs");
    const st = new SessionStore(tmp());
    const s = st.create({ title: "t" });
    st.setChatUrl(s.id, "https://chatgpt.com/c/abc12345");
    st.setSummary(s.id, "short summary", 4);
    st.save({ id: s.id, permissionMode: "auto", pinned: true });
    st.save({ id: s.id, title: "renamed" });
    const got = st.get(s.id);
    expect(got.chatUrl).toBe("https://chatgpt.com/c/abc12345");
    expect(got.summary).toBe("short summary");
    expect(got.summaryUpTo).toBe(4);
    expect(got.permissionMode).toBe("auto");
    expect(got.pinned).toBe(true);
    expect(got.title).toBe("renamed");
  });
});

describe("growth promotes repeated fixes", () => {
  it("writes one SKILL.md after 3 similar successful chats and never repeats it", () => {
    const { maybePromoteSkills } = req("engine/growth.cjs");
    const home = tmp();
    const project = tmp();
    const sessions = [
      toolSession("s1", "fix the login redirect loop"),
      toolSession("s2", "fix login redirect loop in auth"),
      toolSession("s3", "fix the login redirect loop again"),
    ];
    const first = maybePromoteSkills({ sessions, homeDir: home, projectDir: project, minSessions: 3 });
    expect(first.promoted).toHaveLength(1);
    const name = first.promoted[0].name;
    const file = path.join(project, ".ketcode", "skills", name, "SKILL.md");
    expect(fs.existsSync(file)).toBe(true);
    const body = fs.readFileSync(file, "utf8");
    expect(body).toMatch(/^---\nname: /);
    expect(body).toContain("read_file");
    expect(body).toContain("run_command");

    const again = maybePromoteSkills({ sessions, homeDir: home, projectDir: project, minSessions: 3 });
    expect(again.promoted).toHaveLength(0);
    expect(again.skipped.some((s) => /already promoted/i.test(s.reason))).toBe(true);
  });

  it("does not promote two chats or a single tool step", () => {
    const { maybePromoteSkills } = req("engine/growth.cjs");
    const home = tmp();
    const project = tmp();
    const two = [toolSession("s1", "fix the login redirect loop"), toolSession("s2", "fix login redirect loop")];
    expect(maybePromoteSkills({ sessions: two, homeDir: home, projectDir: project, minSessions: 3 }).promoted).toHaveLength(0);
    const oneStep = ["s1", "s2", "s3"].map((id) => ({
      id,
      msgs: [{ r: "u", text: "fix the login redirect loop" }, { r: "b", tools: [{ name: "read_file", state: "done", result: { ok: true } }] }],
    }));
    expect(maybePromoteSkills({ sessions: oneStep, homeDir: home, projectDir: project, minSessions: 3 }).promoted).toHaveLength(0);
  });
});
