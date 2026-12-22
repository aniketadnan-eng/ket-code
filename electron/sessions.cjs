// KetCode V5 — session store. Sessions are persisted on every change and loaded on start
// (V4 never loaded them back: chats vanished on restart). Delete is instant with a 6 s undo
// window, then the session is purged from disk. No yes/no confirmation dialogs.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic, uid } = require("./util.cjs");
const { chatUrlFromPage } = require("./chaturl.cjs"); // PATCH 22: one ChatGPT chat per Ket session

const UNDO_MS = 6000;
const MAX_MESSAGES = 400;      // per session, oldest trimmed
const MAX_BODY = 400_000;      // per message, characters

function clampMsg(m) {
  if (typeof m.text === "string" && m.text.length > MAX_BODY) m.text = `${m.text.slice(0, MAX_BODY)}\n…[truncated]`;
  return m;
}

class SessionStore {
  constructor(dir, { undoMs = UNDO_MS } = {}) {
    this.file = path.join(dir, "sessions.json");
    this.graceFile = path.join(dir, "sessions-deleted.json");
    this.undoMs = undoMs;
    this.data = this.load();
    this.deleted = readJson(this.graceFile, {});
    this.pending = null;
    this.listeners = new Set();
  }
  load() {
    const d = readJson(this.file, {});
    return d && typeof d === "object" && !Array.isArray(d) ? d : {};
  }
  persist() {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      try { writeJsonAtomic(this.file, this.data); } catch { /* keep in memory */ }
    }, 120);
    if (this.pending.unref) this.pending.unref();
  }
  flush() {
    if (this.pending) { clearTimeout(this.pending); this.pending = null; }
    writeJsonAtomic(this.file, this.data);
    writeJsonAtomic(this.graceFile, this.deleted);
  }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit(kind, session) { for (const fn of this.listeners) { try { fn(kind, session); } catch { /* ignore */ } } }

  create({ mode = 0, title = "New session", projectId = "" } = {}) {
    const now = Date.now();
    const s = { id: uid("s"), title, mode, projectId, createdAt: now, updatedAt: now, msgs: [] };
    this.data[s.id] = s;
    this.persist();
    this.emit("add", s);
    return s;
  }
  list(mode) {
    const all = Object.values(this.data).filter((s) => s && Array.isArray(s.msgs));
    const rows = (mode == null ? all : all.filter((s) => s.mode === mode))
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return rows.map(({ msgs, ...rest }) => rest);
  }
  get(id) { return this.data[id] ?? null; }
  setSummary(id, summary, upTo) { const s = this.data[id]; if (!s) return false; s.summary = String(summary ?? ""); s.summaryUpTo = Math.max(0, Number(upTo) || 0); this.persist(); return true; }
  setChatUrl(id, url) { const s = this.data[id]; const valid = chatUrlFromPage(url); if (!s || !valid) return false; s.chatUrl = valid; this.persist(); return true; }
  save(session) {
    const prev = this.data[session.id];
    const now = Date.now();
    const allowCloudImages = session.allowCloudImages !== undefined ? session.allowCloudImages === true : prev?.allowCloudImages === true;
    // Preserve fields this older writer does not know about (chatUrl, summary, future flags)
    // instead of rebuilding the record from scratch and silently dropping them.
    const s = {
      ...(prev || {}),
      ...session,
      id: session.id,
      mode: session.mode ?? prev?.mode ?? 0,
      title: String(session.title ?? prev?.title ?? "New session").slice(0, 80),
      projectId: session.projectId ?? prev?.projectId ?? "",
      permissionMode: session.permissionMode ?? prev?.permissionMode,
      createdAt: prev?.createdAt ?? now,
      updatedAt: now,
      msgs: (session.msgs ?? prev?.msgs ?? []).slice(-MAX_MESSAGES).map(clampMsg),
    };
    if (allowCloudImages) s.allowCloudImages = true;
    else delete s.allowCloudImages;
    if ((session.summary ?? prev?.summary) != null) {
      s.summary = session.summary ?? prev?.summary;
      s.summaryUpTo = session.summaryUpTo ?? prev?.summaryUpTo ?? 0;
    }
    if ((session.chatUrl ?? prev?.chatUrl) != null) s.chatUrl = session.chatUrl ?? prev?.chatUrl;
    this.data[s.id] = s;
    this.persist();
    this.emit("save", s);
    return s;
  }
  /** Full sessions (including messages) for background growth/analysis. */
  all() { return Object.values(this.data).filter((s) => s && Array.isArray(s.msgs)); }
  /** Moves the session to the grace list; purged from disk after the undo window. */
  delete(id) {
    const s = this.data[id];
    if (!s) return { ok: false };
    delete this.data[id];
    this.deleted[id] = { session: s, purgeAt: Date.now() + this.undoMs };
    this.persist();
    this.emit("delete", s);
    return { ok: true, undoMs: this.undoMs };
  }
  undoDelete(id) {
    const entry = this.deleted[id];
    if (!entry) return null;
    delete this.deleted[id];
    this.data[id] = entry.session;
    this.persist();
    this.emit("add", entry.session);
    return entry.session;
  }
  /** Permanently drops a session from the grace list (the undo window is over). */
  purge(id) {
    if (!this.deleted[id]) return false;
    delete this.deleted[id];
    this.persist();
    return true;
  }
  /** Called on a timer: purges sessions whose undo window has closed. */
  purgeExpired(now = Date.now()) {
    let n = 0;
    for (const [id, e] of Object.entries(this.deleted)) {
      if ((e.purgeAt ?? 0) <= now) { delete this.deleted[id]; n += 1; }
    }
    if (n) this.persist();
    return n;
  }
  search(query) {
    const q = String(query ?? "").trim().toLowerCase();
    if (!q) return this.list();
    return this.list().filter((s) => {
      const full = this.data[s.id];
      return s.title.toLowerCase().includes(q) || (full?.msgs ?? []).some((m) => String(m.text ?? "").toLowerCase().includes(q));
    });
  }
}

module.exports = { SessionStore, UNDO_MS };
