// KetCode V5 — Janitor-style model dialog (4 fields + collapsed Advanced, sticky footer,
// max-height 90vh so Save is never cut off). Also the compact models list used by Settings.
import React, { useEffect, useState } from "react";

const PRESETS = [
  ["FreeLLMAPI (local)", "FreeLLMAPI", "http://127.0.0.1:31415/v1/chat/completions"],
  ["NanoGPT", "NanoGPT", "https://nano-gpt.com/api/v1/chat/completions"],
  ["Custom", "", ""],
];
const ROLES = [
  ["chat", "Chat (final reply)"], ["decider", "Decider"], ["instructor", "Instructor"],
  ["search", "Search"], ["coder", "Coder"], ["image", "Image"],
];

// Engine v2 task tiers: one saved model per job.
const TIER_DEFS = [
  ["chat", "Chat (final reply)", "Sends the answer to you. Leave on composer pick to use the model selected in the chat box."],
  ["planner", "Planner", "Smart cloud model that reasons and writes the plan for big tasks and Plan mode."],
  ["coder", "Coder / Subagent", "Cloud model that reads, writes and runs tools. Parallel sub-agents use it too."],
  ["local", "Local core", "Small local model: images, summaries, review, and quiet fallback when cloud fails or is slow."],
];

export function ModelDialog({ edit, onClose, onSaved }) {
  const [name, setName] = useState(edit?.name ?? "");
  const [url, setUrl] = useState(edit?.url ?? "");
  const [key, setKey] = useState("");
  const [model, setModel] = useState(edit?.model ?? "");
  const [type, setType] = useState(edit?.type === "manual" ? "Manual (per role)" : "Single API");
  const [protocol, setProtocol] = useState(edit?.protocol ?? "openai");
  const [showKey, setShowKey] = useState(false);
  const [st, setSt] = useState({ cls: "", text: "" });
  const [mlist, setMlist] = useState([]);
  const [chip, setChip] = useState(-1);

  function applyPreset(i) {
    const p = PRESETS[i];
    setChip(i);
    setName(p[1]);
    setUrl(p[2]);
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
      await window.ketcode.models.save({ id: edit?.id ?? "", name: name || "My model", url, protocol, type: type === "Manual (per role)" ? "manual" : "single", apiKey: key, model });
      onSaved();
      onClose();
    } catch (e) { setSt({ cls: "bad", text: e.message }); }
  }

  return (
    <div className="scrim on" id="scrim">
      <div className="modal">
        <h2>{edit ? "Edit model" : "Add a model"}</h2>
        <div className="hint">Name it, paste the URL and key, pick a model. That's all.</div>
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

/** Settings > Models: compact list, fallback order (drag to reorder), per-role models. */
function Switch({ on, onChange }) {
  return <button className={`switch${on ? " on" : ""}`} onClick={() => onChange(!on)}><i /></button>;
}

const ROLE_DEFS = [
  ["free:decider", "gemini-3.1-flash-lite-preview", "Decider — tiny + fast, runs every turn. Big headroom: Gemini 3.1 Flash Lite (10.8M left)"],
  ["free:chat", "gemini-3.6-flash", "Chat — final replies, best quality with headroom: Gemini 3.6 Flash (9.4M left)"],
  ["free:instructor", "gemini-3-flash-preview", "Instructor — plans for task turns: Gemini 3 Flash Preview (7.7M left)"],
  ["free:coder", "north-mini-code", "Coder — purpose-built, untouched pool: North Mini Code (1.6M left)"],
  ["free:search", "gemini-3.5-flash-lite", "Search — cheap lookups: Gemini 3.5 Flash Lite (4.8M left)"],
];

export function ModelsPage({ models, onModels, toast }) {
  const [settings, setSettings] = useState(null);
  const [dialog, setDialog] = useState(null); // {edit}
  const [roleDefs, setRoleDefs] = useState(null);   // [{name, model}]
  const [roleSource, setRoleSource] = useState(""); // source entry id (URL + key cloned)
  const [routeMsg, setRouteMsg] = useState("");
  useEffect(() => { window.ketcode.settings.get().then(setSettings); }, []);

  async function move(id, dir) {
    const order = settings.models.fallbackOrder.slice();
    const i = order.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= order.length) {
      // not in list yet: append first
      order.push(id);
    } else {
      [order[i], order[j]] = [order[j], order[i]];
    }
    const next = { ...settings, models: { ...settings.models, fallbackOrder: order } };
    setSettings(next);
    await window.ketcode.settings.set({ models: { fallbackOrder: order } });
  }
  async function remove(id) {
    await window.ketcode.models.delete(id);
    onModels();
    toast("Model deleted");
  }
  async function setRole(role, id) {
    const roles = { ...(settings.pipeline.roles ?? {}), [role]: id };
    setSettings({ ...settings, pipeline: { ...settings.pipeline, roles } });
    await window.ketcode.settings.set({ pipeline: { roles } });
  }

  if (!settings) return null;
  const fallback = settings.models.fallbackOrder ?? [];

  // Role entries: one saved model per role, named free:<role> (Aniket's setup: ONE router
  // entry serves many models, so roles are separate entries with different model ids).
  const ROLE_DEFS = [
    ["free:decider", "gemini-3.1-flash-lite-preview", "Decider — tiny + fast, runs every turn. Big headroom: Gemini 3.1 Flash Lite (10.8M left)"],
    ["free:chat", "gemini-3.6-flash", "Chat — final replies, best quality with headroom: Gemini 3.6 Flash (9.4M left)"],
    ["free:instructor", "gemini-3-flash-preview", "Instructor — plans for task turns: Gemini 3 Flash Preview (7.7M left)"],
    ["free:coder", "north-mini-code", "Coder — purpose-built, untouched pool: North Mini Code (1.6M left)"],
    ["free:search", "gemini-3.5-flash-lite", "Search — cheap lookups: Gemini 3.5 Flash Lite (4.8M left)"],
  ];

  async function applyRouting() {
    // 1) exact free:<role> names win; 2) else regex over saved names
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

  return (
    <>
      <div className="card">
        <h3 style={{ display: "flex", justifyContent: "space-between" }}>Routing
          <button className="btn" onClick={applyRouting}>Apply routing (existing entries)</button>
        </h3>
        <div className="meta" style={{ marginBottom: 8 }}>
          One entry per role, all pointing at your router (FreeLLMAPI / NanoGPT), each with a different model id. Roles: <b>Decider</b> = tiny + fast (runs every turn) · <b>Chat</b> = best quality with headroom · <b>Instructor</b> = plans task turns · <b>Coder</b> = code specialist · <b>Search</b> = cheap lookups. <b>Swarm</b> splits tasks across these models in parallel — workers only see their own brief, so tokens stay low.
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
              <div className="hint2">{ROLE_DEFS[i][2]}</div>
            </div>
            <input type="text" value={d.model} onChange={(e) => setRoleDefs(roleDefs.map((x, j) => (j === i ? { ...x, model: e.target.value } : x)))} style={{ width: 280 }} />
          </div>
        ))}
        <div className="meta" style={{ marginTop: 4 }}>Model ids are prefilled from this month's quota plan — if your router names them differently, copy the exact id from “Fetch models” on the source entry.</div>
        <div style={{ display: "flex", gap: 8, marginTop: 10, alignItems: "center" }}>
          <button className="btn primary" onClick={setupRoles}>Create entries & set roles</button>
          <button className="btn" onClick={applyRouting}>Apply routing (existing entries)</button>
        </div>
        {routeMsg ? <div className="meta" style={{ marginTop: 8, color: "var(--teal)" }}>{routeMsg}</div> : null}
        <div className="setrow" style={{ marginTop: 8 }}>
          <div><div className="lbl">Swarm mode</div><div className="hint2">Split tasks across worker models in parallel (tasks only)</div></div>
          <Switch on={settings.pipeline.swarm === true} onChange={(v) => { setSettings({ ...settings, pipeline: { ...settings.pipeline, swarm: v } }); window.ketcode.settings.set({ pipeline: { swarm: v } }); }} />
        </div>
        <div className="setrow">
          <div><div className="lbl">Daily cap per model</div><div className="hint2">Requests per model per day; 0 = unlimited. A capped model is skipped automatically.</div></div>
          <input type="number" min={0} max={100000} value={settings.models.dailyCap ?? 0}
            onChange={(e) => setSettings({ ...settings, models: { ...settings.models, dailyCap: Number(e.target.value) } })}
            onBlur={(e) => window.ketcode.settings.set({ models: { dailyCap: Number(e.target.value) } })} />
        </div>
      </div>
      <div className="card">
        <h3 style={{ display: "flex", justifyContent: "space-between" }}>Saved models
          <button className="btn primary" onClick={() => setDialog({ edit: null })}>+ New model</button>
        </h3>
        <div className="mlist">
          {ordered.length === 0 ? <div className="empty">No models yet. Add one — a local router or any OpenAI-compatible URL.</div> : ordered.map((m) => (
            <div key={m.id} className="mrow2" draggable onDragStart={(e) => e.dataTransfer.setData("text/plain", m.id)}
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
              <span className="url">{m.url}{m.model ? ` · ${m.model}` : ""} · {m.protocol}</span>
              <button className="btn" onClick={() => move(m.id, -1)} title="Earlier in fallback">↑</button>
              <button className="btn" onClick={() => move(m.id, 1)} title="Later in fallback">↓</button>
              <button className="btn" onClick={() => setDialog({ edit: m })}>Edit</button>
              <button className="danger-btn" onClick={() => remove(m.id)}>Delete</button>
            </div>
          ))}
        </div>
        <div className="hint2 meta" style={{ marginTop: 8 }}>Order = fallback: if a model is rate-limited or down, Ket tries the next one before showing an error.</div>
      </div>
      <div className="card">
        <h3>Task models</h3>
        <div className="meta" style={{ marginBottom: 10 }}>Pick one model per job. Chat replies. Planner reasons and makes the plan. Coder reads, writes and runs tools (also parallel sub-agents). Local sees images, writes summaries, reviews edits, and takes over quietly when cloud fails. Local calls run one at a time.</div>
        <div className="roles">
          {TIER_DEFS.map(([role, label, hint]) => (
            <div className="f" key={role}>
              <label>{label}</label>
              <select value={settings.pipeline.roles?.[role] ?? ""} onChange={(e) => setRole(role, e.target.value)}>
                <option value="">
                  {role === "chat" ? "same as composer pick" : role === "planner" ? "off (no planner)" : role === "coder" ? "same as Chat" : "auto (local on :8080)"}
                </option>
                {models.map((m) => <option key={m.id} value={m.id}>{m.name}{m.model ? ` — ${m.model}` : ""}</option>)}
              </select>
              <div className="hint2" style={{ marginTop: 4 }}>{hint}</div>
            </div>
          ))}
        </div>
        <details style={{ marginTop: 10 }}>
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
        <div className="setrow" style={{ marginTop: 10 }}>
          <div><div className="lbl">Pipeline rounds</div><div className="hint2">Tool rounds per message (default 3)</div></div>
          <input type="number" min={1} max={10} value={settings.pipeline.rounds} onChange={(e) => setSettings({ ...settings, pipeline: { ...settings.pipeline, rounds: Number(e.target.value) } })} onBlur={(e) => window.ketcode.settings.set({ pipeline: { rounds: Number(e.target.value) } })} />
        </div>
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
