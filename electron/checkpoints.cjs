// KetCode V5.5 — project checkpoints (concept ported from Quill's code_checkpoints, the
// user's own project). Before an agent turn that may mutate files, we record a git
// checkpoint of the project; "Undo last task" restores it. Git-only by design: if the
// project is not a repo, checkpoints are unavailable and the UI says so honestly.
const { execFile } = require("node:child_process");
const { readJson, writeJsonAtomic } = require("./util.cjs");

function git(args, cwd) {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, windowsHide: true, timeout: 30000, maxBuffer: 4_000_000 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: String(stdout ?? ""), err: err ? String(stderr ?? err.message) : "" });
    });
  });
}

class Checkpoints {
  constructor(dataDir) {
    this.file = path2(dataDir);
    this.data = readJson(this.file, { bySession: {} });
  }
  persist() { writeJsonAtomic(this.file, this.data); }

  async isRepo(projectDir) {
    const r = await git(["rev-parse", "--is-inside-work-tree"], projectDir);
    return r.ok && r.out.trim() === "true";
  }

  /**
   * Commits every pending change as a checkpoint and remembers the BASE sha for the
   * session. Returns { ok, checkpointed, baseSha, reason } — checkpointed=false when the
   * project is clean or not a repo (undo still works: it resets to baseSha).
   */
  async make(projectDir, sessionId) {
    if (!(await this.isRepo(projectDir))) return { ok: true, checkpointed: false, reason: "not a git repo" };
    const status = await git(["status", "--porcelain"], projectDir);
    if (!status.ok) return { ok: false, reason: status.err.slice(0, 200) };
    const dirty = status.out.trim().length > 0;
    let checkpointed = false;
    if (dirty) {
      await git(["add", "-A"], projectDir);
      const c = await git(["-c", "user.name=Ket", "-c", "user.email=ket@local", "commit", "-m", `ket checkpoint before turn (${new Date().toLocaleString()})`], projectDir);
      checkpointed = c.ok;
    }
    const head = await git(["rev-parse", "HEAD"], projectDir);
    const baseSha = head.ok ? head.out.trim() : null;
    if (baseSha) {
      this.data.bySession[sessionId] = { baseSha, at: Date.now(), projectDir };
      this.prune();
      this.persist();
    }
    return { ok: true, checkpointed, baseSha };
  }

  /** Undo: hard-reset the project to the session's base sha. Tracked files only. */
  async undo(projectDir, sessionId) {
    const rec = this.data.bySession[sessionId];
    if (!rec) return { ok: false, error: "No checkpoint for this task yet." };
    if (!(await this.isRepo(projectDir))) return { ok: false, error: "Project is no longer a git repo." };
    // safety: commit anything pending first so undo is itself reversible via reflog
    const status = await git(["status", "--porcelain"], projectDir);
    if (status.ok && status.out.trim()) {
      await git(["add", "-A"], projectDir);
      await git(["-c", "user.name=Ket", "-c", "user.email=ket@local", "commit", "-m", "ket: state before undo"], projectDir);
    }
    const r = await git(["reset", "--hard", rec.baseSha], projectDir);
    if (!r.ok) return { ok: false, error: r.err.slice(0, 200) };
    delete this.data.bySession[sessionId];
    this.persist();
    return { ok: true, restoredTo: rec.baseSha.slice(0, 8) };
  }

  has(sessionId) { return Boolean(this.data.bySession[sessionId]); }
  prune() {
    const cutoff = Date.now() - 7 * 86400000;
    for (const [k, v] of Object.entries(this.data.bySession)) if ((v.at ?? 0) < cutoff) delete this.data.bySession[k];
  }
}

const path = require("node:path");
const path2 = (dir) => path.join(dir, "checkpoints.json");

module.exports = { Checkpoints };
