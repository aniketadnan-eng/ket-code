// KetCode V5 — model keystore. The ONE source of truth for models (fix-pack §1): chat uses
// exactly the entry picked in the composer. Keys are encrypted with the OS credential store
// (Electron safeStorage / DPAPI) and are never sent to the renderer in any form.
const fs = require("node:fs");
const path = require("node:path");
const { readJson, writeJsonAtomic, uid } = require("./util.cjs");

const PROTOCOLS = ["openai", "anthropic", "gemini"];
const TYPES = ["single", "manual"];

/** Storage adapter so tests can run without Electron. Prefixes with "mem:" so the
 *  keystore's "plain:" fallback encoding never leaks real plaintext in test output. */
function memorySafe() {
  const map = new Map();
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => {
      const hex = Buffer.from(s, "utf8").toString("hex");
      map.set(hex, s);
      return Buffer.from(`mem:${hex}`, "utf8");
    },
    decryptString: (b) => {
      const t = Buffer.from(b).toString("utf8");
      return t.startsWith("mem:") ? (map.get(t.slice(4)) ?? "") : "";
    },
  };
}

class Keystore {
  constructor(dir, { safe = null } = {}) {
    this.file = path.join(dir, "models.json");
    this.safe = safe;
    this.store = this.load();
    this.migrateLocal();
  }
  load() {
    const s = readJson(this.file, { entries: [] });
    if (!s || !Array.isArray(s.entries)) return { entries: [] };
    return { entries: s.entries };
  }
  /** Migrate legacy entries (no explicit `local`) so qwen stays local and
   *  localhost proxies (FreeLLMAPI) stay cloud, without manual file edits. */
  migrateLocal() {
    let changed = false;
    for (const e of this.store.entries) {
      if (!e || e.local === true || e.local === false) continue;
      const local = isLegacyLocal(e);
      e.local = local ? true : false;
      changed = true;
    }
    if (changed) this.persist();
  }
  persist() { writeJsonAtomic(this.file, this.store); }
  get encryptionAvailable() { return !!this.safe?.isEncryptionAvailable(); }
  encrypt(plain) {
    if (!plain) return "";
    if (!this.encryptionAvailable) return Buffer.from(`plain:${plain}`, "utf8").toString("base64");
    return Buffer.from(this.safe.encryptString(plain)).toString("base64");
  }
  decrypt(enc) {
    if (!enc) return "";
    try {
      const buf = Buffer.from(enc, "base64");
      const text = buf.toString("utf8");
      if (text.startsWith("plain:")) return text.slice(6);
      if (!this.encryptionAvailable) return "";
      return this.safe.decryptString(buf);
    } catch { return ""; }
  }
  /** Entries for the renderer: no key material at all. */
  list() { return this.store.entries.map(({ apiKeyEnc, ...rest }) => rest); }
  get(id) { return this.store.entries.find((e) => e.id === id) ?? null; }
  first() { return this.store.entries[0] ?? null; }
  /** The entry + decrypted key for one provider call. Never log or persist the result. */
  secret(id) {
    const e = this.get(id) ?? this.first();
    if (!e) return null;
    return { ...e, apiKey: this.decrypt(e.apiKeyEnc) };
  }
  save(entry) {
    const id = entry.id || uid("m");
    const prev = this.get(id);
    const record = {
      id,
      name: String(entry.name || "My model").slice(0, 60),
      url: String(entry.url ?? ""),
      protocol: PROTOCOLS.includes(entry.protocol) ? entry.protocol : "openai",
      type: TYPES.includes(entry.type) ? entry.type : "single",
      model: String(entry.model ?? ""),
      // an empty key on edit keeps the stored one
      apiKeyEnc: entry.apiKey ? this.encrypt(String(entry.apiKey)) : (prev?.apiKeyEnc ?? ""),
      toolMode: ["auto", "native", "text"].includes(entry.toolMode) ? entry.toolMode : "auto",
      supportsTools: entry.supportsTools ?? prev?.supportsTools ?? null,
      supportsVision: entry.supportsVision ?? prev?.supportsVision ?? null,
      local: entry.local === true ? true : (entry.local === false ? false : (prev?.local ?? null)),
      costTier: ["unknown", "local", "free", "paid"].includes(entry.costTier) ? entry.costTier : (prev?.costTier ?? "unknown"),
      createdAt: prev?.createdAt ?? Date.now(),
    };
    const i = this.store.entries.findIndex((x) => x.id === id);
    if (i >= 0) this.store.entries[i] = record; else this.store.entries.push(record);
    this.persist();
    return this.list().find((x) => x.id === id);
  }
  patch(id, fields) {
    const e = this.get(id);
    if (!e) return null;
    return this.save({ ...e, ...fields, apiKey: undefined });
  }
  remove(id) {
    this.store.entries = this.store.entries.filter((x) => x.id !== id);
    this.persist();
  }
}

function isLegacyLocal(entry) {
  if (!entry) return false;
  try {
    const raw = String(entry.url || "").trim();
    if (raw) {
      const u = new URL(raw.includes("://") ? raw : `http://${raw}`);
      if (String(u.port) === "8080") return true;
    }
  } catch {}
  const name = String(entry.name || "").toLowerCase();
  if (name === "qwen" || name.includes("qwen")) return true;
  const model = String(entry.model || "").toLowerCase();
  if (model.includes("swift-qwen") || model.includes("qwen4")) return true;
  return false;
}

module.exports = { Keystore, PROTOCOLS, TYPES, memorySafe, isLegacyLocal };
