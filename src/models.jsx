// KetCode V5 — model dialog (simple 4 fields + Advanced) and the grouped Models settings page.
import React, { useEffect, useState } from "react";

// Presets fill name + URL + the two classifications KetCode routes on. PolyStrata serves Qwen4 on
// 127.0.0.1:8080 (the local engine); OmniRoute on :20128 is a proxy ON this machine that forwards
// to other providers, so it is "cloud" — otherwise it would be sent llama.cpp-only options and be
// treated as private when it is not.
// [chip label, model name, url, runsOn, costTier]
const PRESETS = [
  ["Local Qwen4 (PolyStrata)", "Local Qwen4", "http://127.0.0.1:8080/v1", "local", "local"],
  ["OmniRoute (local proxy)", "OmniRoute", "http://127.0.0.1:20128/v1", "cloud", "free"],
  ["NanoGPT", "NanoGPT", "https://nano-gpt.com/api/v1/chat/completions", "cloud", "free"],
  ["Custom", "", "", "auto", "unknown"],
];
const ROLES = [
  ["chat", "Chat (final reply)"], ["decider", "Decider"], ["instructor", "Instructor"],
  ["search", "Search"], ["coder", "Coder"], ["image", "Image"],
];

// Engine v2 task tiers: one saved model per job.
const TIER_DEFS = [
  ["chat", "Chat", "Answers you in plain talk. Tools are still available if you ask for work.", "Reply"],
  ["planner", "Planner", "Reasons and writes the plan for big tasks and Plan mode. Use a big-context free model (e.g. Gemini).", "Plan"],
  ["coder", "Coder / Subagent", "Reads, writes and runs tools. Parallel helpers use it too.", "Build"],
  ["local", "Local core", "The model on your own machine (usually Qwen4-35B on port 8080). Also does intent, summaries and diff review: fast, private, never rate-limited.", "Local"],
  ["verifier", "Verifier", "A DIFFERENT free cloud model that independently reviews the executed work and flags bugs. Use a model other than the Planner for best results.", "Verify"],
];

export function ModelDialog({ edit, onClose, onSaved }) {
  const [name, setName] = useState(edit?.name ?? "");
  const [url, setUrl] = useState(edit?.url ?? "");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(edit?.model ?? "");
  const [type, setType] = useState(edit?.type === "manual" ? "Manual (per role)" : "Single API");
  const [protocol, setProtocol] = useState(edit?.protocol ?? "openai");
  const [vision, setVision] = useState(edit?.supportsVision === true);
  // "auto" = let KetCode classify (explicit port / qwen name on a local host).
  const [localMode, setLocalMode] = useState(edit?.local === true ? "local" : edit?.local === false ? "cloud" : "auto");
  const [costTier, setCostTier] = useState(edit?.costTier ?? "unknown");
  const [showKey, setShowKey] = useState(false);
  const [st, setSt] = useState({ cls: "", text: "" });
  const [mlist, setMlist] = useState([]);
  const [chip, setChip] = useState(-1);

  function applyPreset(i) {
    const p = PRESETS[i];
    setChip(i);
    setName(p[1]);
    setUrl(p[2]);
    if (p[3]) setLocalMode(p[3]);
    if (p[4]) setCostTier(p[4]);
  }
  function addPath() {
    let u = url.replace(/\/+$/, "");
    if (!/chat\/completions$/.test(u)) u += (/\/v1$/.test(u) ? "" : "/v1") + "/chat/completions";
    setUrl(u);
  }
  async function fetchModels() {
    if (!url) { setSt({ cls: "bad", text: "Enter a URL first." }); return; }
    setSt({ cls: "", text: "Fetching…" });
    try {
      const r = await window.ketcode.models.fetchList({ url, protocol, apiKey: key });
      setMlist(r.models);
      setSt({ cls: "ok", text: `${r.models.length} models found` });
    } catch (e) { setSt({ cls: "bad", text: `Fetch failed: ${e.message}` }); }
  }
  async function test() {
    setSt({ cls: "", text: "Testing…" });
    try {
      const r = await window.ketcode.models.test({ url, protocol, apiKey: key, model });
      if (r.ok) setSt({ cls: "ok", text: `Reply: ${r.reply.slice(0, 80)}` });
      else setSt({ cls: "bad", text: r.error || "Test failed" });
    } catch (e) { setSt({ cls: "bad", text: e.message }); }
  }
  async function save() {
    if (!url) { setSt({ cls: "bad", text: "URL is required." }); return; }
    try {
      await window.ketcode.models.save({ id: edit?.id ?? "", name: name || "My model", url, protocol, type: type === "Manual (per role)" ? "manual" : "single", apiKey: key, model, costTier, supportsVision: vision, local: localMode === "auto" ? null : localMode === "local" });
      onSaved();
      onClose();
    } catch (e) { setSt({ cls: "bad", text: e.message }); }
  }

  return (
    <div className="scrim on" id="scrim">
      <div className="modal">
        <h2>{edit ? "Edit model" : "Add a model"}</h2>
        <div className="hint">Name it, paste the URL and key, pick a model.</div>
        <div className="mbody">
          <div className="chips" id="chips">
            {PRESETS.map((p, i) => (
              <button key={p[0]} className={`chip${chip === i ? " on" : ""}`} onClick={() => applyPreset(i)}>{p[0]}</button>
            ))}
          </div>
          <div className="f"><label>Name</label><input id="f-name" placeholder="My model" value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div className="f"><label>URL <a onClick={addPath}>Add /chat/completions</a></label><input id="f-url" placeholder="https://…/v1/chat/completions" value={url} onChange={(e) => setUrl(e.target.value)} /></div>
          <div className="f"><label>API key <a onClick={() => setShowKey(!showKey)}>{showKey ? "Hide" : "Show"}</a></label><input id="f-key" type={showKey ? "text" : "password"} placeholder={edit ? "unchanged unless you type a new key" : "stored encrypted on this PC"} value={key} onChange={(e) => setKey(e.target.value)} /></div>
          <div className="f"><label>Model <a onClick={fetchModels}>Fetch models</a></label>
            <div className="mrow">
              <input id="f-model" list="mlist" placeholder="model id" value={model} onChange={(e) => setModel(e.target.value)} />
              <datalist id="mlist">{mlist.map((mm) => <option key={mm} value={mm} />)}</datalist>
            </div>
          </div>
          <div className="f"><label>Cost classification</label>
            <select value={costTier} onChange={(e) => setCostTier(e.target.value)}>
              <option value="unknown">Unknown</option>
              <option value="local">Local inference — no cloud billing</option>
              <option value="free">Free-tier cloud model</option>
              <option value="paid">Paid</option>
            </select>
            <div className="hint">Only mark Free tier if this exact API/model is genuinely free and has no billable fallback. A local proxy like OmniRoute may still route to paid models.</div>
          </div>
          <details>
            <summary>Advanced</summary>
            <div className="f" style={{ marginTop: 10 }}><label>Type</label>
              <select id="f-type" value={type} onChange={(e) => setType(e.target.value)}>
                <option>Single API</option><option>Manual (per role)</option>
              </select>
            </div>
            <div className="f"><label>Protocol</label>
              <select value={protocol} onChange={(e) => setProtocol(e.target.value)}>
                <option>openai</option><option>anthropic</option><option>gemini</option>
              </select>
            </div>
            <div className="f"><label>Vision</label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 13 }}>
                <input type="checkbox" checked={vision} onChange={(e) => setVision(e.target.checked)} />
                Can read images (vision)
              </label>
              <div className="hint">Turn on only for a vision model (Qwen-VL, Gemini, GPT-4o…). The Local core is assumed to read images unless you turn this off; a CLOUD model only ever gets an image when it is marked here AND the chat allows cloud images.</div>
            </div>
            <div className="f"><label>Runs on</label>
              <select value={localMode} onChange={(e) => setLocalMode(e.target.value)}>
                <option value="auto">Auto-detect</option>
                <option value="local">My machine (local model)</option>
                <option value="cloud">Cloud / proxy (even if the URL is localhost)</option>
              </select>
              <div className="hint">Auto-detect calls an entry local when it serves the local port :8080, or has a qwen model name on a localhost/LAN address. A local proxy that forwards to paid models (OmniRoute :20128) should be Cloud: it must not receive llama.cpp-only options, and it is not private. This is the single switch behind the Local / Cloud badge in the list.</div>
            </div>
          </details>
        </div>
        <div className="dlg-foot">
          <span className={`status${st.cls ? ` ${st.cls}` : ""}`} id="st">{st.text}</span>
          <button className="btn" id="test" onClick={test}>Test</button>
          <button className="btn" id="cancel" onClick={onClose}>Cancel</button>
          <button className="btn primary" id="save" onClick={save}>Save</button>
        </div>
      </div>
    </div>
  );
}

function Switch({ on, onChange }) {
  return <button className={`switch${on ? " on" : ""}`} onClick={() => onChange(!on)}><i /></button>;
}

/** Claude multi-account: extra API keys for one saved model; 429 auto-switches keys. */
function AccountPanel({ model, toast }) {
  const [list, setList] = useState(Array.isArray(model.accounts) ? model.accounts : []);
  const [name, setName] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const refresh = async () => {
    try { setList(await window.ketcode.models.accountsList(model.id)); } catch { /* list is best-effort */ }
  };
  useEffect(() => { refresh(); }, [model.id]);
  async function add() {
    if (!key.trim()) { toast("Paste an API key for the extra account"); return; }
    setBusy(true);
    try {
      const r = await window.ketcode.models.accountAdd({ id: model.id, name: name.trim(), apiKey: key.trim() });
      if (r?.ok) { setList(r.accounts ?? []); setName(""); setKey(""); toast("Account key added"); }
      else toast(r?.error || "Could not add the key");
    } catch (e) { toast(e.message); }
    setBusy(false);
  }
  async function removeAccount(accountId) {
    const r = await window.ketcode.models.accountRemove({ id: model.id, accountId });
    setList(r?.accounts ?? []);
  }
  async function select(accountId) {
    const r = await window.ketcode.models.accountSelect({ id: model.id, accountId });
    if (r?.ok) setList(r.accounts ?? []);
  }
  return (
    <div className="acct-panel">
      <div className="acct-head">Extra account keys <span>a 429 on one key switches to the next automatically</span></div>
      {list.length ? (
        <div className="acct-list">
          {list.map((a) => (
            <div key={a.id} className={`acct-row${model.activeAccount === a.id ? " on" : ""}`}>
              <button className="acct-pick" title="Use this key first" onClick={() => select(a.id)}>{model.activeAccount === a.id ? "*" : "o"}</button>
              <span className="acct-name">{a.name || "Account"}</span>
              <span className="acct-key">{a.hasKey ? "key saved" : "no key"}</span>
              <button className="btn btn-sm2" onClick={() => removeAccount(a.id)}>Remove</button>
            </div>
          ))}
        </div>
      ) : <div className="acct-empty">No extra keys yet. The primary key above is used until one is added.</div>}
      <div className="acct-add">
        <input placeholder="Label (e.g. Claude work)" value={name} onChange={(e) => setName(e.target.value)} />
        <input placeholder="API key" type="password" value={key} onChange={(e) => setKey(e.target.value)} />
        <button className="btn" disabled={busy} onClick={add}>Add key</button>
      </div>
    </div>
  );
}

export function ModelsPage({ models, onModels, toast }) {
  const [settings, setSettings] = useState(null);
  const [dialog, setDialog] = useState(null); // {edit}
  const [roleDefs, setRoleDefs] = useState(() => ["free:decider", "free:chat", "free:instructor", "free:coder", "free:search"].map((name) => ({ name, model: "" })));   // [{name, model}]
  const [roleSource, setRoleSource] = useState(""); // source entry id (URL + key cloned)
  const [routeMsg, setRouteMsg] = useState("");
  const [acctOpen, setAcctOpen] = useState("");
  useEffect(() => { window.ketcode.settings.get().then(setSettings); }, []);

  async function move(id, dir) {
    if (!settings) return;
    const order = (settings.models.fallbackOrder ?? []).slice();
    const i = order.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) {
      order.push(id);
    } else {
      [order[i], order[j]] = [order[j], order[i]];
    }
    const next = { ...settings, models: { ...settings.models, fallbackOrder: order } };
    setSettings(next);
    await window.ketcode.settings.set({ models: { fallbackOrder: order } });
  }
  async function remove(id) {
    if (!settings) return;
    await window.ketcode.models.delete(id);
    const fallbackOrder = (settings.models.fallbackOrder ?? []).filter((modelId) => modelId !== id);
    const roles = Object.fromEntries(Object.entries(settings.pipeline.roles ?? {}).filter(([, modelId]) => modelId !== id));
    const next = await window.ketcode.settings.set({ models: { fallbackOrder }, pipeline: { roles } });
    setSettings(next ?? { ...settings, models: { ...settings.models, fallbackOrder }, pipeline: { ...settings.pipeline, roles } });
    await onModels();
    toast("Model deleted");
  }
  async function setRole(role, id) {
    const roles = { ...(settings.pipeline.roles ?? {}), [role]: id };
    const next = await window.ketcode.settings.set({ pipeline: { roles } });
    setSettings(next ?? { ...settings, pipeline: { ...settings.pipeline, roles } });
  }
  async function patchSettings(patch) {
    const next = await window.ketcode.settings.set(patch);
    setSettings(next ?? (await window.ketcode.settings.get()));
  }

  if (!settings) return null;
  const fallback = settings.models.fallbackOrder ?? [];

  async function applyRouting() {
    const byName = new Map(models.map((m) => [m.name, m]));
    const roles = { ...(settings.pipeline.roles ?? {}) };
    const applied = [];
    for (const [name, role] of [["free:decider", "decider"], ["free:chat", "chat"], ["free:instructor", "instructor"], ["free:coder", "coder"], ["free:search", "search"]]) {
      const m = byName.get(name);
      if (m) { roles[role] = m.id; applied.push(`${role} → ${m.name}`); }
    }
    if (!applied.length) {
      const regexPairs = [
        ["decider", /3\.1 flash lite/i], ["chat", /3\.6 flash/i], ["instructor", /3 flash preview/i],
        ["coder", /north mini code/i], ["search", /3\.5 flash lite/i],
      ];
      for (const [role, re] of regexPairs) {
        const m = models.find((x) => re.test(x.name));
        if (m) { roles[role] = m.id; applied.push(`${role} → ${m.name}`); }
      }
    }
    if (!applied.length) {
      setRouteMsg("No saved entry matches. Create the free:decider … free:search entries below (they copy the URL + key from one of your existing entries), then apply again.");
      return;
    }
    await window.ketcode.settings.set({ pipeline: { roles, swarm: true } });
    setSettings(await window.ketcode.settings.get());
    setRouteMsg("Applied: " + applied.join(" · ") + " — Swarm on");
    toast?.("Routing applied — Swarm on");
  }

  async function setupRoles() {
    if (!roleSource) { setRouteMsg("Pick which of your entries to copy the URL + key from (e.g. FreeLLMAPI)."); return; }
    const r = await window.ketcode.models.setupRoles({ sourceId: roleSource, defs: roleDefs });
    if (!r.ok) { setRouteMsg(r.error); return; }
    await applyRouting();
    onModels();
    setRouteMsg("Created/updated: " + r.touched.join(" · ") + " — roles set, Swarm on.");
  }
  const ordered = [...models].sort((a, b) => {
    const ia = fallback.indexOf(a.id), ib = fallback.indexOf(b.id);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
  });
  const roleLabel = (role, id) => {
    if (!id) return role === "chat" ? "same as composer pick" : role === "planner" ? "off (no planner)" : role === "verifier" ? "off (no verifier)" : role === "coder" ? "same as Chat" : "auto (Local badge, else port 8080)";
    return (models.find((m) => m.id === id) || { name: "(missing model)" }).name;
  };

  return (
    <>
      <div className="card set-lead">
        <div className="card-head">
          <div>
            <h3>Role models</h3>
            <p className="card-sub">Pick one saved model for each job. Chat answers you. Planner plans. Coder runs tools and helpers. Local (your Qwen4) does the coding. Verifier is a different free model that independently checks the work.</p>
          </div>
        </div>
        <div className="role-grid">
          {TIER_DEFS.map(([role, label, hint, tag]) => (
            <div className={`role-card${settings.pipeline.roles?.[role] ? " set" : ""}`} key={role}>
              <div className="role-top">
                <span className="role-name">{label}</span>
                <span className="role-tag">{tag}</span>
              </div>
              <select value={settings.pipeline.roles?.[role] ?? ""} onChange={(e) => setRole(role, e.target.value)}>
                <option value="">{roleLabel(role, "")}</option>
                {models.map((m) => <option key={m.id} value={m.id}>{m.name}{m.model ? ` — ${m.model}` : ""}</option>)}
              </select>
              <div className="role-hint">{hint}</div>
            </div>
          ))}
        </div>
        <div className="setrow" style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--line-soft)" }}>
          <div>
            <div className="lbl">Local + Cloud strategy</div>
            <div className="hint2">Auto: chat on Local, tool work on Cloud, Local takes over if Cloud fails. Cloud-first: Cloud does everything. Local-first: Local does everything, Cloud is the fallback.</div>
          </div>
          <select
            aria-label="Local + Cloud strategy"
            value={settings.pipeline.strategy || "auto"}
            onChange={(e) => {
              const v = e.target.value;
              setSettings({ ...settings, pipeline: { ...settings.pipeline, strategy: v } });
              window.ketcode.settings.set({ pipeline: { strategy: v } });
            }}
          >
            <option value="auto">Auto (recommended)</option>
            <option value="cloud-first">Cloud-first</option>
            <option value="local-first">Local-first</option>
          </select>
        </div>
        <div className="setrow">
          <div><div className="lbl">Pipeline rounds</div><div className="hint2">Tool rounds per message (default 3)</div></div>
          <input type="number" min={1} max={10} value={settings.pipeline.rounds} onChange={(e) => setSettings({ ...settings, pipeline: { ...settings.pipeline, rounds: Number(e.target.value) } })} onBlur={(e) => window.ketcode.settings.set({ pipeline: { rounds: Number(e.target.value) } })} />
        </div>
        <details className="adv">
          <summary>Legacy roles (old engine)</summary>
          <div className="meta" style={{ margin: "8px 0 10px" }}>Used only by the old built-in engine when a model's Type is “Manual (per role)”. Leave on “same as Chat” if unsure.</div>
          <div className="roles">
            {ROLES.map(([role, label]) => (
              <div className="f" key={role}>
                <label>{label}</label>
                <select value={settings.pipeline.roles?.[role] ?? ""} onChange={(e) => setRole(role, e.target.value)}>
                  <option value="">same as Chat</option>
                  {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
              </div>
            ))}
          </div>
        </details>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <h3>Saved models</h3>
            <p className="card-sub">Order = fallback. If one is rate-limited or down, Ket tries the next before showing an error.</p>
          </div>
          <button className="btn primary" onClick={() => setDialog({ edit: null })}>+ New model</button>
        </div>
        <div className="mlist">
          {ordered.length === 0 ? <div className="empty">No models yet. Add one — a local router or any OpenAI-compatible URL.</div> : ordered.map((m) => (
            <div key={m.id}><div className="mrow2" draggable onDragStart={(e) => e.dataTransfer.setData("text/plain", m.id)}
              onDragOver={(e) => e.preventDefault()}
              onDrop={async (e) => {
                e.preventDefault();
                const src = e.dataTransfer.getData("text/plain");
                if (src && src !== m.id) {
                  await reorder(settings, src, m.id);
                  const next = await window.ketcode.settings.get();
                  setSettings(next);
                }
              }}>
              <span className="dragbtn" title="Drag to reorder the fallback list">⠿</span>
              <span className="nm">{m.name}</span>
              <span className={`mkind ${m.local ? "local" : "cloud"}`}>{m.local ? "Local" : "Cloud"}</span>
              {m.supportsVision === true ? <span className="mkind local" title="This model can read images">Vision</span> : null}
              <span className="url">{m.url}{m.model ? ` · ${m.model}` : ""} · {m.protocol}</span>
              <div className="mrow-actions">
                <button className="btn btn-sm2" onClick={() => move(m.id, -1)} title="Earlier in fallback">↑</button>
                <button className="btn btn-sm2" onClick={() => move(m.id, 1)} title="Later in fallback">↓</button>
                <button className="btn btn-sm2" onClick={() => setAcctOpen((v) => v === m.id ? "" : m.id)}>{acctOpen === m.id ? "Hide keys" : `Keys${(m.accounts ?? []).length ? ` (${(m.accounts ?? []).length})` : ""}`}</button>
                <button className="btn btn-sm2" onClick={() => setDialog({ edit: m })}>Edit</button>
                <button className="danger-btn btn-sm2" onClick={() => remove(m.id)}>Delete</button>
              </div>
            </div>
            {acctOpen === m.id ? <AccountPanel model={m} toast={toast} /> : null}
            </div>
          ))}
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <div>
            <h3>Limits & routing</h3>
            <p className="card-sub">Keep usage under control and choose how helpers split tasks.</p>
          </div>
        </div>
        <div className="setrow">
          <div><div className="lbl">Daily cap per model</div><div className="hint2">Requests per model per day; 0 = unlimited. A capped model is skipped automatically.</div></div>
          <input type="number" min={0} max={100000} value={settings.models.dailyCap ?? 0}
            onChange={(e) => setSettings({ ...settings, models: { ...settings.models, dailyCap: Number(e.target.value) } })}
            onBlur={(e) => window.ketcode.settings.set({ models: { dailyCap: Number(e.target.value) } })} />
        </div>
        <div className="setrow">
          <div><div className="lbl">Swarm mode</div><div className="hint2">Split tasks across worker models in parallel (tasks only).</div></div>
          <Switch on={settings.pipeline.swarm === true} onChange={(v) => { setSettings({ ...settings, pipeline: { ...settings.pipeline, swarm: v } }); window.ketcode.settings.set({ pipeline: { swarm: v } }); }} />
        </div>
        <details className="adv">
          <summary>Free-router presets (legacy: free:decider … free:search)</summary>
          <div className="meta" style={{ margin: "8px 0" }}>
            One entry per legacy role, all pointing at your router (FreeLLMAPI / NanoGPT), each with a different model id.
            <b> Decider</b> = tiny + fast · <b>Chat</b> = best quality · <b>Instructor</b> = plans · <b>Coder</b> = code · <b>Search</b> = lookups.
          </div>
          <div className="setrow">
            <div><div className="lbl">Copy URL + key from</div><div className="hint2">your existing router entry</div></div>
            <select value={roleSource} onChange={(e) => setRoleSource(e.target.value)} style={{ width: 200 }}>
              <option value="">— pick source —</option>
              {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
            </select>
          </div>
          {roleDefs && roleDefs.map((d, i) => (
            <div key={d.name} className="setrow" style={{ alignItems: "flex-start" }}>
              <div style={{ flex: 1 }}>
                <div className="lbl mono" style={{ color: "var(--teal)" }}>{d.name}</div>
              </div>
              <input type="text" value={d.model} onChange={(e) => setRoleDefs(roleDefs.map((x, j) => (j === i ? { ...x, model: e.target.value } : x)))} style={{ width: 280 }} />
            </div>
          ))}
          <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center", flexWrap: "wrap" }}>
            <button className="btn primary" onClick={setupRoles}>Create entries & set roles</button>
            <button className="btn" onClick={applyRouting}>Apply routing (existing entries)</button>
          </div>
          {routeMsg ? <div className="meta" style={{ marginTop: 8, color: "var(--teal)" }}>{routeMsg}</div> : null}
        </details>
      </div>

      {dialog ? <ModelDialog models={models} edit={dialog.edit} onClose={() => setDialog(null)} onSaved={() => { onModels(); setDialog(null); }} /> : null}
    </>
  );
}

async function reorder(settings, srcId, dstId, onSettings) {
  const order = settings.models.fallbackOrder.slice();
  const si = order.indexOf(srcId);
  if (si >= 0) order.splice(si, 1);
  const di = order.indexOf(dstId);
  order.splice(di < 0 ? order.length : di, 0, srcId);
  await window.ketcode.settings.set({ models: { fallbackOrder: order } });
  if (onSettings) onSettings(await window.ketcode.settings.get());
}
