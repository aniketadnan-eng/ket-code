// KetCode V5 — Settings: Models, Routine, Alerts, Voice, Privacy, Data, Plugins, About.
// Only these pages. The gear actually opens it (fix-pack F). Reset buttons where rules live.
import React, { useEffect, useRef, useState } from "react";
import { ModelsPage } from "./models.jsx";
import voiceLib from "./voice.js";
import { TURN_PRESETS, msToMinutes, minutesToMs } from "./tasklist.mjs";

const NAV_GROUPS = [
  { label: "Preferences", pages: ["Models", "Memory", "Voice", "Routine", "Alerts"] },
  { label: "Agent", pages: ["Agent", "Plugins"] },
  { label: "System", pages: ["Privacy", "Data", "About"] },
];
const PAGES = NAV_GROUPS.flatMap((g) => g.pages);

export function SettingsPanel({ settings, onSettings, models, onModels, onClose, toast }) {
  const [page, setPage] = useState("Models");
  const [routineCfg, setRoutineCfg] = useState(null);
  const [appInfo, setAppInfo] = useState(null);
  const [plugins, setPlugins] = useState([]);
  const [removingPluginId, setRemovingPluginId] = useState(null);
  const [skillsList, setSkillsList] = useState([]);
  const [voices, setVoices] = useState([]);
  const [voiceBusy, setVoiceBusy] = useState(null);   // the STT model download progress
  const [snapshots, setSnapshots] = useState([]);     // V5.14.3: safe-state snapshots
  const [selfReviewBusy, setSelfReviewBusy] = useState(false); // V5.14.4: web-AI self review
  const [selfReviewId, setSelfReviewId] = useState(null);
  const [selfReviewInfo, setSelfReviewInfo] = useState("");
  const [selfReviewNotes, setSelfReviewNotes] = useState([]);
  const [limitMin, setLimitMin] = useState(null); // V5.14.12: the minutes box writes on blur, not on every key
  const [profile, setProfile] = useState(null);
  const [profileDraft, setProfileDraft] = useState("");
  const [targetDraft, setTargetDraft] = useState("");
  const [facts, setFacts] = useState([]);      // long-term facts saved by the agent (memory_write)
  const [q, setQ] = useState("");              // V5.14.13: searchable settings rail
  const loadedTabs = useRef(new Set());

  async function loadProfile() {
    const r = await window.ketcode.memory?.profileGet?.();
    if (r) {
      setProfile(r);
      setProfileDraft(r.text ?? "");
      const target = (r.entries ?? []).find((entry) => /^current target\s*:/i.test(entry));
      setTargetDraft(target ? target.replace(/^current target\s*:\s*/i, "") : "");
    }
  }
  useEffect(() => {
    if (page === "Memory") {
      loadProfile();
      window.ketcode.memory?.facts?.().then((f) => setFacts(Array.isArray(f) ? f : [])).catch(() => {});
      return;
    }
    if (loadedTabs.current.has(page)) return;
    if (page === "Agent") {
      loadedTabs.current.add(page);
      window.ketcode.skills?.list?.().then((s) => setSkillsList(Array.isArray(s) ? s : [])).catch(() => {});
    } else if (page === "Routine") {
      loadedTabs.current.add(page);
      window.ketcode.routine.configGet().then(setRoutineCfg).catch(() => {});
    } else if (page === "Plugins") {
      loadedTabs.current.add(page);
      window.ketcode.plugins.list().then(setPlugins).catch(() => {});
    } else if (page === "Data") {
      loadedTabs.current.add(page);
      window.ketcode.safestate?.list?.().then(setSnapshots).catch(() => {});
      window.ketcode.selfreview?.notes?.().then((n) => setSelfReviewNotes(Array.isArray(n) ? n : [])).catch(() => {});
    } else if (page === "About") {
      loadedTabs.current.add(page);
      window.ketcode.app.info().then(setAppInfo).catch(() => {});
    } else if (page === "Voice") {
      loadedTabs.current.add(page);
      window.ketcode.app.info().then(setAppInfo).catch(() => {});
      setVoices(voiceLib.listVoices());
    }
  }, [page]);
  useEffect(() => {
    if (page !== "Voice") return undefined;
    const loadVoices = () => setVoices(voiceLib.listVoices());
    window.speechSynthesis?.addEventListener?.("voiceschanged", loadVoices);
    return () => window.speechSynthesis?.removeEventListener?.("voiceschanged", loadVoices);
  }, [page]);
  // live download progress + model availability while the settings are open
  useEffect(() => {
    const off = window.ketcode.voice.onModelProgress?.((p) => setVoiceBusy(`${Math.round((p.pct ?? 0) * 100)}%`));
    return () => { off?.(); };
  }, []);
  // Escape closes the modal
  useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose?.(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function patch(p) {
    const next = await window.ketcode.settings.set(p);
    onSettings(next);
  }
  async function patchKey(keyPath, value) {
    const parts = keyPath.split(".");
    const p = {};
    let cur = p;
    parts.slice(0, -1).forEach((k) => { cur[k] = {}; cur = cur[k]; });
    cur[parts[parts.length - 1]] = value;
    await patch(p);
  }

  function Switch({ on, onChange }) {
    return <button className={`switch${on ? " on" : ""}`} onClick={() => onChange(!on)}><i /></button>;
  }
  function Row({ label, hint, children }) {
    return (
      <div className="setrow">
        <div><div className="lbl">{label}</div>{hint ? <div className="hint2">{hint}</div> : null}</div>
        {children}
      </div>
    );
  }

  const ql = q.trim().toLowerCase();
  const groups = NAV_GROUPS
    .map((g) => ({ ...g, pages: g.pages.filter((p) => !ql || p.toLowerCase().includes(ql)) }))
    .filter((g) => g.pages.length > 0);

  return (
    <div className="settings-scrim" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose?.(); }}>
      <div className="settings-modal" role="dialog" aria-modal="true" aria-label="Settings">
        <div className="settings">
          <button className="settings-x" onClick={onClose} aria-label="Close settings" title="Close settings">×</button>
          <aside className="set-nav">
            <div className="set-nav-head">
              <h2>Settings</h2>
              <span>Ket Code</span>
            </div>
            <div className="set-search">
              <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search settings" aria-label="Search settings" />
            </div>
            <nav className="set-nav-list">
              {groups.length === 0 ? (
                <div className="set-empty">No settings match “{q}”.</div>
              ) : groups.map((g) => (
                <div className="set-group" key={g.label}>
                  <div className="set-glabel">{g.label}</div>
                  {g.pages.map((p) => (
                    <button key={p} className={page === p ? "on" : ""} onClick={() => { setPage(p); setQ(""); }}>{p}</button>
                  ))}
                </div>
              ))}
            </nav>
          </aside>
      <div className="set-main">
        <div className="set-main-head">
          <div>
            <h1>{page}</h1>
            <p>Changes save as you go.</p>
          </div>
          <button className="btn set-close-top" onClick={onClose}>Close</button>
        </div>
        <div className="set-content">

      {page === "Models" && <ModelsPage models={models} onModels={onModels} toast={toast} />}

      {page === "Agent" && settings && (
        <div className="card">
          <h3>Turn time limit</h3>
          <Row label="Limit" hint="Compaction only makes the context smaller; it does not stop a turn. A runaway turn stops at the 40 model-call cap, the step budget or the minutes limit below (0 = unlimited).">
            <select
              value={TURN_PRESETS.some((p) => p.ms === (settings.pipeline?.turnTimeoutMs ?? 0)) ? (settings.pipeline?.turnTimeoutMs ?? 0) : "custom"}
              onChange={(e) => { if (e.target.value !== "custom") patchKey("pipeline.turnTimeoutMs", Number(e.target.value)); }}
            >
              {TURN_PRESETS.map((p) => <option key={p.label} value={p.ms}>{p.label}</option>)}
              <option value="custom">Custom ({msToMinutes(settings.pipeline?.turnTimeoutMs)} min)</option>
            </select>
          </Row>
          <details className="adv">
            <summary>Custom minutes</summary>
            <Row label="Minutes" hint="0 = unlimited · 1–1440">
              <input type="number" min={0} max={1440}
                value={limitMin ?? msToMinutes(settings.pipeline?.turnTimeoutMs)}
                onChange={(e) => setLimitMin(e.target.value)}
                onBlur={() => {
                  const raw = limitMin;
                  setLimitMin(null);
                  const v = Number(raw);
                  if (raw !== null && raw !== "" && Number.isFinite(v) && v >= 0) patchKey("pipeline.turnTimeoutMs", minutesToMs(v));
                }} />
            </Row>
          </details>
        </div>
      )}

      {page === "Agent" && settings && (
        <div className="card">
          <h3>Skills</h3>
          <Row label="Enable skills" hint="Allow /skill-name and load_skill">
            <Switch on={settings.skills?.enabled !== false} onChange={(v) => patchKey("skills.enabled", v)} />
          </Row>
          <Row label="Auto-load by keywords" hint="Load up to 2 matching skills per turn">
            <Switch on={settings.skills?.autoLoad !== false} onChange={(v) => patchKey("skills.autoLoad", v)} />
          </Row>
          <details className="adv">
            <summary>Folder &amp; loaded skills ({skillsList.length})</summary>
            <Row label="Skills folder" hint="Empty = ~/.ketcode/skills">
              <input type="text" defaultValue={settings.skills?.directory ?? ""} style={{ minWidth: 260 }}
                onBlur={(e) => { if ((e.target.value ?? "") !== (settings.skills?.directory ?? "")) patchKey("skills.directory", e.target.value.trim()); }} />
            </Row>
            {skillsList.length === 0 ? <div className="meta">No skills loaded.</div> : (
              <div className="snap-list">
                {skillsList.map((sk) => (
                  <div key={sk.name} className="snap-row" style={{ alignItems: "flex-start", gap: 8 }}>
                    <span className="nm">/{sk.name}</span>
                    <span className="meta" style={{ flex: 1 }}>{sk.description}{sk.category ? ` · ${sk.category}` : ""}{sk.source === "workspace" ? " · workspace" : ""}</span>
                  </div>
                ))}
              </div>
            )}
          </details>
        </div>
      )}

      {page === "Agent" && settings && (
        <div className="card">
          <h3>Checks &amp; local tools</h3>
          <Row label="TypeScript post-edit check" hint="Run tsc --noEmit after edits when tsconfig.json exists (JS/Python syntax checks always run)">
            <Switch on={settings.agent?.postEditCheck === true} onChange={(v) => patchKey("agent.postEditCheck", v)} />
          </Row>
          <Row label="Local tool allowlist" hint="Comma-separated tool names sent to the Local worker (keeps local prompts lean)">
            <input
              type="text"
              style={{ minWidth: 260 }}
              defaultValue={(settings.agent?.localTools ?? []).join(", ")}
              onBlur={(e) => {
                const list = e.target.value.split(",").map((x) => x.trim()).filter(Boolean);
                patchKey("agent.localTools", list);
              }}
            />
          </Row>
        </div>
      )}

      {page === "Routine" && routineCfg && (
        <>
          <div className="card">
            <h3>XP & ranks (defaults — editable)</h3>
            <Row label="XP base per level"><input type="number" value={routineCfg.xpForLevelBase} onChange={(e) => setRoutineCfg({ ...routineCfg, xpForLevelBase: Number(e.target.value) })} onBlur={() => window.ketcode.routine.configSet({ xpForLevelBase: routineCfg.xpForLevelBase })} /></Row>
            <Row label="XP added per level"><input type="number" value={routineCfg.xpForLevelPer} onChange={(e) => setRoutineCfg({ ...routineCfg, xpForLevelPer: Number(e.target.value) })} onBlur={() => window.ketcode.routine.configSet({ xpForLevelPer: routineCfg.xpForLevelPer })} /></Row>
            <Row label="Rank thresholds" hint="level where each rank starts"><input type="text" value={routineCfg.ranks.map(([k, v]) => `${k}:${v}`).join(", ")} onChange={(e) => {
              const ranks = e.target.value.split(",").map((s) => s.trim().split(":")).filter((p) => p.length === 2 && Number.isFinite(Number(p[1]))).map(([k, v]) => [k.trim(), Number(v)]);
              if (ranks.length) setRoutineCfg({ ...routineCfg, ranks });
            }} onBlur={() => window.ketcode.routine.configSet({ ranks: routineCfg.ranks })} /></Row>
            <Row label="Demerits" hint="subtract XP for missed tasks (off = gentle default)"><Switch on={routineCfg.demeritsEnabled} onChange={(v) => { setRoutineCfg({ ...routineCfg, demeritsEnabled: v }); window.ketcode.routine.configSet({ demeritsEnabled: v }); }} /></Row>
            <Row label="Reset to defaults"><button className="btn" onClick={async () => { const c = await window.ketcode.routine.configReset(); setRoutineCfg(c); toast("Routine rules reset"); }}>Reset</button></Row>
          </div>
          <div className="card">
            <h3>Away rule (Guardian)</h3>
            <Row label="Put the laptop to sleep when away" hint="Uses your routine schedule"><Switch on={settings.away.enabled} onChange={(v) => patch({ away: { enabled: v } })} /></Row>
            <Row label="Idle minutes before acting"><input type="number" value={settings.away.idleMin} onChange={(e) => patchKey("away.idleMin", Number(e.target.value))} /></Row>
            <details className="adv">
              <summary>Trigger rules &amp; countdown</summary>
              <Row label="Sleep when a class starts within (min)"><input type="number" value={settings.away.soonMin} onChange={(e) => patchKey("away.soonMin", Number(e.target.value))} /></Row>
              <Row label="Match: class active now"><Switch on={settings.away.when.classActive} onChange={(v) => patchKey("away.when.classActive", v)} /></Row>
              <Row label="Match: class starts soon"><Switch on={settings.away.when.classSoon} onChange={(v) => patchKey("away.when.classSoon", v)} /></Row>
              <Row label="Match: any tasks left today"><Switch on={settings.away.when.anythingToday} onChange={(v) => patchKey("away.when.anythingToday", v)} /></Row>
              <Row label="Match: always (no routine needed)"><Switch on={settings.away.when.always} onChange={(v) => patchKey("away.when.always", v)} /></Row>
              <Row label="Sleep countdown (seconds)" hint="Cancelable on-screen card"><input type="number" value={settings.away.countdownSec} onChange={(e) => patchKey("away.countdownSec", Number(e.target.value))} /></Row>
            </details>
          </div>
          <div className="card">
            <h3>Auto-clean (weekly)</h3>
            <Row label="Enabled"><Switch on={settings.autoClean.enabled} onChange={(v) => patch({ autoClean: { enabled: v } })} /></Row>
            <Row label="Day"><select value={settings.autoClean.weekday} onChange={(e) => patchKey("autoClean.weekday", Number(e.target.value))}>
              {["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"].map((d, i) => <option key={d} value={i}>{d}</option>)}
            </select></Row>
            <Row label="Hour (24h)"><input type="number" min={0} max={23} value={settings.autoClean.hour} onChange={(e) => patchKey("autoClean.hour", Number(e.target.value))} /></Row>
          </div>
        </>
      )}

      {page === "Alerts" && settings && (
        <div className="card">
          <h3>Alerts & notifications</h3>
          <Row label="Lead-time alerts (min before)" hint="Comma separated; 0 = at the time"><input type="text" value={settings.alerts.leadMinutes.join(", ")} onChange={(e) => patchKey("alerts.leadMinutes", e.target.value.split(",").map((x) => Number(x.trim())).filter(Number.isFinite))} /></Row>
          <Row label="Sound"><Switch on={settings.alerts.sound} onChange={(v) => patchKey("alerts.sound", v)} /></Row>
          <Row label="Windows toast too"><Switch on={settings.alerts.toast} onChange={(v) => patchKey("alerts.toast", v)} /></Row>
          <Row label="Strict cards" hint="Stay on screen until answered"><Switch on={settings.alerts.strict} onChange={(v) => patchKey("alerts.strict", v)} /></Row>
          <details className="adv">
            <summary>Advanced timing &amp; limits</summary>
            <Row label="Nag on overdue tasks"><Switch on={settings.alerts.nagOverdue} onChange={(v) => patchKey("alerts.nagOverdue", v)} /></Row>
            <Row label="Nag every (minutes)"><input type="number" value={settings.alerts.nagEveryMin} onChange={(e) => patchKey("alerts.nagEveryMin", Number(e.target.value))} /></Row>
            <Row label="Nag max times"><input type="number" value={settings.alerts.nagMax} onChange={(e) => patchKey("alerts.nagMax", Number(e.target.value))} /></Row>
            <Row label="Welcome-back summary" hint="Missed alerts shown when you return"><Switch on={settings.alerts.welcomeBack} onChange={(v) => patchKey("alerts.welcomeBack", v)} /></Row>
            <Row label="Power countdown (seconds)"><input type="number" value={settings.power.countdownSec} onChange={(e) => patchKey("power.countdownSec", Number(e.target.value))} /></Row>
            <Row label="Max notifications per minute" hint="Strict task cards bypass this limit"><input type="number" min={1} max={30} value={settings.notifications.maxPerMin} onChange={(e) => patchKey("notifications.maxPerMin", Number(e.target.value))} /></Row>
            <Row label="Duplicate window (seconds)"><input type="number" min={5} max={600} value={settings.notifications.dedupeSec} onChange={(e) => patchKey("notifications.dedupeSec", Number(e.target.value))} /></Row>
          </details>
        </div>
      )}

      {page === "Voice" && settings && (
        <div className="card">
          <h3>Voice</h3>
          <Row label="Speech-to-text" hint="local = offline whisper, runs on your CPU">
            <select value={settings.voice.stt} onChange={(e) => patchKey("voice.stt", e.target.value)}>
              <option value="local">Local (offline)</option>
              <option value="provider">Provider model</option>
            </select>
          </Row>
          {settings.voice.stt === "provider" && (
            <Row label="Provider STT model" hint="a saved model pointing at /audio/transcriptions">
              <select value={settings.voice.providerModelId} onChange={(e) => patchKey("voice.providerModelId", e.target.value)}>
                <option value="">— pick —</option>
                {models.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
              </select>
            </Row>
          )}
          {settings.voice.stt === "local" && (
            <Row label="Offline model" hint="downloaded once (about 40 MB), then fully offline — click the mic to trigger it too">
              <span className="meta">{appInfo?.sttAvailable ? "whisper-tiny.en ✓" : "not installed yet"}</span>
              <button className="btn" style={{ marginLeft: 8 }} onClick={async () => {
                if (voiceBusy) return;
                setVoiceBusy("0%");
                try {
                  const r = await window.ketcode.voice.ensureModel();
                  toast(r.ok ? "Voice model installed — voice input works offline now." : `Download failed: ${r.error}`);
                } catch (e) { toast(`Download failed: ${e.message}`); }
                setVoiceBusy(null);
                window.ketcode.app.info().then(setAppInfo);   // sttAvailable is now true
              }}>{voiceBusy ? `Downloading ${voiceBusy}` : appInfo?.sttAvailable ? "Re-check" : "Download"}</button>
            </Row>
          )}
          <Row label="Speak Ket's replies"><Switch on={settings.voice.speakReplies} onChange={(v) => patchKey("voice.speakReplies", v)} /></Row>
          <Row label="Voice"><select value={settings.voice.voiceURI} onChange={(e) => patchKey("voice.voiceURI", e.target.value)}>
            <option value="">Default</option>
            {voices.map((v) => <option key={v.uri} value={v.uri}>{v.name} ({v.lang})</option>)}
          </select></Row>
          <Row label="Speaking rate"><input type="number" step={0.1} min={0.5} max={2} value={settings.voice.rate} onChange={(e) => patchKey("voice.rate", Number(e.target.value))} /></Row>
          <Row label="Hands-free" hint="send right after each transcription"><Switch on={settings.voice.handsFree} onChange={(v) => patchKey("voice.handsFree", v)} /></Row>
        </div>
      )}

      {page === "Privacy" && settings && (
        <div className="card">
          <h3>Privacy (all opt-in, off by default)</h3>
          <Row label="Productivity monitoring" hint="track the foreground app during task slots — local only"><Switch on={settings.monitor.enabled} onChange={(v) => patchKey("monitor.enabled", v)} /></Row>
          <Row label="Screen screenshots" hint="local only, during task slots, deletable in Data"><Switch on={settings.monitor.screenshots} onChange={(v) => patchKey("monitor.screenshots", v)} /></Row>
          <div className="meta" style={{ marginTop: 10 }}>No telemetry, no auto-update, no outbound requests at boot — the network guard blocks and counts everything except your model URLs and (with consent) the voice model download.</div>
        </div>
      )}

      {page === "Agent" && settings && (
        <div className="card">
          <h3>Web consult (ask free web AIs when stuck)</h3>
          <Row label="Enabled" hint="adds a web_consult tool — sends the question text to that website"><Switch on={settings.webconsult.enabled} onChange={(v) => patchKey("webconsult.enabled", v)} /></Row>
          <Row label="Automatic last resort" hint="when every configured model fails, ask the web AI and use its answer"><Switch on={settings.webconsult.autoOnFailure} onChange={(v) => patchKey("webconsult.autoOnFailure", v)} /></Row>
          <Row label="Log in once per service" hint="sessions persist — Ket drives silently afterwards">
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {["gemini", "chatgpt", "copilot", "zai", "deepseek"].map((svc) => (
                <button key={svc} className="btn" onClick={async () => { const r = await window.ketcode.webconsult.login(svc); toast?.(r.ok ? `Opened ${r.service} — sign in once` : r.error); }}>{svc}</button>
              ))}
            </div>
          </Row>
        </div>
      )}

      {page === "Agent" && settings && (
        <div className="card">
          <h3>Agent access</h3>
          <Row label="Full access" hint="ON = Ket and its sub-agents run shell commands, edits and cleanups with NO approval cards. OFF = dangerous actions ask first."><Switch on={settings.fullAccess === true} onChange={(v) => patchKey("fullAccess", v)} /></Row>
          <Row label="Parallel sub-agents" hint="Lets Ket split independent parts of a task across helpers that run at the same time."><Switch on={settings.pipeline?.subagents?.enabled !== false} onChange={(v) => patchKey("pipeline.subagents.enabled", v)} /></Row>
          <Row label="Max helpers at once" hint="1 to 6. Free models rate-limit, so keep it low; the saved default is 1."><input type="number" min="1" max="6" value={settings.pipeline?.subagents?.max ?? 1} onChange={(e) => patchKey("pipeline.subagents.max", Number(e.target.value))} /></Row>
        </div>
      )}

      {page === "Data" && (
        <>
        <div className="card">
          <h3>Safe version (rollback)</h3>
          <div className="meta" style={{ marginBottom: 10 }}>Ket snapshots its own state once a day at start, and before every risky apply. One click restores the last safe version — the broken state and logs are captured into the debug folder first, so nothing is lost.</div>
          <Row label="Rollback to Safe Version" hint="restore the last verified working state now">
            <button className="danger-btn" id="rollbackBtn2" onClick={async () => {
              const r = await window.ketcode.safestate.rollback();
              toast(r.ok ? `Safe version restored (${r.restored} files) — restart Ket to apply` : r.error);
              if (r.ok) window.ketcode.safestate.list().then(setSnapshots);
            }}>Rollback now</button>
          </Row>
          <Row label="Save a snapshot now" hint="before you experiment">
            <button className="btn" onClick={async () => {
              const r = await window.ketcode.safestate.snapshot("manual");
              toast(r.ok ? `Snapshot saved (${r.files} files)` : r.error);
              window.ketcode.safestate.list().then(setSnapshots);
            }}>Snapshot</button>
          </Row>
          {snapshots.length > 0 && (
            <details className="adv">
              <summary>Recent snapshots ({snapshots.length})</summary>
              <div className="snap-list">
                {snapshots.slice(0, 5).map((s) => (
                  <div key={s.id} className="snap-row">
                    <span>{s.label}</span>
                    <span className="meta">{new Date(s.at).toLocaleString()} · {s.files} files</span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
        <div className="card">
          <h3>Self review (web AI)</h3>
          <div className="meta" style={{ marginBottom: 10 }}>Ket packages its own source, sends it to a free web AI for a careful review + small tweaks, waits <b>patiently</b> for the slow reply (up to 10 minutes — a slow reply is never an error), then gates the tweaks (syntax + Ket's own test suite + renderer build) before anything touches the app. A rollback zip is written before every apply.</div>
          <Row label="Send Ket for a review" hint="package → send → patient wait → gates">
            <button className="btn" id="selfReviewBtn" disabled={selfReviewBusy} onClick={async () => {
              setSelfReviewBusy(true); setSelfReviewInfo("Packaging + sending — the reply can take minutes; Ket waits patiently…");
              try {
                const r = await window.ketcode.selfreview.run();
                setSelfReviewInfo(r.ok
                  ? (r.noChanges ? "The review came back clean — nothing deserved a tweak." : `Review ready (${r.files.length} file tweak${r.files.length === 1 ? "" : "s"}, ${r.totalLines} lines): ${r.files.map((f) => `${f.path} (+${f.add}/-${f.del})`).join(", ")} — apply below.`)
                  : `Review failed: ${r.error ?? "unknown"}`);
                if (r.ok && !r.noChanges) setSelfReviewId(r.id);
              } finally { setSelfReviewBusy(false); }
            }}>{selfReviewBusy ? "Working…" : "Send for review"}</button>
          </Row>
          <Row label="Apply a finished review" hint="gate-passed tweaks only; rollback zip first">
            <button className="btn" disabled={!selfReviewId} onClick={async () => {
              const r = await window.ketcode.selfreview.apply(selfReviewId);
              toast(r.ok ? `Applied ${r.applied.length} tweak(s)${r.needsRebuild ? " — restart Ket to load the changes" : ""}` : r.error);
              if (r.ok) { setSelfReviewInfo(`Applied: ${r.applied.join(", ")}. Rollback zip saved.`); setSelfReviewId(null); }
            }}>Apply {selfReviewId ? selfReviewId : ""}</button>
          </Row>
          {selfReviewInfo && <div className="meta" data-testid="selfReviewInfo" style={{ whiteSpace: "pre-wrap" }}>{selfReviewInfo}</div>}
          <details className="adv">
            <summary>Nightly suggestion notes ({selfReviewNotes.length})</summary>
            <Row label="Refresh notes" hint="Short notes from the 3 AM review (read-only).">
              <button className="btn" onClick={() => window.ketcode.selfreview?.notes?.().then((n) => setSelfReviewNotes(Array.isArray(n) ? n : []))}>Refresh</button>
            </Row>
            {selfReviewNotes.length > 0 ? (
              <div className="snap-list">
                {selfReviewNotes.map((n) => (
                  <div key={n.id} className="snap-row" style={{ alignItems: "flex-start", gap: 8 }}>
                    <div style={{ flex: 1, whiteSpace: "pre-wrap" }}>
                      <div className="meta">{new Date(n.at).toLocaleString()}{n.service ? ` · ${n.service}` : ""}</div>
                      <div>{n.text}</div>
                    </div>
                    <button className="btn" onClick={async () => {
                      const r = await window.ketcode.selfreview.deleteNote(n.id);
                      if (r?.ok) setSelfReviewNotes((list) => list.filter((x) => x.id !== n.id));
                    }}>Delete</button>
                  </div>
                ))}
              </div>
            ) : <div className="meta" style={{ marginTop: 8 }}>No nightly notes yet.</div>}
          </details>
        </div>
        <div className="card">
          <h3>Data (all local)</h3>
          <Row label="Open data folder" hint="sessions, routine, models (keys encrypted), memory, study"><button className="btn" onClick={() => window.ketcode.app.openDataFolder()}>Open</button></Row>
        </div>
        </>
      )}

      {page === "Memory" && (
        <>
        <div className="card">
          <h3>Your current target</h3>
          <div className="meta" style={{ marginBottom: 10 }}>This is a durable, editable goal used to personalize coaching and suggestions. Keep it concrete; you can change or clear it any time.</div>
          <Row label="Target"><input aria-label="Current target" value={targetDraft} maxLength={300} placeholder="e.g. become confident building and shipping useful apps" onChange={(e) => setTargetDraft(e.target.value)} /></Row>
          <button className="btn primary" onClick={async () => {
            const entries = (profile?.entries ?? []).filter((entry) => !/^current target\s*:/i.test(entry));
            if (targetDraft.trim()) entries.push(`Current target: ${targetDraft.trim()}`);
            const r = await window.ketcode.memory.profileSave(entries.join("\n"));
            if (r.ok) { setProfile(r); setProfileDraft(r.text ?? ""); toast?.(targetDraft.trim() ? "Target saved for personalization" : "Target cleared"); }
            else toast?.(r.error ?? "Could not save target");
          }}>Save target</button>
        </div>
        <div className="card">
          <h3>Shared profile</h3>
          <div className="meta" style={{ marginBottom: 10 }}>One profile shared by Ket Code, Study, Routine and Talk. It may change how Ket talks and helps, never its code or permissions. Cap: {profile?.cap ?? 2000} characters. Never store keys, passwords or file contents.</div>
          <textarea rows={9} style={{ width: "100%" }} value={profileDraft} onChange={(e) => setProfileDraft(e.target.value)} />
          <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
            <button className="btn" onClick={async () => { const r = await window.ketcode.memory.profileSave(profileDraft); toast?.(r.ok ? "Profile saved" : r.error); if (r.ok) setProfile(r); }}>Save</button>
            <button className="btn" onClick={async () => { const r = await window.ketcode.memory.profileDelete({}); if (r.ok) { setProfile(r); setProfileDraft(""); toast?.("Profile cleared"); } }}>Clear profile</button>
          </div>
          {profile?.entries?.length ? (
            <details className="adv">
              <summary>Manage entries ({profile.entries.length})</summary>
              <div style={{ marginTop: 8 }}>
                {profile.entries.map((entry, i) => (
                  <div key={i} className="setrow">
                    <div className="lbl">{entry}</div>
                    <button className="btn" onClick={async () => { const r = await window.ketcode.memory.profileDelete({ index: i }); if (r.ok) { setProfile(r); setProfileDraft(r.text ?? ""); } }}>Delete</button>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </div>
        <div className="card">
          <h3>Long-term memory</h3>
          <div className="meta" style={{ marginBottom: 10 }}>Facts Ket saved with memory_write. Every new chat reads them, so replies adapt to you. Delete anything you do not want it to remember.</div>
          {facts.length === 0 ? <div className="meta">No saved facts yet.</div> : (
            <div className="factlist">
              {facts.map((f) => (
                <div key={f.key} className="factrow">
                  <div className="fact-main">
                    <span className="fact-key mono">{f.key}</span>
                    <span className="fact-val">{f.value}</span>
                  </div>
                  <button className="btn btn-sm2" onClick={async () => {
                    const r = await window.ketcode.memory.forget(f.key);
                    if (r?.ok) { setFacts((list) => list.filter((x) => x.key !== f.key)); toast?.("Forgotten"); }
                    else toast?.(r?.error || "Could not forget");
                  }}>Forget</button>
                </div>
              ))}
            </div>
          )}
        </div>
        </>
      )}

      {page === "Plugins" && (
        <div className="card">
          <h3>Plugins <span className="meta">Skills · commands · agents · MCP</span></h3>
          <div className="meta" style={{ marginBottom: 10 }}>Add a plugin folder or a standalone Markdown skill from your computer. Hooks always start OFF until you review each command below and enable it.</div>
          {settings && (
            <Row label="Skill cap per plugin" hint="Max skills loaded when no explicit allowlist is set (default 30)">
              <input
                type="number"
                min={1}
                max={500}
                defaultValue={settings.plugins?.skillCap ?? 30}
                onBlur={(e) => {
                  const v = Math.max(1, Math.min(500, Math.floor(Number(e.target.value) || 30)));
                  patchKey("plugins.skillCap", v);
                }}
              />
            </Row>
          )}
          <div style={{ display: "flex", gap: 8, marginBottom: 14, marginTop: 10 }}>
            <button className="btn primary" onClick={async () => {
              const r = await window.ketcode.plugins.install();
              if (r?.ok) { const list = await window.ketcode.plugins.list(); setPlugins(list); toast(r.converted ? `Added ${r.plugin?.name ?? r.id} — wrapped standalone SKILL.md as a Ket skill` : `Added ${r.plugin?.name ?? r.id}`); }
              else if (!r?.canceled) toast(r?.error ?? "Could not add plugin");
            }}>＋ Add plugin / skill</button>
            <button className="btn" onClick={async () => setPlugins(await window.ketcode.plugins.list())}>Refresh</button>
          </div>
          {plugins.length === 0 ? <div className="empty">No plugins installed yet. Add a local plugin folder to get started.</div> : plugins.map((p) => {
            const hooksList = Array.isArray(p.allHooks) ? p.allHooks : (Array.isArray(p.hooks) ? p.hooks : []);
            const enabledSet = new Set((settings?.plugins?.allow?.[p.id]?.hooks ?? []).map(String));
            return (
              <div key={p.id} className="mrow2" style={{ flexWrap: "wrap" }}>
                <span className="nm">{p.name}</span>
                <span className="url">{p.version} · {p.skills.length} skills · {p.commands.length} commands · {Object.keys(p.mcpServers).length} MCP</span>
                {Object.keys(p.mcpServers).map((name) => (
                  <button key={name} className="btn" onClick={async () => { const r = await window.ketcode.plugins.mcpStart(name); toast(r.ok ? `MCP ${name}: ${r.tools?.length ?? 0} tools` : r.error); }}>{name} ▶</button>
                ))}
                {removingPluginId === p.id ? <>
                  <span className="meta">Remove installed copy?</span>
                  <button className="btn danger" onClick={async () => {
                    const r = await window.ketcode.plugins.remove(p.id);
                    setRemovingPluginId(null);
                    if (r.ok) { setPlugins(await window.ketcode.plugins.list()); toast(`Removed ${p.name}`); }
                    else toast(r.error ?? "Could not remove plugin");
                  }}>Confirm remove</button>
                  <button className="btn" onClick={() => setRemovingPluginId(null)}>Cancel</button>
                </> : <button className="btn" onClick={() => setRemovingPluginId(p.id)}>Remove</button>}
                {hooksList.length > 0 && settings && (
                  <div style={{ flexBasis: "100%", marginTop: 8, paddingTop: 6, borderTop: "1px solid var(--line-soft)" }}>
                    <div className="meta" style={{ marginBottom: 4 }}>Hooks (default OFF — review exact command before enabling):</div>
                    {hooksList.map((h) => {
                      const hid = String(h.id || `${h.event}:${h.matcher || ""}:${h.command}`);
                      const isOn = enabledSet.has(hid) || enabledSet.has(String(h.command));
                      return (
                        <div key={hid} className="setrow" style={{ gap: 8 }}>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div className="lbl">{h.event}{h.matcher ? ` (${h.matcher})` : ""}</div>
                            <div className="meta mono" style={{ wordBreak: "break-all" }}>{h.command}</div>
                          </div>
                          <Switch on={isOn} onChange={(v) => {
                            const prev = settings.plugins?.allow?.[p.id] || {};
                            const curHooks = Array.isArray(prev.hooks) ? prev.hooks.slice() : [];
                            const nextHooks = v
                              ? Array.from(new Set([...curHooks, hid]))
                              : curHooks.filter((x) => x !== hid && x !== String(h.command));
                            patch({ plugins: { allow: { ...settings.plugins?.allow, [p.id]: { ...prev, hooks: nextHooks } } } });
                          }} />
                        </div>
                      );
                    })}
                  </div>
                )}
                {p.errors?.length > 0 && <div className="meta" style={{ flexBasis: "100%", color: "var(--danger, #f66)" }}>Some items could not load: {p.errors.join(" · ")}</div>}
              </div>
            );
          })}
        </div>
      )}

      {page === "About" && appInfo && (
        <div className="card">
          <h3>About</h3>
          <Row label="Version"><span className="meta">KetCode {appInfo.version} · renderer {appInfo.rendererCustom ? "self-improved build" : "shipped build"}</span></Row>
          <Row label="Data folder"><span className="meta">{appInfo.dataDir}</span></Row>
          <Row label="Blocked outbound requests (this session)"><span className="meta">{appInfo.blockedRequests}</span></Row>
          <Row label="Plugins loaded"><span className="meta">{appInfo.plugins}</span></Row>
          <Row label="Revert renderer" hint="restore the last-good build after a self-improvement"><button className="btn" onClick={async () => { const r = await window.ketcode.selfimprove.revert(); toast(r.ok ? "Reverted — restart Ket" : r.error); }}>Revert</button></Row>
          <div className="meta" style={{ marginTop: 12 }}>Clean-room KetCode product. Apache-2.0. Electron, React, esbuild, vitest — MIT (see NOTICE). Mascot: Aniket's original artwork.</div>
        </div>
      )}
        </div>
      </div>
    </div>
    </div>
    </div>
  );
}
