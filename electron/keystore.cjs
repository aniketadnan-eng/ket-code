// KetCode V5 — model keystore. The ONE source of truth for models (fix-pack §1): chat uses
// exactly the entry picked in the composer. Keys are encrypted with the OS credential store
// (Electron safeStorage / DPAPI) and are never sent to the renderer in any form.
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
  /** Entries for the renderer: no key material at all (including account keys). */
  list() {
    return this.store.entries.map(({ apiKeyEnc, accounts, ...rest }) => {
      const safeAccounts = Array.isArray(accounts)
        ? accounts.map(({ apiKeyEnc: _k, ...a }) => ({ ...a, hasKey: Boolean(_k) }))
        : [];
      return { ...rest, ...(safeAccounts.length ? { accounts: safeAccounts } : {}) };
    });
  }
  get(id) { return this.store.entries.find((e) => e.id === id) ?? null; }
  first() { return this.store.entries[0] ?? null; }
  _accountsOf(e) {
    return Array.isArray(e?.accounts) ? e.accounts : [];
  }
  /** Safe account list for one entry (no keys): the primary key plus any extra accounts. */
  listAccounts(id) {
    const e = this.get(id);
    if (!e) return [];
    const primary = e.apiKeyEnc ? [{ id: "primary", name: "Primary", hasKey: true, primary: true }] : [];
    return [...primary, ...this._accountsOf(e).map(({ apiKeyEnc, ...a }) => ({ ...a, hasKey: Boolean(apiKeyEnc) }))];
  }
  /** Add a second (third, ...) API key/account to an existing model entry. */
  addAccount(id, { name = "", apiKey = "" } = {}) {
    const e = this.get(id);
    if (!e) return { ok: false, error: "Model not found" };
    const key = String(apiKey ?? "").trim();
    if (!key) return { ok: false, error: "API key is required" };
    if (!Array.isArray(e.accounts)) e.accounts = [];
    const account = {
      id: uid("acct"),
      name: String(name || `Account ${e.accounts.length + 1}`).slice(0, 60),
      apiKeyEnc: this.encrypt(key),
      addedAt: Date.now(),
    };
    e.accounts.push(account);
    // Keep the primary key active when it exists; only a keyless entry adopts the new account.
    if (!e.activeAccount && !e.apiKeyEnc) e.activeAccount = account.id;
    this.persist();
    return { ok: true, account: { id: account.id, name: account.name, hasKey: true }, accounts: this.listAccounts(id) };
  }
  removeAccount(id, accountId) {
    const e = this.get(id);
    if (!e) return { ok: false, error: "Model not found" };
    if (accountId === "primary") {
      e.apiKeyEnc = "";
      if (!e.activeAccount || e.activeAccount === "primary") e.activeAccount = e.accounts?.[0]?.id ?? "";
      this.persist();
      return { ok: true, accounts: this.listAccounts(id) };
    }
    const before = this._accountsOf(e).length;
    e.accounts = this._accountsOf(e).filter((a) => a.id !== accountId);
    if (e.activeAccount === accountId) e.activeAccount = e.apiKeyEnc ? "primary" : (e.accounts[0]?.id ?? "");
    this.persist();
    return { ok: e.accounts.length !== before, accounts: this.listAccounts(id) };
  }
  selectAccount(id, accountId) {
    const e = this.get(id);
    if (!e) return { ok: false, error: "Model not found" };
    if (accountId && accountId !== "primary" && !this._accountsOf(e).some((a) => a.id === accountId)) {
      return { ok: false, error: "Account not found" };
    }
    e.activeAccount = String(accountId || "");
    this.persist();
    return { ok: true, activeAccount: e.activeAccount, accounts: this.listAccounts(id) };
  }
  /** The entry + decrypted key for one provider call. Never log or persist the result.
   *  With no id, the first saved entry is the default. With an id that does not exist the
   *  result is null — silently answering from a different (wrong, possibly paid) model is
   *  worse than a "No model configured" error, and callers all handle null. */
  secret(id) {
    const want = String(id ?? "").trim();
    const e = want ? this.get(want) : this.first();
    if (!e) return null;
    const { apiKeyEnc, accounts: rawAccounts, ...rest } = e;
    const primaryKey = this.decrypt(apiKeyEnc);
    const accounts = [
      ...(primaryKey ? [{ id: "primary", name: "Primary", apiKey: primaryKey }] : []),
      ...this._accountsOf(e)
        .map((a) => ({ id: a.id, name: a.name, apiKey: this.decrypt(a.apiKeyEnc) }))
        .filter((a) => a.apiKey),
    ];
    const active = e.activeAccount ? accounts.find((a) => a.id === e.activeAccount) : accounts[0];
    return {
      ...rest,
      apiKey: active?.apiKey || primaryKey,
      accountId: active?.id || "",
      accounts,
    };
  }
  save(entry) {
    const id = entry.id || uid("m");
    const prev = this.get(id);
    // Preserve encrypted account keys across edits; accept a plaintext apiKey on add.
    const incoming = Array.isArray(entry.accounts) && entry.accounts.length ? entry.accounts : null;
    const accounts = (incoming ?? this._accountsOf(prev)).map((a) => {
      if (!a || typeof a !== "object") return null;
      const prevAcct = this._accountsOf(prev).find((p) => p.id === a.id);
      const enc = a.apiKey ? this.encrypt(String(a.apiKey)) : (a.apiKeyEnc ?? prevAcct?.apiKeyEnc ?? "");
      return {
        id: a.id || uid("acct"),
        name: String(a.name || prevAcct?.name || "Account").slice(0, 60),
        apiKeyEnc: enc,
        addedAt: a.addedAt || prevAcct?.addedAt || Date.now(),
      };
    }).filter(Boolean);
    const record = {
      id,
      name: String(entry.name || "My model").slice(0, 60),
      url: String(entry.url ?? ""),
      protocol: PROTOCOLS.includes(entry.protocol) ? entry.protocol : "openai",
      type: TYPES.includes(entry.type) ? entry.type : "single",
      model: String(entry.model ?? ""),
      // an empty key on edit keeps the stored one
      apiKeyEnc: entry.apiKey ? this.encrypt(String(entry.apiKey)) : (prev?.apiKeyEnc ?? ""),
      accounts,
      activeAccount: entry.activeAccount ?? prev?.activeAccount ?? accounts[0]?.id ?? "",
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
