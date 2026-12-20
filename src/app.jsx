// KetCode V5 — the app UI: shell (sidebar, modes, sessions) + chat (streaming, thinking
// indicator, stop, markdown, tool cards, approvals, undo toasts) + composer (Enter/Shift+
// Enter, IME-safe, auto-grow, mic) + routine/settings/models views. Same ids as the
// prototype (#hide #reopen #new #modes .mode .sugg #box #send #stop #modelSel #addModel
// #msgs …) so the acceptance checks pass unchanged.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { renderMarkdown, attachCopyButtons } from "./markdown.js";
import voice from "./voice.js";
import { ModelDialog } from "./models.jsx";
import { RoutineDash, TimetableView } from "./routine.jsx";
import { SettingsPanel } from "./settings.jsx";
import { TaskList } from "./TaskList.jsx";
import * as TL from "./tasklist.mjs";
import { StudyDash, Blackboard, AhaBoard } from "./study.jsx";
import { TierPill } from "./components/TierPill.jsx";
import { ToolTimeline } from "./components/ToolTimeline.jsx";
import { DiffCard } from "./components/DiffCard.jsx";
import { Mascot, CatHead, poseForAgent } from "./Mascot.jsx";
import { createTokenBatcher, sliceVisibleMessages } from "./stream-batcher.mjs";
import {
  streamFor,
  setStreamIn,
  isStreamStuck,
  shouldQueueForSession,
  createLiveSessions,
  pickQueuedForSession,
  filterApprovalsForSession,
} from "./session-state.mjs";

const MODES = [
  ["Ket Code", "⌨", "What should Ket Code build?", [
    ["Fix a bug", "Find and repair it"],
    ["Build a feature", "Describe it, I'll plan it"],
    ["Explain code", "Paste code and ask anything"]]],
  ["Ket Study", "✎", "What are we studying?", [
    ["Explain a topic", "Step by step"],
    ["Quiz me", "From your notes"],
    ["Check a proof", "Logic, discrete maths"]]],
  ["Ket Talk", "◍", "How are you feeling?", [
    ["Journal", "Write it out"],
    ["Rough day", "Talk it through"],
    ["Reflect", "What went well?"]]],
  ["Ket Routine", "◷", "Ask about your routine…", [
    ["Today's quests", "See what the System asks of you"],
    ["Exam plan", "I have a final coming up"],
    ["Weekly review", "How did the week go?"]]],
];
const SUBS = ["Ready when you are.", "Let's learn something.", "I'm listening.", "Your system awaits."];
const greet = () => { const h = new Date().getHours(); return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening"; };
const PERMS = [["plan", "Plan"], ["ask", "Ask"], ["auto", "Auto"]];
// V5.14.5: attachments — a tiny icon + a readable size for the chips
const fileIcon = (mime, name = "") => /^image\//.test(String(mime)) ? "✦" : /pdf/i.test(String(mime)) || /\.pdf$/i.test(name) ? "▤" : "≡";
const fmtKB = (size) => { const kb = Math.max(1, Math.round((size ?? 0) / 1024)); return kb < 1024 ? `${kb} KB` : `${(kb / 1024).toFixed(1)} MB`; };
const ROUTES = [
  ["auto", "Auto", "Auto — smart routing: Ket decides when a free web AI takes the heavy work"],
  ["web", "Web", "Web Help — ask a free web AI FIRST (crafted, polite prompt), then Ket finishes with your own models. Near-infinite free tokens."],
  ["self", "Self", "Self — your own models only. Never any web AI this turn."],
];

export function App() {
  const [mode, setMode] = useState(0);
  const [collapsed, setCollapsed] = useState(false);
  const [sidebarW, setSidebarW] = useState(() => { try { const v = Number(localStorage.getItem("ket-sidebar-w")); return v > 180 && v < 520 ? v : 272; } catch { return 272; } });
  const [isResizing, setIsResizing] = useState(false);
  const [attachFiles, setAttachFiles] = useState([]);   // V5.14.5: pasted/attached files → uploaded to the web AI
  const [models, setModels] = useState([]);          // keystore entries (no key material)
  const [modelPick, setModelPick] = useState("auto");
  const [sessionLists, setSessionLists] = useState([[], [], [], []]);
  const [cur, setCur] = useState(null);              // {id,title,msgs,mode}
  const [chatTab, setChatTab] = useState(false);
  const [box, setBox] = useState("");
  const [status, setStatus] = useState("Ready");
  useEffect(() => { if (!box.trim() && boxRef.current) { boxRef.current.style.height = "auto"; } }, [box]);
  const [modal, setModal] = useState(false);
  const [editModel, setEditModel] = useState(null);
  const [showSettings, setShowSettings] = useState(false);
  const [settings, setSettings] = useState(null);
  const [permMode, setPermMode] = useState("ask");
  const [routeMode, setRouteMode] = useState("auto");   // auto | web | self (the route buttons)
  const [allowCloudImages, setAllowCloudImages] = useState(false);   // per chat: let a cloud model read attached images
  const [voiceBusy, setVoiceBusy] = useState(null);      // "downloading" | pct when fetching the STT model
  // V5.16: one stream per session. Switching chats never shows another chat's orb
  // and never stops or steals that chat's turn.
  const [streams, setStreams] = useState({});        // sessionId -> {sessionId, turnId, stage, note, t0}
  const streamsRef = useRef({});
  useEffect(() => { streamsRef.current = streams; }, [streams]);
  const curIdRef = useRef(null);
  curIdRef.current = cur?.id ?? null;
  const stream = streamFor(streams, cur?.id);
  const setSessionStream = useCallback((sessionId, value) => {
    setStreams((prev) => {
      const next = setStreamIn(prev, sessionId, value);
      streamsRef.current = next;
      return next;
    });
  }, []);
  const [queuedMsgs, setQueuedMsgs] = useState([]); // [{ text, sessionId }] — queued per chat
  useEffect(() => {
    const { next, rest } = pickQueuedForSession(queuedMsgs, cur?.id, streams);
    if (!next) return;
    setQueuedMsgs(rest);
    send(next.text);
  }, [streams, cur, queuedMsgs]);
  const [toasts, setToasts] = useState([]);
  const [approvals, setApprovals] = useState({});    // id -> {name,args,tool,state}
  const [alertsCount, setAlertsCount] = useState(0);
  const [projectDir, setProjectDir] = useState("");
  // V5.14.10: live Task List (autonomous ledger + chat events)
  const [tasks, setTasks] = useState(TL.emptyState());
  const [showTasks, setShowTasks] = useState(false);
  const [taskCollapsed, setTaskCollapsed] = useState(false);
  const [activeTool, setActiveTool] = useState(null);   // current running tool for the docked activity line
  // V5.14.10: compactions in the CURRENT turn (reset when a turn starts)
  const [compacts, setCompacts] = useState({ n: 0, saved: 0, pct: 0 });
  const [recording, setRecording] = useState(false);
  const [search, setSearch] = useState("");
  const [canUndo, setCanUndo] = useState(false);
  // V5.14.8: the orchestrated loop - live plan, current stage, and a Stop that aborts all
  const [orch, setOrch] = useState(null);
  const orchStartRef = useRef(null);
  const [orchSec, setOrchSec] = useState(0);
  const orchRunId = useRef("");
  const [undoing, setUndoing] = useState(false);
  const [mention, setMention] = useState(null);   // {query, items}
  const [ghost, setGhost] = useState(null);        // {suggestion} — predicts the next words from recent user messages
  useEffect(() => {
    const v = box.trim().toLowerCase();
    if (!v || v.length < 3 || stream) { setGhost(null); return; }
    const hist = (cur?.msgs ?? []).filter((m) => m.r === "u" && typeof m.text === "string").slice(-50);
    for (let i = hist.length - 1; i >= 0; i -= 1) {
      const t = hist[i].text.trim();
      if (t.toLowerCase().startsWith(v) && t.length > box.length && t.length - box.length <= 40) { setGhost({ suggestion: t }); return; }
    }
    setGhost(null);
  }, [box, cur, stream]);
  const [palette, setPalette] = useState(null);   // Ctrl+K command palette: {query, index, skills}
  const projectFiles = useRef([]);
  const boxRef = useRef(null);
  const msgsRef = useRef(null);
  const nearBottomRef = useRef(true);
  const userLockedRef = useRef(false);
  const lastUserScrollAtRef = useRef(0);
  useEffect(() => { try { localStorage.setItem("ket-sidebar-w", String(sidebarW)); } catch {} }, [sidebarW]);
  const [, forceTick] = useState(0);
  const toastRefs = useRef({});
  const liveRef = useRef(createLiveSessions());   // sessionId -> latest session object (background turns + saves)

  const refreshModels = useCallback(async () => {
    try {
      const store = await window.ketcode.models.list();
      const rows = Array.isArray(store) ? store : (store?.entries ?? []);
      setModels(rows.filter((m) => m && typeof m === "object"));
    } catch { /* booting */ }
  }, []);
  const refreshSessions = useCallback(async (m) => {
    try {
      const rows = (await window.ketcode.sessions.list(m)) ?? [];
      setSessionLists((prev) => { const n = [...prev]; n[m] = rows; return n; });
    } catch { /* booting */ }
  }, []);
  useEffect(() => { refreshModels(); refreshSessions(mode); window.ketcode.settings.get().then(setSettings); window.ketcode.app.info().then((i) => setProjectDir(i.projectDir)); }, [refreshModels, refreshSessions, mode]);
  useEffect(() => { window.ketcode.app.listProjectFiles().then((r) => { projectFiles.current = r.files ?? []; }); }, []);
  // V5.14.10: hydrate the Task List from <project>/.ket/current-plan.json (a resumed task
  // shows its verified steps before the first event arrives), and again when the folder changes.
  useEffect(() => {
    let alive = true;
    const load = () => window.ketcode.tasks?.current?.()
      .then((r) => { if (alive && r && r.ok) setTasks((prev) => TL.hydrate(prev, r.ledger)); })
      .catch(() => {});
    load();
    const t = setInterval(load, 5000);
    return () => { alive = false; clearInterval(t); };
  }, [projectDir]);
  // V5.18: surface the live Task List only for multi-step ("big") tasks. Auto-show on the
  // transition into a big plan, but never override the manual toggle afterwards.
  const prevBig = useRef(false);
  useEffect(() => {
    const big = TL.isBig(tasks);
    if (big && !prevBig.current) setShowTasks(true);
    prevBig.current = big;
  }, [tasks]);
  useEffect(() => { window.ketcode.settings.get().then((s) => setPermMode(s.permissionMode ?? "auto")); }, []);
  // V5.14.8: the pick and the route mode are hydrated from disk ONCE, then kept in step by
  // main's settings:changed push. A late read can never overwrite a newer choice, and a
  // refreshModels() tick can never reset the picker.
  useEffect(() => {
    let alive = true;
    const applySettings = (s) => {
      if (!alive || !s) return;
      if (typeof s?.models?.pick === "string") setModelPick(s.models.pick);
      if (ROUTES.some(([v]) => v === s?.routing?.mode)) setRouteMode(s.routing.mode);
    };
    window.ketcode.settings.get().then(applySettings).catch(() => {});
    const off = window.ketcode.settings.onChange?.(applySettings);
    return () => { alive = false; try { off && off(); } catch { /* ignore */ } };
  }, []);
  // V5.14.8: live orchestrator events (stage, round, plan, changed, status)
  useEffect(() => {
    const off = window.ketcode.orchestrator?.onEvent?.((e) => {
      if (!e || !e.orchestrator) return;
      if (e.runId) orchRunId.current = e.runId;
      setOrch((prev) => ({ ...(prev || {}), ...e.orchestrator }));
      setTasks((s2) => TL.applyEvent(s2, e)); // V5.14.11: the loop feeds the Task List card
    });
    return () => { try { off && off(); } catch { /* ignore */ } };
  }, []);

  // V5.14.13: live elapsed-seconds counter for the orchestrator strip.
  useEffect(() => {
    if (orch?.status === "running") {
      if (orchStartRef.current == null) orchStartRef.current = Date.now();
      const t = setInterval(() => {
        setOrchSec(Math.floor((Date.now() - (orchStartRef.current || Date.now())) / 1000));
      }, 1000);
      return () => clearInterval(t);
    }
    orchStartRef.current = null;
    setOrchSec(0);
    return undefined;
  }, [orch?.status]);
  useEffect(() => window.ketcode.voice.onModelProgress?.((p) => setVoiceBusy((v) => (v === null ? v : `${Math.round((p.pct ?? 0) * 100)}%`))), []);

  // approvals from main (agent tool calls)
  useEffect(() => window.ketcode.approvals.onRequest((req) => {
    setApprovals((prev) => ({ ...prev, [req.id]: { ...req, state: "asked" } }));
  }), []);
  useEffect(() => window.ketcode.alerts.onChange((n) => setAlertsCount(n)), []);
  useEffect(() => window.ketcode.app.onNavigate(({ taskId }) => { setMode(3); setCur(null); setChatTab(false); setShowSettings(false); }), []);
  useEffect(() => {
    const onKey = (e) => {
      if (e.key === "Escape") {
        if (stream) { window.ketcode.chat.stop(stream.sessionId); return; }
        if (showSettings) setShowSettings(false);
        else if (modal) setModal(false);
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPalette((p) => (p ? null : { query: "", index: 0, skills: [] }));
        window.ketcode.skills?.list?.().then((rows) => {
          const list = Array.isArray(rows) ? rows : [];
          setPalette((p) => (p ? { ...p, skills: list } : p));
        }).catch(() => {});
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") { e.preventDefault(); newSession(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [stream, showSettings, modal]);

  const activeModel = useMemo(() => {
    if (models.length === 0) return null;
    if (modelPick === "auto") return models[0];
    return models.find((m) => m.id === modelPick) ?? models[0];
  }, [models, modelPick]);

  const routine = mode === 3;
  const study = mode === 1;
  const [boardOn, setBoardOn] = useState(false);   // V5.14.3: the chalk Board view (Ket Study)
  const [boardKind, setBoardKind] = useState("chalk"); // V5.14.5: "chalk" | "aha" — two ways to study on a board
  const showSystem = routine && !cur && !chatTab;
  const showStudy = study && !cur && !chatTab && !boardOn;
  const showBoard = study && !boardOn ? false : boardOn;

  function syncStatusFor(id, text = "") {
    setStatus(streamsRef.current[id] ? "Thinking…" : (text || "Ready"));
  }
  function switchMode(i) { setMode(i); setCur(null); setChatTab(false); setShowSettings(false); setBoardOn(false); setBoardKind("chalk"); setAllowCloudImages(false); setStatus("Ready"); refreshSessions(i); }
  function newSession() { setCur(null); setChatTab(true); setShowSettings(false); setAllowCloudImages(false); setStatus("Ready"); boxRef.current?.focus(); }
  async function openSession(id) {
    const live = liveRef.current.get(id);
    if (live) {
      setCur({ ...live, msgs: [...(live.msgs ?? [])] });
      setAllowCloudImages(live.allowCloudImages === true);
      setChatTab(false);
      syncStatusFor(id);
      return;
    }
    const s = await window.ketcode.sessions.get(id);
    if (s) {
      // drop ghost rows (empty bot bubbles from interrupted turns)
      const msgs = (s.msgs ?? []).filter((m) => m && m.r === "u" ? true : Boolean(m.text || m.error || (m.tools ?? []).length || m.stopped));
      setCur({ ...s, msgs });
      setAllowCloudImages(s.allowCloudImages === true);
      setChatTab(false);
      syncStatusFor(id);
    }
  }
  function deleteSession(id) {
    const list = sessionLists[mode];
    const idx = list.findIndex((s) => s.id === id);
    if (idx < 0) return;
    setSessionLists((prev) => { const n = [...prev]; n[mode] = n[mode].filter((s) => s.id !== id); return n; });
    if (cur?.id === id) setCur(null);
    // A running turn in the deleted chat must stop and never save the chat back.
    if (turnBySessionRef.current.has(id)) {
      try { window.ketcode.chat.stop(id); } catch { /* already gone */ }
      turnBySessionRef.current.delete(id);
      const offS = offBySessionRef.current.get(id);
      if (offS) { try { offS(); } catch { /* already off */ } offBySessionRef.current.delete(id); }
      const b = batchersRef.current.get(id);
      if (b) { try { b.cancel(); } catch { /* ignore */ } batchersRef.current.delete(id); }
      setSessionStream(id, null);
    }
    liveRef.current.delete(id);
    window.ketcode.sessions.delete(id);
    const toastId = `t-${Date.now()}`;
    toastRefs.current[toastId] = () => {
      window.ketcode.sessions.undoDelete(id);
      refreshSessions(mode);
      setToasts((prev) => prev.filter((t) => t.id !== toastId));
    };
    setToasts((prev) => [...prev, { id: toastId, msg: "Session deleted", undo: true }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== toastId));
      delete toastRefs.current[toastId];
      window.ketcode.sessions.purge(id).catch(() => {}); // grace window over -> gone for good
    }, 6000);
  }
  function pushToast(msg) {
    const id = `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev, { id, msg, undo: false }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5000);
  }

  // ---- chat ----
  // Every event updates the session's live copy even when another chat is on screen,
  // so a turn that finishes in the background is saved and appears when you return.
  function patchMsg(sessionId, fn, fallback = null) {
    const next = liveRef.current.patch(sessionId, fn, fallback);
    if (!next) return;
    setCur((curPrev) => (curPrev && curPrev.id === sessionId ? { ...curPrev, msgs: next.msgs } : curPrev));
  }
  // PATCH 34: web streaming (replace mode). A module-scoped timestamp throttles the
  // re-render to about one every 120 ms; the final event is always applied.
  const webStreamLastAt = useRef(0);
  const tokenBatcherRef = useRef(null);
  // ---- V5.14.5: attachments (attach button · drag-drop · paste) — up to 4 files, 8 MB each.
  // Images/PDFs are uploaded into the web AI chat as REAL files; local models still get
  // images natively + any extracted PDF text. ----
  const fileInputRef = useRef(null);
  const readAsBase64 = (file) => new Promise((res, rej) => {
    const fr = new FileReader();
    fr.onload = () => { const s = String(fr.result); res(s.slice(s.indexOf(",") + 1)); };
    fr.onerror = () => rej(new Error("could not read that file"));
    fr.readAsDataURL(file);
  });
  // Compress pasted/dropped images to max 1600px so vision models never choke on 4K snips
  function compressImage(file) {
    return new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const maxEdge = 1600;
          let width = img.width;
          let height = img.height;
          if (width > maxEdge || height > maxEdge) {
            if (width >= height) { height = Math.round((height * maxEdge) / width); width = maxEdge; }
            else { width = Math.round((width * maxEdge) / height); height = maxEdge; }
          }
          const canvas = document.createElement("canvas");
          canvas.width = width;
          canvas.height = height;
          canvas.getContext("2d").drawImage(img, 0, 0, width, height);
          let mime = "image/png";
          let dataUrl = canvas.toDataURL(mime);
          if (dataUrl.length > 700000) {
            mime = "image/jpeg";
            dataUrl = canvas.toDataURL(mime, 0.88);
          }
          const b64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
          const ext = mime === "image/png" ? "png" : "jpg";
          const rawName = (file.name || "").trim();
          const name = (!rawName || /^image\.(png|jpe?g|webp)$/i.test(rawName))
            ? `screenshot-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}.${ext}`
            : rawName;
          resolve({ name, mime, b64, size: Math.round((b64.length * 3) / 4) });
        };
        img.onerror = () => resolve(null);
        img.src = String(e.target.result);
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(file);
    });
  }

  async function addFiles(list) {
    const incoming = [...(list ?? [])].filter(Boolean);
    if (!incoming.length) return;
    const added = [];
    for (const f of incoming.slice(0, 4)) {
      if (f.size > 12 * 1024 * 1024) { pushToast(`"${f.name}" is over 12 MB ? too big to attach`); continue; }
      try {
        if (/^image\//.test(f.type)) {
          const c = await compressImage(f);
          if (c) { added.push(c); continue; }
        }
        added.push({ name: f.name || "attachment", mime: f.type || "application/octet-stream", b64: await readAsBase64(f), size: f.size });
      } catch {
        pushToast(`Could not read "${f.name}"`);
      }
    }
    if (added.length) {
      setAttachFiles((prev) => {
        const merged = [...prev, ...added];
        if (merged.length > 4) pushToast("At most 4 files per message");
        return merged.slice(0, 4);
      });
    }
    boxRef.current?.focus();
  }
  function removeFile(i) { setAttachFiles((prev) => prev.filter((_, j) => j !== i)); }

  const offBySessionRef = useRef(new Map());   // sessionId -> event unsubscribe
  const turnBySessionRef = useRef(new Map());  // sessionId -> active turnId
  const batchersRef = useRef(new Map());       // sesionId -> token batcher
  // Flush buffered tokens now. The reply must be fully in the message list before
  // a turn saves or clears its stream, or the last chunk is lost from the saved chat.
  function flushBatcherFor(sessionId) {
    const b = sessionId ? batchersRef.current.get(sessionId) : null;
    if (!b) return;
    try { b.flush(); } catch { /* already flushed */ }
    batchersRef.current.delete(sessionId);
  }
  // V5.14.8: run the whole loop from the composer. The strip shows the plan and the stage.
  async function runLoop() {
    const goal = box.trim();
    if (!goal || (orch && orch.status === "running")) return;
    setBox("");
    setStatus("Loop running");
    setOrch({ status: "running", stage: "plan", round: 0, maxRounds: 4, goal, now: "starting the loop", plan: [] });
    try {
      const r = await window.ketcode.orchestrator.run({ goal, maxRounds: 4 });
      if (r && r.runId) orchRunId.current = r.runId;
      setOrch((prev) => ({
        ...(prev || {}),
        status: (r && r.status) || (r && r.ok ? "done" : "failed"),
        stage: (r && r.status) || (r && r.ok ? "done" : "failed"),
        now: (r && r.reason) || "",
        plan: (r && r.plan) || (prev && prev.plan) || [],
      }));
      pushToast(r && r.ok ? "Loop done" : `Loop ${(r && r.status) || "failed"}${r && r.reason ? ": " + r.reason : ""}`);
    } catch (e) {
      setOrch((prev) => ({ ...(prev || {}), status: "failed", now: String((e && e.message) || e) }));
      pushToast(String((e && e.message) || e));
    }
    setStatus("Ready");
  }
  async function stopLoop() {
    try { await window.ketcode.orchestrator.stop(orchRunId.current); } catch { /* already gone */ }
    setOrch((prev) => (prev ? { ...prev, status: "stopped", now: "stopped by the user" } : prev));
    setStatus("Stopped");
  }

  async function send(textOverride, opts = {}) {
    const text = (textOverride ?? box).trim();
    const curSessionId = cur?.id ?? null;
    const curStream = curSessionId ? streamsRef.current[curSessionId] ?? null : null;
    // unstick a hung previous turn in THIS chat (a dead escalate/consult must never block the composer
    // forever — Enter doing NOTHING is the "no messages come from my models" symptom).
    // Idle > 90 s with no events = the turn is stuck: abort it and send the new message.
    const streamStuck = isStreamStuck(curStream);
    if (streamStuck) {
      try { await window.ketcode.chat.stop(curStream.sessionId); } catch { /* already gone */ }
      setSessionStream(curStream.sessionId, null);
      turnBySessionRef.current.delete(curStream.sessionId);
      setStatus("Ready");
    }
    const busyHere = shouldQueueForSession(streamsRef.current, curSessionId);
    if (busyHere) {
      if (text) {
        setQueuedMsgs((q) => {
          const nextQ = [...q, { text, sessionId: curSessionId }];
          setStatus(`Queued (${nextQ.length})`);
          return nextQ;
        });
        setBox("");
      }
      return;
    }
    if (!text && !attachFiles.length) return;
    const files = attachFiles;
    if (!text && !files.length) return;
    setBox(""); setAttachFiles([]); setStatus(files.length ? "Uploading to the web AI…" : "Thinking…");
    nearBottomRef.current = true;
    userLockedRef.current = false;
    lastUserScrollAtRef.current = 0;
    let thread = cur;
    if (!thread) {
      thread = { id: `s-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, title: files.length ? (files[0].name || "Files") : text.slice(0, 40), mode, msgs: [], allowCloudImages };
      setChatTab(false);
    }
    const baseMsgs = thread.msgs ?? [];
    const turnId = `t-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    turnBySessionRef.current.set(thread.id, turnId);
    const isActiveTurn = () => turnBySessionRef.current.get(thread.id) === turnId;
    const userMsg = { r: "u", text, files: files.map((f) => ({ name: f.name, mime: f.mime, size: f.size })) };
    const botMsg = { r: "b", text: "", tools: [], userText: text, media: [] };
    const seeded = [...baseMsgs, userMsg, botMsg];
    const threadMode = thread.mode ?? mode;
    // Keep this chat's live copy so background events keep updating it while another chat is open.
    const liveThread = { id: thread.id, title: thread.title, mode: threadMode, msgs: seeded, allowCloudImages };
    liveRef.current.set(liveThread);
    setCur({ id: thread.id, title: thread.title, mode: threadMode, msgs: seeded, allowCloudImages });
    // persist IMMEDIATELY so a hung/stopped turn can never lose the message
    window.ketcode.sessions.save({ id: thread.id, title: thread.title, mode: threadMode, msgs: seeded, allowCloudImages }).then(() => refreshSessions(threadMode)).catch(() => {});
    setSessionStream(thread.id, { sessionId: thread.id, turnId, stage: files.length ? "Uploading" : "Deciding", note: "", t0: Date.now(), lastEvAt: Date.now() });
    setActiveTool((a) => (a && a.sessionId === thread.id ? null : a));
    setCompacts({ n: 0, saved: 0, pct: 0 });
    const prevOff = offBySessionRef.current.get(thread.id);
    if (prevOff) { try { prevOff(); } catch { /* already off */ } offBySessionRef.current.delete(thread.id); }
    const touchStream = (fn) => {
      const s0 = streamsRef.current[thread.id];
      if (!s0 || s0.turnId !== turnId) return;
      const next = fn(s0);
      if (next) setSessionStream(thread.id, next);
    };
    const off = window.ketcode.chat.onEvent(thread.id, (ev) => {
      if (!isActiveTurn()) return;
      if (ev.done) {
        setSessionStream(thread.id, null);
        setTasks((s2) => TL.settleWorkers(s2));
        setActiveTool((a) => (a && a.sessionId === thread.id ? null : a));
      }
      touchStream((s) => ({ ...s, lastEvAt: Date.now() }));
      if (ev.stage) touchStream((s) => ({ ...s, stage: ev.stage, note: ev.note ?? s.note }));
      if (ev.skill) touchStream((s) => ({ ...s, skill: ev.skill }));
      // V5.14.10: "Compacted Nx" badge — only a real reduction counts, skips do not
      if (ev.stage === "Compacting") {
        const c = TL.parseCompaction(ev.note);
        if (c) setCompacts((prev) => ({ n: prev.n + 1, saved: prev.saved + c.saved, pct: c.pct }));
      }
      const tokenText = ev.token ?? ev.textDelta;
      if (tokenText) {
        let batcher = batchersRef.current.get(thread.id);
        if (!batcher) {
          batcher = createTokenBatcher({
            intervalMs: 40,
            onFlush: (chunk) =>
              patchMsg(thread.id, (msgs) =>
                msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, text: m.text + chunk } : m))
              , liveThread),
          });
          batchersRef.current.set(thread.id, batcher);
        }
        batcher.push(tokenText);
      }
      if (ev.webStream) {
        const now = Date.now();
        if (ev.webStream.final || now - webStreamLastAt.current > 120) {
          webStreamLastAt.current = now;
          patchMsg(thread.id, (msgs) => msgs.map((m, i) => {
            if (i !== msgs.length - 1) return m;
            const header = `\n\n**${ev.webStream.service ?? "Web AI"} answered (exact text):**\n\n`;
            if (ev.webStream.final) {
              const base = typeof m.webStreamBase === "number" ? m.webStreamBase : m.text.length;
              const next = { ...m, text: m.text.slice(0, base) + header + ev.webStream.full + "\n\n" };
              delete next.webStreamBase;
              return next;
            }
            const base = typeof m.webStreamBase === "number" ? m.webStreamBase : m.text.length;
            return { ...m, webStreamBase: base, text: m.text.slice(0, base) + header + ev.webStream.full };
          }), liveThread);
        }
      }
      if (ev.reasoning) patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, think: (m.think ?? "") + ev.reasoning } : m)), liveThread);
      if (ev.media) patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, media: [...(m.media ?? []), ...ev.media] } : m)), liveThread);
      if (ev.autonomous || ev.subagent || (ev.tool && ev.tool.name === "task_plan")) setTasks((s2) => TL.applyEvent(s2, ev));
      if (ev.tool) {
        const te = ev.tool;
        const isLive = te.state === "running" || te.state === "asked";
        if (isLive) setActiveTool({ ...te, sessionId: thread.id, startedAt: te.startedAt ?? Date.now() });
        else setActiveTool((cur) => (cur && cur.sessionId === thread.id && (cur.id === te.id || cur.name === te.name) ? null : cur));
        const patch = isLive ? { ...te, startedAt: te.startedAt ?? Date.now() } : te;
        patchMsg(thread.id, (msgs) => msgs.map((mm, i) => {
          if (i !== msgs.length - 1) return mm;
          const tools = mm.tools ?? [];
          const j = tools.findIndex((t) => t.id === patch.id || (t.name === patch.name && t.state === "asked" && patch.state !== "asked"));
          const merged = j >= 0 ? { ...tools[j], ...patch } : patch;
          const next = j >= 0 ? tools.map((t, k) => (k === j ? merged : t)) : [...tools, merged];
          return { ...mm, tools: next };
        }), liveThread);
      }
      if (ev.tier) patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, tier: typeof ev.tier === "string" ? { id: ev.tier, model: ev.model } : ev.tier } : m)), liveThread);
      if (ev.diff) patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, diff: ev.diff } : m)), liveThread);
      if (ev.error) patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, error: ev.error } : m)), liveThread);
      if (ev.subagent) patchMsg(thread.id, (msgs) => msgs.map((m, i) => {
        if (i !== msgs.length - 1) return m;
        const list = m.agents ?? [];
        const a = ev.subagent;
        const j = list.findIndex((x) => x.id === a.id);
        const stepped = a.state === "running" && a.note !== "started" ? 1 : 0;
        const row = { id: a.id, role: a.role, task: a.task, state: a.state, note: a.note, steps: (j >= 0 ? (list[j].steps ?? 0) : 0) + stepped };
        return { ...m, agents: j >= 0 ? list.map((x, k) => (k === j ? row : x)) : [...list, row] };
      }), liveThread);
      if (ev.done) patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 && m.agents ? { ...m, agents: m.agents.map((x) => (x.state === "running" ? { ...x, state: "done" } : x)) } : m)), liveThread);
    });
    offBySessionRef.current.set(thread.id, off);
    try {
      const turnResult = await window.ketcode.chat.send({
        sessionId: thread.id, mode: threadMode, text: text || (files.length ? `Please look at my attached file(s) — ${files.map((f) => f.name).join(", ")}` : ""),
        modelId: activeModel?.id, permMode, routeMode: opts.routeMode ?? routeMode, allowCloudImages,
        files: files.map((f) => ({ name: f.name, mime: f.mime, b64: f.b64, size: f.size })),
        images: files.filter((f) => /^image\//.test(f.mime)).map((f) => ({ mime: f.mime, data: f.b64 })),
      });
      if (!isActiveTurn()) return;
      // Apply any token chunk still waiting in the batcher BEFORE reading the final list.
      flushBatcherFor(thread.id);
      const liveNow = liveRef.current.get(thread.id) || liveThread;
      let finalMsgs = liveNow.msgs ?? seeded;
      const mutated = (turnResult?.toolResults ?? []).some((t) => ["write_file", "edit_file", "run_command", "clean_laptop"].includes(t.name) && t.result && t.result.ok !== false);
      setCanUndo(mutated && turnResult?.ok !== false);
      if (curIdRef.current === thread.id) setStatus("Ready");
      // V5.14.13: keep the turn's tool receipt on the assistant message, so a later turn
      // still knows which tools really ran (the bubble itself stays clean).
      const receipt = typeof turnResult?.toolReceipt === "string" ? turnResult.toolReceipt : "";
      const receipts = Array.isArray(turnResult?.toolReceipts) && turnResult.toolReceipts.length ? turnResult.toolReceipts : undefined;
      const toolHistory = Array.isArray(turnResult?.toolHistory) && turnResult.toolHistory.length ? turnResult.toolHistory : undefined;
      if (receipt || receipts || toolHistory) {
        finalMsgs = finalMsgs.map((m, i) => (i === finalMsgs.length - 1 && m.r === "b" ? { ...m, toolReceipt: receipt || undefined, toolReceipts: receipts, toolHistory } : m));
      }
      const savedThread = { ...liveNow, id: thread.id, title: liveNow.title ?? thread.title, mode: threadMode, msgs: finalMsgs, allowCloudImages: liveNow.allowCloudImages ?? allowCloudImages };
      liveRef.current.set(savedThread);
      setCur((live) => (live?.id === thread.id ? { ...live, msgs: finalMsgs } : live));
      window.ketcode.sessions.save(savedThread).then(() => {
        if (liveRef.current.get(thread.id) === savedThread) liveRef.current.delete(thread.id);
        refreshSessions(threadMode);
      }).catch(() => {});
      const last = finalMsgs?.[finalMsgs.length - 1];
      if (curIdRef.current === thread.id && settings?.voice?.speakReplies && last?.r === "b" && last.text && !last.error) voice.speak(last.text, settings.voice);
    } catch (e) {
      if (isActiveTurn()) {
        patchMsg(thread.id, (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, error: e.message } : m)), liveThread);
        if (curIdRef.current === thread.id) setStatus("Error");
      }
    } finally {
      flushBatcherFor(thread.id);
      if (offBySessionRef.current.get(thread.id) === off) { try { off(); } catch { /* already off */ } offBySessionRef.current.delete(thread.id); }
      if (turnBySessionRef.current.get(thread.id) === turnId) {
        turnBySessionRef.current.delete(thread.id);
        setSessionStream(thread.id, null);
        if (curIdRef.current === thread.id) setStatus((st) => (st === "Error" || st === "Stopped" ? st : "Ready"));
        setApprovals({});
      }
      if (opts.refocus !== false && curIdRef.current === thread.id) boxRef.current?.focus();
    }
  }
  // V5.14.10: Pause = stop the running turn and KEEP the plan (Resume picks it up again).
  // Stop = stop the turn and put the card away. There is no separate freeze in the backend,
  // so this is exactly what both buttons do — nothing is invented.
  async function pauseTask() {
    if (orch && orch.status === "running") { await stopLoop(); return; } // the loop has no resume: Pause stops it
    setTasks((t) => ({ ...t, status: "paused" }));
    await stop();
  }
  async function stop() {
    const sid = cur?.id ?? null;
    const s = sid ? streamsRef.current[sid] ?? null : null;
    if (s) {
      flushBatcherFor(sid);
      await window.ketcode.chat.stop(sid);
      patchMsg(sid, (msgs) => (msgs ?? []).map((m, i) => (i === msgs.length - 1 && m.r === "b" ? { ...m, stopped: true } : m)));
      setActiveTool((a) => (a && a.sessionId === sid ? null : a));
      const live = liveRef.current.get(sid);
      if (live) window.ketcode.sessions.save({ id: live.id, title: live.title, mode: live.mode ?? mode, msgs: live.msgs, allowCloudImages: live.allowCloudImages }).then(() => refreshSessions(live.mode ?? mode)).catch(() => {});
      turnBySessionRef.current.delete(sid);
      const offS = offBySessionRef.current.get(sid);
      if (offS) { try { offS(); } catch { /* already off */ } offBySessionRef.current.delete(sid); }
      setSessionStream(sid, null);
    }
    voice.stopSpeaking();
    setStatus("Stopped");
  }
  function retry(msgIndex) {
    if (!cur) return;
    const m = cur.msgs[msgIndex];
    if (!m?.userText) return;
    setCur((prev) => ({ ...prev, msgs: prev.msgs.slice(0, msgIndex - 1) }));
    setTimeout(() => send(m.userText), 30);
  }
  async function onApprove(id, granted) {
    setApprovals((prev) => ({ ...prev, [id]: { ...prev[id], state: granted ? "granted" : "denied" } }));
    window.ketcode.approvals.respond(id, granted);
  }

  // markdown containers get copy buttons after each render
  useEffect(() => { attachCopyButtons(msgsRef.current); });

  // auto-scroll while streaming when near bottom — NEVER pins when idle, so you can
  // always scroll back up once the reply has finished
  useEffect(() => {
    const el = msgsRef.current;
    if (!el || !stream) return;
    if (userLockedRef.current) return;
    if (Date.now() - lastUserScrollAtRef.current < 400) return;
    if (nearBottomRef.current) el.scrollTop = el.scrollHeight;
  });
  function onScroll() {
    const el = msgsRef.current;
    if (!el) return;
    lastUserScrollAtRef.current = Date.now();
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    nearBottomRef.current = atBottom;
    userLockedRef.current = !atBottom;
    forceTick((x) => x + 1);
  }

  // ---- voice ----
  async function ensureVoiceReady() {
    // local STT needs the offline model — offer the one-time download instead of failing
    if (settings?.voice?.stt === "provider") {
      if (settings.voice.providerModelId) return true;
      pushToast("Pick a provider STT model in Settings → Voice first.");
      return false;
    }
    let st = null;
    try { st = await window.ketcode.voice.status(); } catch { /* bridge hiccup */ }
    if (st?.available) return true;
    if (st?.downloading) { pushToast(`Voice model is downloading (${Math.round((st.pct ?? 0) * 100)}%) — try again in a moment.`); return false; }
    if (!window.confirm("Voice needs its offline model once (about 40 MB from huggingface.co). Download it now? After that it works fully offline.")) return false;
    setVoiceBusy("0%");
    setStatus("Downloading voice model…");
    try {
      const r = await window.ketcode.voice.ensureModel();
      if (!r.ok) { pushToast(`Voice model download failed: ${r.error}`); return false; }
      pushToast("Voice model installed — voice input works offline now.");
      return true;
    } catch (e) {
      pushToast(`Voice model download failed: ${e.message}`);
      return false;
    } finally { setVoiceBusy(null); setStatus("Ready"); }
  }
  async function toggleMic() {
    if (recording) {
      setRecording(false);
      const { pcm } = await voice.stopRecording();
      setStatus("Transcribing…");
      try {
        const text = await voice.transcribe(pcm, { settings: settings ?? {} });
        setBox((b) => (b ? `${b} ${text}` : text));
        setStatus("Ready");
        boxRef.current?.focus();
        if (settings?.voice?.handsFree && text) send(text);
      } catch (e) { pushToast(e.message); setStatus("Ready"); }
    } else {
      if (!(await ensureVoiceReady())) return;
      try { await voice.startRecording(); setRecording(true); }
      catch (e) { pushToast(`Microphone unavailable: ${e.message}`); }
    }
  }

  const m = MODES[mode];
  const filtered = sessionLists[mode].filter((s) => !search || s.title.toLowerCase().includes(search.toLowerCase()));

  // Ctrl+K palette: search chats, or load a skill by inserting /skill-name into the box.
  const paletteCommands = useMemo(() => {
    if (!palette) return [];
    const skills = Array.isArray(palette.skills) ? palette.skills : [];
    const cmds = [
      { id: "search", label: "Search chats", hint: "Focus the session search box", run: () => { setPalette(null); setTimeout(() => document.getElementById("searchInput")?.focus(), 0); } },
      ...skills.map((sk) => ({
        id: `skill:${sk.name}`,
        label: `Load skill: ${sk.name}`,
        hint: sk.description || "",
        run: () => {
          setPalette(null);
          setBox((b) => {
            const trimmed = b.trimStart();
            if (trimmed === `/${sk.name}` || trimmed.startsWith(`/${sk.name} `)) return b;
            return `/${sk.name} ${trimmed}`;
          });
          setTimeout(() => boxRef.current?.focus(), 0);
        },
      })),
    ];
    const q = palette.query.trim().toLowerCase();
    return cmds.filter((c) => !q || c.label.toLowerCase().includes(q) || String(c.hint).toLowerCase().includes(q)).slice(0, 12);
  }, [palette]);

  // smoke hooks (packaged exe --smoke)
  useEffect(() => { window.ketcode.smoke.onBegin(() => runSmokeAssertions()); }, []);

  return (
    <>
      <div className="titlebar-drag" />
      <div className={`app${collapsed ? " collapsed" : ""}`} id="app">
        <aside className="sidebar" style={{ width: collapsed ? undefined : sidebarW, transition: isResizing ? "none" : undefined }}>
          {!collapsed && <div className="sb-resize-handle" onMouseDown={(e) => { e.preventDefault(); setIsResizing(true); const onMove = (ev) => setSidebarW(Math.min(520, Math.max(180, ev.clientX))); const onUp = () => { setIsResizing(false); document.removeEventListener("mousemove", onMove); document.removeEventListener("mouseup", onUp); }; document.addEventListener("mousemove", onMove); document.addEventListener("mouseup", onUp); }} />}
          <div className="sb-head">
            <div className="logo"><CatHead w={30} className="logo-cat" /></div>
            <div className="sb-title">Ket Code</div>
            <button className="icon-btn" id="hide" title="Hide sidebar" onClick={() => setCollapsed(true)}>❮</button>
          </div>
          <button className="btn-new" id="new" onClick={newSession}><span className="btn-new-ic">＋</span>New chat</button>
          <label className="search">
            <span className="search-ic">⌕</span>
            <input id="searchInput" placeholder="Search chats" value={search} onChange={(e) => setSearch(e.target.value)} />
            <kbd>Ctrl K</kbd>
          </label>
          <div className="sb-label"><span>Recents</span><span className="sb-count">{filtered.length}</span></div>
          <div className="sessions" id="sessions">
            {filtered.map((s) => (
              <div key={s.id} className={`sess${cur?.id === s.id ? " on" : ""}`} onClick={() => openSession(s.id)}>
                <span>{s.title}</span>
                <button className="del" title="Delete session" aria-label="Delete session"
                  onClick={(e) => { e.stopPropagation(); deleteSession(s.id); }}>×</button>
              </div>
            ))}
            {filtered.length === 0 && <div className="empty">No sessions yet</div>}
          </div>
          <div className="sb-label sb-label-suite"><span>Workspace</span></div>
          <div className="modes" id="modes">
            {MODES.map((mm, i) => (
              <button key={mm[0]} className={`mode${i === mode ? " on" : ""}`} data-i={i} onClick={() => switchMode(i)}>
                <span className="ico">{mm[1]}</span>{mm[0]}
                {i === 3 && alertsCount > 0 ? <span style={{ marginLeft: "auto", color: "var(--danger)" }}>●{alertsCount}</span> : null}
              </button>
            ))}
          </div>
          <div className="sb-foot">
            <button className="foot-btn" title="Settings" id="gear" onClick={() => setShowSettings(true)}><span className="foot-ic">⚙</span><span>Settings</span></button>
            <button id="rollbackBtn" title="Rollback to Safe Version — restore Ket's last verified working state in one click"
              onClick={async () => {
                const r = await window.ketcode.safestate.rollback();
                if (r.ok) {
                  pushToast(`Safe version restored (${r.restored} files) — restart Ket to apply`);
                  const rid = `t-${Date.now()}`;
                  setToasts((prev) => [...prev, { id: rid, msg: "Safe version restored", undo: true }]);
                  toastRefs.current[rid] = async () => { await window.ketcode.safestate.relaunch(); };
                  toastRefs.current[rid].label = "Restart now";
                  setTimeout(() => { setToasts((prev) => prev.filter((t) => t.id !== rid)); delete toastRefs.current[rid]; }, 12000);
                } else pushToast(r.error ?? "No safe version saved yet");
              }}>⟲</button>
            <span className="sb-privacy"><i className="privacy-dot" />Local · private</span>
          </div>
        </aside>

        <section className="main">
          <header className="topbar">
            <button className="icon-btn reopen" id="reopen" title="Show sidebar" onClick={() => setCollapsed(false)}>❯</button>
            <div className="tb-title"><h1 id="title">{cur ? cur.title : routine ? "Ket Routine" : "New session"}</h1></div>
            {settings?.fullAccess === true ? <button className="fa-badge" title="Full access is ON: no approval cards. Click to open Settings." onClick={() => setShowSettings(true)}><span className="fa-dot" />Full access</button> : null}
            {mode === 0 && (
              <button id="tasksBtn" className={`icon-btn${showTasks && !TL.isEmpty(tasks) ? " on" : ""}`} title="Task list — goal, steps and progress"
                onClick={() => setShowTasks((v) => !v)}>☰</button>
            )}
            {mode === 0 && (
              <button id="projectBtn" style={{ border: "1px solid var(--line)", borderRadius: "var(--radius-pill)", padding: "3px 12px", fontSize: 12, color: "var(--text-dim)" }}
                title="Project folder for Ket Code tools" onClick={async () => { const p = await window.ketcode.app.pickFolder(); if (p) setProjectDir(p); }}>
                {projectDir ? `📁 ${projectDir.split(/[\\/]/).pop()}` : "📁 Pick project"}
              </button>
            )}
            <div className="seg" id="seg" style={{ display: routine || study ? "flex" : "none" }}>
              {study ? (
                <>
                  <button className={!showStudy && !showBoard ? "" : "on"} onClick={() => { setChatTab(false); setBoardOn(false); }}>Study</button>
                  <button className={!showStudy && !showBoard ? "on" : ""} onClick={() => { setChatTab(true); setBoardOn(false); }}>Chat</button>
                </>
              ) : (
                <>
                  <button className={!showSystem ? "" : "on"} onClick={() => setChatTab(false)}>System</button>
                  <button className={showSystem ? "" : "on"} onClick={() => setChatTab(true)}>Chat</button>
                </>
              )}
            </div>
            {study ? (
              <>
                <button id="ahaBtn" className={`bb-toggle${showBoard && boardKind === "aha" ? " on" : ""}`} title="The Aha tutor — learn a topic part by part, prep an exam from your notes, or get homework hints ONE at a time (it never just gives the answer)"
                  onClick={() => { if (showBoard && boardKind === "aha") { setBoardOn(false); } else { setBoardKind("aha"); setBoardOn(true); } }}>Aha tutor</button>
                <button id="boardBtn" className={`bb-toggle${showBoard && boardKind === "chalk" ? " on" : ""}`} title="The chalk board — drop a PDF or picture, paste, ask, and the answer gets written in chalk"
                  onClick={() => { if (showBoard && boardKind === "chalk") { setBoardOn(false); } else { setBoardKind("chalk"); setBoardOn(true); } }}>{showBoard && boardKind === "chalk" ? "Chat view" : "Board"}</button>
              </>
            ) : null}
          </header>

          {showSettings ? (
            <div className="view on" id="v-settings">
              <SettingsPanel settings={settings} onSettings={setSettings} models={models} onModels={refreshModels} onClose={() => setShowSettings(false)} toast={pushToast} />
            </div>
          ) : (
            <>
              <div className={`view${showSystem ? "" : " on"}`} id="v-chat" style={{ overflow: "hidden" }}>
                <div className={`chat${cur ? "" : " on"}`} id="empty">
                  <Mascot pose={poseForAgent({ status: orch?.status, stage: orch?.stage, hasMessages: false })} w={260} className="ket" title="Hi! What should Ket Code work on?" />
                  <div className="hello" id="hello">{greet()}</div>
                  <div className="sub" id="subline">{SUBS[mode]}</div>
                  <div className="cards" id="suggs">
                    {m[3].map((c) => (
                      <button key={c[0]} className="sugg" onClick={() => { setBox(c[0]); boxRef.current?.focus(); }}>
                        <b>{c[0]}</b><span>{c[1]}</span>
                      </button>
                    ))}
                  </div>
                </div>
                <div className={`chat${cur ? " on" : ""}`} id="thread" style={{ justifyContent: "flex-start", position: "relative" }}>
                  <div className="msgs" id="msgs" ref={msgsRef} onScroll={onScroll}>
                    {(() => {
                      const { visible, hiddenCount, startIndex } = sliceVisibleMessages(cur?.msgs ?? [], 60);
                      return (
                        <>
                          {hiddenCount > 0 && (
                            <div className="msgs-window-note" style={{ textAlign: "center", opacity: 0.65, fontSize: 12, padding: "6px 0" }}>
                              Showing last {visible.length} of {(cur?.msgs ?? []).length} messages ({hiddenCount} earlier)
                            </div>
                          )}
                          {visible.map((x, idx) => {
                            const i = startIndex + idx;
                            return (
                              <Message key={i} msg={x} i={i} onRetry={retry} approvals={filterApprovalsForSession(approvals, cur?.id)} onApprove={onApprove}
                                onRollback={async () => {
                                  const r = await window.ketcode.checkpoints.undo(projectDir, cur?.id);
                                  pushToast(r.ok ? `Rolled back — project restored to ${r.restoredTo}` : (r.error || "Rollback failed"));
                                }} />
                            );
                          })}
                        </>
                      );
                    })()}
                    {stream && (
                      <div className="bot a" id="live">
                        <LiveThink stream={stream} />
                      </div>
                    )}
                  </div>
                  {!nearBottomRef.current && <button className="jump" onClick={() => { userLockedRef.current = false; lastUserScrollAtRef.current = 0; nearBottomRef.current = true; const el = msgsRef.current; if (el) el.scrollTop = el.scrollHeight; }}>↓ Bottom</button>}
                </div>
              </div>

              <div className={`view${showStudy ? " on" : ""}`} id="v-study">
                <StudyDash
                  onToast={pushToast}
                  onBoard={() => setBoardOn(true)}
                  onAsk={(t) => { setBoardOn(false); setChatTab(true); setCur(null); setTimeout(() => send(t), 30); }}
                />
              </div>

              <div className={`view${showBoard ? " on" : ""}`} id="v-board" style={{ overflow: "hidden" }}>
                {boardKind === "aha"
                  ? <AhaBoard onToast={pushToast} permMode={permMode} routeMode={routeMode} />
                  : <Blackboard onToast={pushToast} permMode={permMode} routeMode={routeMode} />}
              </div>

              <div className={`view${showSystem ? " on" : ""}`} id="v-system">
                <RoutineDash onToast={pushToast} />
              </div>

              <div className="composer-wrap" id="composerWrap" style={{ display: showSystem || showBoard ? "none" : "flex" }}
                onDragOver={(e) => { e.preventDefault(); e.currentTarget.classList.add("dropzone"); }}
                onDragLeave={(e) => e.currentTarget.classList.remove("dropzone")}
                onDrop={(e) => { e.preventDefault(); e.currentTarget.classList.remove("dropzone"); addFiles([...(e.dataTransfer?.files ?? [])]); }}
              >
                {TL.shouldShowCard(tasks, { showTasks, inChat: mode === 0 }) ? (
                  <TaskList
                    state={tasks}
                    activity={activeTool && activeTool.sessionId === cur?.id ? activeTool : null}
                    running={Boolean(stream) || Boolean(orch && orch.status === "running")}
                    collapsed={taskCollapsed}
                    onPause={pauseTask}
                    onStop={stop}
                    onResume={() => send("Resume the paused plan in .ket/current-plan.json: skip the steps that are already verified, finish the rest, and verify each one.")}
                    onCollapse={() => setTaskCollapsed(true)}
                    onExpand={() => setTaskCollapsed(false)}
                  />
                ) : null}
                <div className="composer">
                  {orch && !TL.shouldShowCard(tasks, { showTasks, inChat: mode === 0 }) ? (
                    <div className="orch-strip" id="orchStrip">
                      <div className="orch-head">
                        <Mascot pose={poseForAgent({ status: orch.status, stage: orch.stage, hasMessages: true })} w={40} cls="sm" className="orch-cat" />
                        <span className={`orch-stage${orch.status === "running" ? " live" : ""}`}>{orch.stage || "idle"}</span>
                        {orch.status === "running" ? <span className="orch-sec" aria-label="elapsed">{orchSec}s</span> : null}
                        <span className="orch-round">round {orch.round || 0}/{orch.maxRounds || 4}</span>
                        <span className="orch-note" title={orch.now || ""}>{orch.now || ""}</span>
                        {orch.status === "running"
                          ? <button className="orch-stop" id="orchStop" onClick={stopLoop}>Stop</button>
                          : <button className="orch-x" title="Hide the plan" onClick={() => setOrch(null)}>×</button>}
                      </div>
                      {Array.isArray(orch.plan) && orch.plan.length ? (
                        <div className="orch-plan">
                          {orch.plan.map((p) => (
                            <span key={p.id} className={`orch-task ${p.state || "pending"}`} title={(p.files || []).join(", ")}>
                              {p.state === "done" ? "✓ " : "• "}{p.title}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {orch.next ? <div className="orch-next">next: {orch.next}</div> : null}
                    </div>
                  ) : null}
                  {mention && mention.items.length > 0 ? (
                    <div className="mention-pop" id="mentionPop">
                      {mention.items.map((f) => (
                        <button key={f} className="mention-item" onMouseDown={(e) => { e.preventDefault(); setBox((b) => b.replace(/@([^\s@]*)$/, `@${f} `)); setMention(null); }}>
                          <span className="mono">{f}</span>
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {attachFiles.length > 0 ? (
                    <div className="attach-chips" id="attachChips">
                      {attachFiles.map((f, i) => (
                        <span key={`${f.name}-${i}`} className="attach-chip" title={`${f.name} — uploaded into the web AI chat`}>
                          {/^image\//.test(f.mime) && f.b64 ? <img src={`data:${f.mime};base64,${f.b64}`} alt={f.name} style={{ width: 24, height: 24, objectFit: "cover", borderRadius: 4 }} /> : <span className="chip-icon">{fileIcon(f.mime, f.name)}</span>}
                          <span className="chip-name">{f.name}</span>
                          <span className="chip-size">{fmtKB(f.size)}</span>
                          <button className="chip-x" title="Remove" onClick={() => removeFile(i)}>×</button>
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {attachFiles.some((f) => /^image\//.test(f.mime)) ? (
                    <label className="allow-cloud-images" style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, margin: "4px 0" }}>
                      <input id="allowCloudImages" type="checkbox" checked={allowCloudImages}
                        onChange={(e) => { const v = e.target.checked; setAllowCloudImages(v); if (cur?.id) window.ketcode.sessions.save({ id: cur.id, allowCloudImages: v }).catch(() => {}); }} />
                      Allow cloud model to read images in this chat
                    </label>
                  ) : null}
                  <div className="row1">
                    <input ref={fileInputRef} id="attachInput" type="file" multiple accept="image/*,application/pdf,text/plain,.md,.csv,.json,.js,.cjs,.py,.html,.css" style={{ display: "none" }}
                      onChange={(e) => { addFiles([...(e.target.files ?? [])]); e.target.value = ""; }} />
                    <button className="plus" id="attachBtn" title="Attach a picture or PDF — it gets uploaded into the web AI chat (Ctrl+V pastes a screenshot)" onClick={() => fileInputRef.current?.click()}>+</button>
                    <textarea id="box" ref={boxRef} rows={1} placeholder={m[2]} value={box}
                      onPaste={(e) => { const fromFiles = [...(e.clipboardData?.files ?? [])]; const fromItems = fromFiles.length ? [] : [...(e.clipboardData?.items ?? [])].filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter(Boolean); const fs = fromFiles.length ? fromFiles : fromItems; if (fs.length) { e.preventDefault(); addFiles(fs); } }}
                      onChange={(e) => {
                        const val = e.target.value;
                        setBox(val);
                        e.target.style.height = "auto";
                        e.target.style.height = `${Math.min(e.target.scrollHeight, 200)}px`;
                        const m2 = /(?:^|\s)@([^\s@]*)$/.exec(val);
                        if (m2 && mode === 0) {
                          const q = m2[1].toLowerCase();
                          setMention({ query: q, items: projectFiles.current.filter((f) => f.toLowerCase().includes(q)).slice(0, 8) });
                        } else setMention(null);
                      }}
                      onKeyDown={(e) => {
                        if (mention && mention.items.length && ["Enter", "Tab"].includes(e.key) && !e.isComposing) {
                          e.preventDefault();
                          const pick = mention.items[0];
                          setBox((b) => b.replace(/@([^\s@]*)$/, `@${pick} `));
                          setMention(null);
                          return;
                        }
                        if (e.key === "Escape" && mention) { setMention(null); return; }
                        if (ghost && ghost.suggestion && e.key === "Tab" && !mention) { e.preventDefault(); setBox(ghost.suggestion); return; }
                        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
                      }} />
                    {ghost && !mention && box.trim() && ghost.suggestion !== box ? (
                      <div className="ghost-hint">
                        <span className="ghost-text">{ghost.suggestion}</span>
                        <button className="ghost-apply" onMouseDown={(ev) => { ev.preventDefault(); setBox(ghost.suggestion); }}>Tab</button>
                      </div>
                    ) : null}
                    <button className={`mic${recording ? " rec" : ""}`} id="mic" title={voiceBusy ? `Voice model ${voiceBusy}` : recording ? "Stop and transcribe" : "Voice input"} onClick={toggleMic}>{voiceBusy ? voiceBusy : recording ? "■" : "🎙"}</button>
                    {stream
                      ? <button className="send stop" id="stop" onClick={stop}>Stop</button>
                      : <button className="send" id="send" disabled={!box.trim() && !attachFiles.length} onClick={() => send()}>Send</button>}
                  </div>
                  <div className="row2">
                    <span id="state">{status}{routeMode === "web" ? " · Web help" : routeMode === "self" ? " · Self only" : ""}</span>
                    {compacts.n > 0 ? (
                      <span className="ctx-badge" title={`Context compacted ${compacts.n} time(s) in this turn · about ${compacts.saved} tokens saved · last reduction ${compacts.pct}%`}>
                        Compacted {compacts.n}x
                      </span>
                    ) : null}
                    {canUndo && mode === 0 && !stream ? (
                      <button className="undo-btn" id="undoTask" disabled={undoing}
                        onClick={async () => {
                          setUndoing(true);
                          const r = await window.ketcode.checkpoints.undo(projectDir, cur?.id);
                          setUndoing(false); setCanUndo(false);
                          pushToast(r.ok ? `Task undone — project restored to ${r.restoredTo}` : r.error);
                        }}>↩ Undo last task</button>
                    ) : null}
                    <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
                      <button className="btn" id="dailyCoach" title="Use your saved profile and fresh web research to create one focused daily question" onClick={() => send(
                        "Be my concise daily growth coach. Use my saved profile, goals, preferences, and recent conversation to identify what matters to me now. First call news_fetch with a short query derived from my saved target (no private details) for dated Google News RSS and Hacker News items from the last 7 days. Then use web_search only if you need broader sources. Give up to 3 items with the exact returned dates and links; do not invent recency or citations. Then ask me ONE highly personalized question that helps me understand the most useful development and make progress toward my target. Finish with one realistic action I can do in 15 minutes today. Keep it encouraging, specific, and brief. If fresh sources are unavailable, say so plainly and ask a useful goal-focused question without pretending you checked the news.",
                        { routeMode: "web" },
                      )}>✦ Daily coach</button>
                      <div className="route-seg" id="routeSeg" title="Web Help = ask a free web AI first · Self = your models only, never web AI">
                        {ROUTES.map(([v, label, hint]) => (
                          <button key={v} className={routeMode === v ? "on" : ""} title={hint}
                            onClick={async () => { setRouteMode(v); await window.ketcode.settings.set({ routing: { mode: v } }); }}>{label}</button>
                        ))}
                      </div>
                      <div className="perm" id="perm" title="Plan = read-only proposal · Ask = approve each action · Auto = Ket acts">
                        {PERMS.map(([v, label]) => (
                          <button key={v} className={permMode === v ? "on" : ""} onClick={async () => { setPermMode(v); await window.ketcode.app.setPermissionMode(v); }}>{label}</button>
                        ))}
                      </div>
                      <div className="model-pick">
                        <select id="modelSel" value={modelPick} onChange={(e) => { setModelPick(e.target.value); window.ketcode.settings.set({ models: { pick: e.target.value } }); }}>
                          {models.length === 0
                            ? <option value="auto">No model</option>
                            : <>
                                <option value="auto">Auto — {models[0].name}</option>
                                {models.map((mm) => <option key={mm.id} value={mm.id}>{mm.name}</option>)}
                              </>}
                        </select>
                        <button className="add" id="addModel" title="Add a model" onClick={() => { setEditModel(null); setModal(true); }}>+ Model</button>
                        {models.length > 0 && <button className="add add-icon" onClick={() => { setEditModel(activeModel); setModal(true); }} title="Edit the selected model">Edit</button>}
                      </div>
                      <button className="orch-run" id="orchRun" disabled={!box.trim() || (orch && orch.status === "running")}
                        title="Run the loop: plan, sub-agent, review, web advice, apply, verify-or-rollback" onClick={runLoop}>Loop</button>
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}
        </section>
      </div>

      {palette && (
        <div className="palette-back" onClick={() => setPalette(null)}>
          <div className="palette" onClick={(e) => e.stopPropagation()}>
            <input autoFocus placeholder="Type a command or skill name…" value={palette.query}
              onChange={(e) => setPalette((p) => (p ? { ...p, query: e.target.value, index: 0 } : p))}
              onKeyDown={(e) => {
                if (e.key === "Escape") { e.preventDefault(); setPalette(null); return; }
                const list = paletteCommands;
                if (e.key === "ArrowDown") { e.preventDefault(); setPalette((p) => (p ? { ...p, index: Math.min(Math.max(0, list.length - 1), (p.index || 0) + 1) } : p)); return; }
                if (e.key === "ArrowUp") { e.preventDefault(); setPalette((p) => (p ? { ...p, index: Math.max(0, (p.index || 0) - 1) } : p)); return; }
                if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); const pick = list[palette.index || 0] || list[0]; if (pick) pick.run(); }
              }} />
            <div className="palette-list">
              {paletteCommands.length === 0
                ? <div className="meta" style={{ padding: 10 }}>{palette.skills.length === 0 ? "Loading skills…" : "No matching command."}</div>
                : paletteCommands.map((c, i) => (
                  <button key={c.id} className={`palette-item${i === (palette.index || 0) ? " on" : ""}`}
                    onMouseDown={(e) => { e.preventDefault(); c.run(); }}
                    onMouseEnter={() => setPalette((p) => (p ? { ...p, index: i } : p))}>
                    <span className="lbl">{c.label}</span>
                    {c.hint ? <span className="meta">{c.hint}</span> : null}
                  </button>
                ))}
            </div>
          </div>
        </div>
      )}
      {modal && <ModelDialog models={models} edit={editModel} onClose={() => setModal(false)} onSaved={refreshModels} />}
      <div className="toasts">
        {toasts.map((t) => (
          <div className="toast" id="toast" key={t.id}>
            <span id="toastmsg">{t.msg}</span>
            {t.undo && toastRefs.current[t.id] ? <button id="undo" onClick={() => { toastRefs.current[t.id]?.(); }}>{toastRefs.current[t.id].label ?? "Undo"}</button> : null}
          </div>
        ))}
      </div>
    </>
  );
}

const THINK_VERBS = ["Untangling", "Pondering", "Connecting the dots", "Working it out", "Chasing it down", "Almost there"];
/** Generic stages rotate through friendly verbs; real stages (Coding, Searching...) show as-is. */
function thinkLabel(stream) {
  const secs = Math.floor((Date.now() - (stream?.t0 ?? Date.now())) / 1000);
  const stage = stream?.stage;
  if (stage && !["Deciding", "Reasoning", "Thinking"].includes(stage)) return stage;
  return THINK_VERBS[Math.floor(secs / 5) % THINK_VERBS.length];
}

/** One row per parallel helper (spawn_subagents). */
function SubagentCard({ agents }) {
  const running = agents.filter((a) => a.state === "running").length;
  const failed = agents.filter((a) => a.state === "failed").length;
  const title = running ? `${running} of ${agents.length} helpers working` : `${agents.length} helpers finished${failed ? `, ${failed} failed` : ""}`;
  return (
    <div className="sacard">
      <div className="sa-title">{title}</div>
      {agents.map((a) => (
        <div key={a.id} className={`sa-row ${a.state}`} title={a.note || ""}>
          <span className="sa-dot"></span>
          <span className="sa-role">{a.role}</span>
          <span className="sa-task">{a.task}</span>
          <span className="sa-state">{a.state === "running" ? (a.steps ? `${a.steps} steps` : "starting") : a.state}</span>
        </div>
      ))}
    </div>
  );
}
/** Streaming indicator (shown under the streaming bot message). */
export function LiveThink({ stream }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((x) => x + 1), 500); return () => clearInterval(t); }, []);
  return (
    <div>
      <div className="think">
        <span className="orb"></span>
        <span className="word">{thinkLabel(stream)}</span>
        {stream?.skill ? <span className="skill-chip" title="Active skill for this turn">skill: {stream.skill}</span> : null}
        <span className="el">{Math.round((Date.now() - (stream?.t0 ?? Date.now())) / 1000)}s</span>
      </div>
      {stream?.note ? <div className="steps" title={stream.note}>{String(stream.note).split("\n")[0].slice(0, 160)}</div> : null}
    </div>
  );
}

/** One message row. Bot rows carry class "a" with a .body child (behaviors contract).
 *  Empty bot rows (interrupted turns) render nothing instead of a ghost bubble.
 *  V5.14.5: user rows show their attachment chips; bot rows show the media a web AI
 *  sent back (images inline, files as openable cards). */
function Message({ msg, i, onRetry, approvals, onApprove, onRollback }) {
  if (msg.r === "u") {
    if (!msg.text && !(msg.files ?? []).length) return null;
    return (
      <div className="me u">
        {(msg.files ?? []).length ? (
          <div className="attach-chips sent">
            {(msg.files ?? []).map((f, j) => (
              <span key={`${f.name}-${j}`} className="attach-chip" title="Sent into the web AI chat as a real file">
                <span className="chip-icon">{fileIcon(f.mime, f.name)}</span>
                <span className="chip-name">{f.name}</span>
                <span className="chip-size">{fmtKB(f.size)}</span>
              </span>
            ))}
          </div>
        ) : null}
        {msg.text ? <div className="u-text">{msg.text}</div> : null}
      </div>
    );
  }
  const hasContent = msg.text || msg.error || msg.stopped || msg.think || msg.tier || msg.diff || (msg.tools ?? []).length > 0 || (msg.agents ?? []).length > 0 || (msg.media ?? []).length > 0;
  if (!hasContent) return null;
  const tools = msg.tools ?? [];
  const askedApproval = Object.entries(approvals ?? {}).find(([, a]) => a.state === "asked");
  const approvalFor = (t) => (t.state === "asked" && askedApproval && askedApproval[1].name === t.name ? { id: askedApproval[0], ...askedApproval[1] } : null);
  return (
    <div className="bot a">
      {msg.tier ? <div className="msg-tier" style={{ marginBottom: 4 }}><TierPill tier={msg.tier} /></div> : null}
      {(msg.media ?? []).length ? (
        <div className="media-row">
          {(msg.media ?? []).map((m, j) => (/^image\//.test(String(m.mime))
            ? <img key={`${m.name}-${j}`} className="media-img" src={`data:${m.mime};base64,${m.b64}`} alt={m.name} title={`${m.name} — from the web AI`} />
            : <MediaFileCard key={`${m.name}-${j}`} m={m} onRetry={onRetry} i={i} />))}
        </div>
      ) : null}
      {(msg.agents ?? []).length ? <SubagentCard agents={msg.agents} /> : null}
      {tools.length ? (
        <ToolTimeline
          tools={tools}
          forceOpen={tools.some((t) => t.state === "asked")}
          renderTool={(t, j) => (
            <ToolCard key={t.id ?? j} tool={t} approval={approvalFor(t)} onApprove={onApprove} />
          )}
        />
      ) : null}
      {msg.think ? (
        <details className="thinkblock">
          <summary>thought process</summary>
          <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.think) }} />
        </details>
      ) : null}
      {msg.text ? <div className="body md" dangerouslySetInnerHTML={{ __html: renderMarkdown(msg.text) }} /> : null}
      {msg.diff ? <DiffCard diff={msg.diff} onRollback={onRollback} /> : null}
      {msg.stopped && <div className="stopped">Stopped.</div>}
      {msg.error ? (
        <div className="err">
          <span>{msg.error}</span>
          <button onClick={() => onRetry(i)}>Retry</button>
        </div>
      ) : null}
      {msg.text && !msg.error ? (
        <div className="msg-actions">
          <button onClick={() => navigator.clipboard.writeText(msg.text).catch(() => {})}>Copy</button>
          <button onClick={() => onRetry(i)}>Retry</button>
        </div>
      ) : null}
    </div>
  );
}

/** V5.14.5: a non-image file the web AI sent back — saved + opened from the chat. */
function MediaFileCard({ m }) {
  const [state, setState] = useState("");
  return (
    <div className="media-file">
      <span className="chip-icon">{fileIcon(m.mime, m.name)}</span>
      <span className="chip-name">{m.name}</span>
      <span className="chip-size">{m.mime || "file"}</span>
      <button onClick={async () => {
        setState("opening…");
        try {
          const saved = await window.ketcode.webdrop.save(m);
          if (!saved?.ok) { setState(saved?.error ?? "could not save"); return; }
          const r = await window.ketcode.webdrop.open(saved.file);
          setState(r?.ok ? "" : (r?.error || "could not open"));
          if (r?.ok) setTimeout(() => setState(""), 1500);
        } catch (e) { setState(String(e?.message ?? e)); }
      }}>{state || "Open"}</button>
      {state ? <span className="chip-size">{state}</span> : null}
    </div>
  );
}

function toolSummary(tool) {
  const a = tool.args ?? {};
  if (tool.name === "spawn_subagents") {
    let agents = a.agents;
    if (typeof agents === "string") { try { agents = JSON.parse(agents); } catch { agents = []; } }
    const n = Array.isArray(agents) ? agents.length : 0;
    return n ? `${n} helpers` : "helpers";
  }
  const v = a.path ?? a.file ?? a.command ?? a.url ?? a.question ?? a.query ?? a.prompt ?? Object.values(a).find((x) => typeof x === "string") ?? "";
  let s = String(v).replace(/\s+/g, " ").trim();
  if (s.length > 70) s = s.slice(0, 70) + "...";
  if (tool.result && tool.result.ok === false && tool.result.error) s += (s ? "  -  " : "") + String(tool.result.error).slice(0, 60);
  return s;
}

/** Collapsed by default: one line (name, short summary, state). Click for the details. */
function ToolCard({ tool, approval, onApprove }) {
  const [open, setOpen] = useState(false);
  const failed = tool.state === "done" && tool.result && tool.result.ok === false;
  const [imgUrl, setImgUrl] = useState(null); // V5.14.7: web_image returns only an imageId, fetch the picture by id
  const imgId = tool.result && tool.result.imageId;
  useEffect(() => { let live = true; if (imgId && window.ketcode && window.ketcode.webimage) { window.ketcode.webimage.get(imgId).then((r) => { if (live && r && r.dataUrl) setImgUrl(r.dataUrl); }).catch(() => {}); } return () => { live = false; }; }, [imgId]);
  const stateLabel = { asked: "waiting for approval", running: "running...", done: failed ? "failed" : "done", denied: "declined" }[tool.state] ?? tool.state;
  const show = open || Boolean(approval);
  return (
    <div className={`toolcard ${tool.state}${failed ? " failed" : ""}`}>
      <div className="t-head" onClick={() => setOpen((o) => !o)} title="Click for details">
        <span className="t-name">{tool.name}</span>
        <span className="t-sum">{toolSummary(tool)}</span>
        <span className="t-state">{stateLabel}</span>
      </div>
      {show && tool.args && Object.keys(tool.args).length ? <div className="t-args">{JSON.stringify(tool.args).slice(0, 160)}</div> : null}
      {approval ? (
        <div className="appr">
          <div className="t">Ket wants to run <span className="tool">{approval.name}</span> - approve?</div>
          <pre>{JSON.stringify(approval.args, null, 2).slice(0, 800)}</pre>
          <div className="btns">
            <button className="deny" onClick={() => onApprove(approval.id, false)}>Decline</button>
            <button className="allow" onClick={() => onApprove(approval.id, true)}>Allow</button>
          </div>
        </div>
      ) : null}
      {(tool.result?.dataUrl || imgUrl) ? <img src={tool.result?.dataUrl || imgUrl} alt="generated" style={{ maxWidth: "100%", borderRadius: 10, marginTop: 8, display: "block" }} /> : null}
      {show && tool.result ? <div className="t-result">{formatResult(tool.result).slice(0, 900)}</div> : null}
    </div>
  );
}

function formatResult(result) {
  if (result == null) return "";
  if (typeof result === "string") return result;
  if (result.error) return `✗ ${result.error}`;
  if (result.text && result.ok) return String(result.text).slice(0, 600);
  if (result.firesAt) return `✓ will fire at ${result.firesAt}`;
  if (result.summary) return result.summary;
  return JSON.stringify(result, null, 1).slice(0, 600);
}

/** --smoke: element assertions, reported to main (exit code gates the build). */
function runSmokeAssertions() {
  const fails = [];
  const need = (ok, name) => { if (!ok) fails.push(name); };
  try {
    need(document.getElementById("hide"), "#hide");
    need(document.getElementById("reopen"), "#reopen");
    need(document.getElementById("new"), "#new");
    need(document.querySelectorAll(".mode").length === 4, "4 mode buttons");
    need(document.getElementById("box") && document.getElementById("send"), "composer");
    need(document.getElementById("modelSel") && document.getElementById("addModel"), "model picker");
    // V5.14.2: the route buttons (Auto / Web help / Self) + the mic
    need(document.getElementById("routeSeg"), "#routeSeg");
    need(document.querySelectorAll("#routeSeg button").length === 3, "3 route buttons (Auto/Web/Self)");
    need(document.getElementById("mic"), "#mic");
    need(document.querySelectorAll(".sugg").length === 3, "3 suggestion cards");
  } catch (e) { fails.push(`exception: ${e.message}`); }
  setTimeout(async () => {
    try {
      // V5.14.2: Web help mode shows in the status line, and Auto comes back
      const webBtn = document.querySelector("#routeSeg button:nth-child(2)");
      if (webBtn) {
        webBtn.click();
        await new Promise((r) => setTimeout(r, 250));
        need(document.getElementById("state").innerText.toLowerCase().includes("web help"), "Web help mode shows in the status line");
        document.querySelector("#routeSeg button")?.click(); // back to Auto
        await new Promise((r) => setTimeout(r, 250));
      }
      document.getElementById("addModel").click();
      await new Promise((r) => setTimeout(r, 250));
      for (const id of ["f-name", "f-url", "f-key", "f-model", "test", "save", "cancel"]) need(document.getElementById(id), `model dialog ${id}`);
      document.getElementById("cancel").click();
      document.querySelector('.mode[data-i="3"]')?.click();
      await new Promise((r) => setTimeout(r, 500));
      need(document.querySelector("#v-system.on"), "routine opens System dashboard");
      const dash = document.getElementById("dash");
      if (dash) {
        for (const t of ["level", "system", "ai proposal"]) need(dash.innerText.toLowerCase().includes(t), `dashboard "${t}"`);
      } else need(false, "#dash");
      // V5.14.3 Phase 2: the KeT Study dashboard + the chalk Board
      document.querySelector('.mode[data-i="1"]')?.click();
      await new Promise((r) => setTimeout(r, 500));
      need(document.querySelector("#v-study.on"), "study opens the Study dashboard");
      const sdash = document.getElementById("dash-study");
      if (sdash) {
        for (const t of ["focus session", "knowledge hub", "progress", "streak"]) need(sdash.innerText.toLowerCase().includes(t), `study dashboard "${t}"`);
      } else need(false, "#dash-study");
      need(document.getElementById("boardToggle"), "#boardToggle (Open the Board)");
      document.getElementById("boardBtn")?.click();
      await new Promise((r) => setTimeout(r, 350));
      need(document.querySelector("#v-board.on"), "Board opens in place of chat");
      need(document.getElementById("blackboard"), "#blackboard renders");
      need(document.getElementById("boardBox") && document.getElementById("boardSend"), "board composer");
      document.getElementById("boardBtn")?.click();
      await new Promise((r) => setTimeout(r, 250));
      need(document.querySelector("#v-study.on"), "Board closes back to the Study dashboard");
      // V5.14.5: the Aha tutor board (topic / exam prep / homework) + the attach button
      need(document.getElementById("ahaBtn"), "#ahaBtn (Aha tutor)");
      document.getElementById("ahaBtn")?.click();
      await new Promise((r) => setTimeout(r, 350));
      need(document.querySelector("#v-board.on"), "Aha board opens");
      need(document.getElementById("ahaboard"), "#ahaboard renders");
      need(document.querySelectorAll(".aha-mode").length === 3, "3 aha modes (topic / exam / homework)");
      document.querySelector(".aha-mode")?.click();               // pick a mode -> the tutor bar appears
      await new Promise((r) => setTimeout(r, 250));
      need(Boolean(document.getElementById("ahaTopicInput")), "#ahaTopicInput (after picking a mode)");
      document.getElementById("ahaBtn")?.click();
      await new Promise((r) => setTimeout(r, 250));
      need(document.querySelector("#v-study.on"), "Aha board closes back to the Study dashboard");
      need(document.getElementById("attachBtn"), "#attachBtn (attach a picture or PDF)");
      need(document.getElementById("attachInput"), "#attachInput (the hidden file picker)");
      // V5.14.3 Phase 3: the one-click Rollback to Safe Version button
      need(document.getElementById("rollbackBtn"), "#rollbackBtn (Rollback to Safe Version)");
      // V5.14.4: the Self review card (Settings → Data) — Ket sends itself to a web AI
      document.getElementById("gear").click();
      await new Promise((r) => setTimeout(r, 400));
      need(Boolean(document.getElementById("v-settings")), "settings opens");
      const dataTab = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Data");
      need(Boolean(dataTab), "settings Data tab");
      dataTab?.click();
      await new Promise((r) => setTimeout(r, 350));
      need(document.getElementById("selfReviewBtn"), "#selfReviewBtn (Send Ket for a review)");
      const srCard = document.getElementById("selfReviewBtn")?.closest(".card");
      need(Boolean(srCard && /self review \(web ai\)/i.test(srCard.textContent)), "Self review card title");
    } catch (e) { fails.push(`exception: ${e.message}`); }
    window.ketcode.smoke.report({ ok: fails.length === 0, failures: fails });
  }, 350);
}
