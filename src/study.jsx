// KetCode V5.14.3 — Phase 2: the "KeT Study" dashboard + the Blackboard.
// The dashboard is the study command centre: focus sessions (Pomodoro/custom + the
// distraction blocker), the knowledge hub (notes, PDFs, images, pastes), flashcards
// with spaced repetition, and progress analytics (streaks, topics, weak areas,
// review schedule). The Blackboard is the chalk-on-blackboard way to ask — drop a PDF
// or a picture on it, paste text, or just ask, and the answer gets written in chalk.
// V5.14.5: the AHA BOARD — the intuitive tutor (in the spirit of ahaboard.ai): learn
// a topic part by part, prep an exam from your notes, or get homework hints ONE at a
// time (it never just hands over the answer). Dropped pictures/PDFs ride into the web
// AI chats as real uploaded files.
import React, { useCallback, useEffect, useRef, useState } from "react";

const fmtMS = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`; };
const fmtMin = (ms) => Math.round(ms / 60000);
const DAY_LBL = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Shared: read a File as base64 (no data: prefix). */
const readB64 = (file) => new Promise((res, rej) => {
  const fr = new FileReader();
  fr.onload = () => { const s = String(fr.result); res(s.slice(s.indexOf(",") + 1)); };
  fr.onerror = () => rej(new Error("read failed"));
  fr.readAsDataURL(file);
});

/** ---------------- The AHA BOARD: the intuitive tutor ---------------- */
export function AhaBoard({ onToast, permMode, routeMode }) {
  const [mode, setMode] = useState(null);        // null = the mode picker
  const [topic, setTopic] = useState("");       // what to learn (topic mode)
  const [input, setInput] = useState("");       // ask-a-question / quiz answer
  const [attempt, setAttempt] = useState("");     // homework: my attempt to check
  const [msgs, setMsgs] = useState([]);          // the board conversation
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [st, setSt] = useState({ mode: null, phase: "pick", part: 1, parts: 0, hints: 0, quizzing: false, active: false });
  const [attach, setAttach] = useState(null);     // {name, mime, b64, size} — ONE file
  const sessionRef = useRef(`aha-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const offRef = useRef(null);
  const boardRef = useRef(null);
  const fileInputRef = useRef(null);

  useEffect(() => () => { if (offRef.current) { try { offRef.current(); } catch { /* gone */ } } }, []);
  useEffect(() => { if (boardRef.current) boardRef.current.scrollTop = boardRef.current.scrollHeight; }, [msgs, busy]);

  const append = (fn) => setMsgs((prev) => fn(prev));
  const lastBotText = () => {
    for (let i = msgs.length - 1; i >= 0; i -= 1) if (msgs[i].r === "b") return String(msgs[i].text ?? "");
    return "";
  };

  const send = useCallback(async (prompt, { files = [], label = "" } = {}) => {
    const p = String(prompt ?? "").trim();
    if (!p || busy) return;
    setBusy(true); setNote("");
    setInput("");
    append((prev) => [...prev, { r: "u", text: label || p.split("\n")[0].slice(0, 160), files: files.map((f) => ({ name: f.name, mime: f.mime })) }]);
    append((prev) => [...prev, { r: "b", text: "" }]);
    if (offRef.current) { try { offRef.current(); } catch { /* gone */ } offRef.current = null; }
    const sid = sessionRef.current;
    const off = window.ketcode.chat.onEvent(sid, (ev) => {
      if (ev.token) append((prev) => prev.map((m, i) => (i === prev.length - 1 ? { ...m, text: (m.text ?? "") + ev.token } : m)));
      if (ev.note) setNote(ev.note);
      if (ev.error) append((prev) => prev.map((m, i) => (i === prev.length - 1 ? { ...m, text: (m.text ?? "") + `\n[error: ${ev.error}]` } : m)));
      if (ev.done) setBusy(false);
    });
    offRef.current = off;
    try {
      await window.ketcode.chat.send({ sessionId: sid, mode: 1, text: p, permMode, routeMode, files });
    } catch (e) {
      append((prev) => prev.map((m, i) => (i === prev.length - 1 ? { ...m, text: (m.text || "") + `\n[error: ${e.message}]` } : m)));
    } finally {
      setBusy(false);
      try { off(); } catch { /* gone */ }
      // track PART progress from the reply ("PART 3 of 6")
      setTimeout(() => {
        setMsgs((prev) => {
          let last = "";
          for (let i = prev.length - 1; i >= 0; i -= 1) if (prev[i].r === "b") { last = String(prev[i].text ?? ""); break; }
          const header = AHA.parsePartHeader(last);
          if (header) setSt((s) => ({ ...s, part: header.part, parts: header.parts }));
          const finalMsgs = prev.map((m) => ({ r: m.r, text: m.text ?? "" }));
          window.ketcode.sessions.save({ id: sid, title: `Aha — ${topic || mode || "tutor"}`, mode: 1, msgs: finalMsgs }).catch(() => {});
          return prev;
        });
      }, 60);
    }
  }, [busy, permMode, routeMode, topic, mode]);

  // ---- one attached file (picture / PDF) — rides into the web AI chat as a real file ----
  async function takeFile(f) {
    if (!f) return;
    if (f.size > 8 * 1024 * 1024) { onToast?.(`"${f.name}" is over 8 MB — too big`); return; }
    try { setAttach({ name: f.name, mime: f.type || "application/octet-stream", b64: await readB64(f), size: f.size }); onToast?.(`"${f.name}" pinned — it rides into the web AI as a real file`); }
    catch { onToast?.(`Could not read "${f.name}"`); }
  }
  async function onDrop(e) {
    e.preventDefault();
    const f = [...(e.dataTransfer?.files ?? [])][0];
    if (f) await takeFile(f);
  }

  const start = async () => {
    if (busy) return;
    if (!mode) return;
    const nextState = AHA.nextAhaState(st, { type: "start" });
    setSt({ ...nextState, mode });
    const files = attach ? [attach] : [];
    const prompt = AHA.ahaPrompt({ mode, phase: "start", topic: topic.trim(), userText: topic.trim(), hasFile: files.length > 0 });
    await send(prompt, { files, label: mode === "topic" ? `Teach me "${topic.trim() || "this"}"` : mode === "exam" ? "Walk me through my notes, key point by key point" : "Here's my homework problem — hints only, please" });
  };
  const step = async (phase, label, extra = {}) => {
    if (busy) return;
    const prompt = AHA.ahaPrompt({ mode, phase, topic: topic.trim(), part: st.part, parts: st.parts || 6, hints: st.hints, hasFile: Boolean(attach), userText: input.trim(), attempt, ...extra });
    const nextState = AHA.nextAhaState(st, { type: phase === "next" ? "next" : phase === "hint" ? "hint" : phase === "quiz" ? "quiz" : "again" });
    setSt(nextState);
    await send(prompt, { files: attach ? [attach] : [], label });
  };
  const reveal = async () => {
    if (busy) return;
    if (!window.confirm("Show the full worked solution? Try one more hint first — the hint button is right there.")) return;
    setSt(AHA.nextAhaState(st, { type: "reveal" }));
    await send(AHA.ahaPrompt({ mode, phase: "reveal" }), { files: attach ? [attach] : [], label: "I give up — walk me through the solution" });
  };

  const MODE_LBL = { topic: "Topic", exam: "Exam prep", homework: "Homework" };
  const partLbl = st.parts ? `Part ${Math.min(st.part, st.parts)} of ${st.parts}` : busy || msgs.length ? "Part 1" : "";

  return (
    <div className="aha-wrap" id="ahaboard"
      onDragOver={(e) => { e.preventDefault(); e.currentTarget.classList.add("aha-drag"); }}
      onDragLeave={(e) => e.currentTarget.classList.remove("aha-drag")}
      onDrop={onDrop}>
      <input ref={fileInputRef} type="file" accept="image/*,application/pdf" style={{ display: "none" }}
        onChange={(e) => { takeFile([...(e.target.files ?? [])][0]); e.target.value = ""; }} />
      <div className="aha-head">
        <span className="aha-title">The Aha tutor</span>
        {mode ? <span className="aha-progress">{MODE_LBL[mode]}{partLbl ? ` · ${partLbl}` : ""}{mode === "homework" && st.hints ? ` · hint ${st.hints}` : ""}</span> : null}
        <span className="aha-hint">drop a picture or PDF anywhere{attach ? " — one is pinned" : ""}</span>
        {mode ? <button className="aha-x" title="Change the mode" onClick={() => { setMode(null); setMsgs([]); setSt(AHA.ahaInitialState()); setAttach(null); setTopic(""); }}>×</button> : null}
      </div>
      {!mode ? (
        <div className="aha-picker">
          {AHA.AHA_MODES.map((m) => (
            <button key={m.id} className="aha-mode" onClick={() => { setMode(m.id); setSt({ ...AHA.ahaInitialState(), mode: m.id }); }}>
              <b>{m.name}</b>
              <span>{m.tagline}</span>
            </button>
          ))}
          <div className="aha-sub">huh? → aha! — one small part at a time, and you do the work</div>
        </div>
      ) : (
        <>
          <div className="aha-bar">
            {mode === "topic" ? (
              <input id="ahaTopicInput" placeholder="What should click today? (e.g. derivatives, recursion, photosynthesis…)" value={topic}
                onChange={(e) => setTopic(e.target.value)} disabled={busy || st.active}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); start(); } }} />
            ) : mode === "exam" ? (
              <input id="ahaTopicInput" placeholder="What's the exam on? (optional — the notes matter more)" value={topic}
                onChange={(e) => setTopic(e.target.value)} disabled={busy} />
            ) : (
              <input id="ahaTopicInput" placeholder="Type the problem — or drop/paste a picture or PDF of it" value={topic}
                onChange={(e) => setTopic(e.target.value)} disabled={busy}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); start(); } }} />
            )}
            {attach ? (
              <span className="aha-attach" title={attach.name}>
                <b>{attach.name}</b>
                <button onClick={() => setAttach(null)}>×</button>
              </span>
            ) : (
              <button className="aha-attach-btn" title="Pin a picture or PDF — it rides into the web AI chat as a real file" onClick={() => fileInputRef.current?.click()}>Pin a file</button>
            )}
            {!st.active ? <button className="btn primary" disabled={busy || (mode === "topic" && !topic.trim()) || (mode === "homework" && !topic.trim() && !attach)} onClick={start}>Start</button> : null}
          </div>
          <div className="aha-board" ref={boardRef}>
            {msgs.length === 0 ? (
              <div className="aha-empty">
                <div className="aha-title-line">{mode === "homework" ? "One hint at a time — you solve it" : mode === "exam" ? "Every key point + the classic traps, then a quiz" : "Part 1 of ~6, intuition first"}</div>
                <div className="aha-dim">{mode === "homework" ? "Drop or pin a picture of the problem, or type it. The tutor never just gives the answer." : mode === "exam" ? "Drop your notes as a PDF or picture, or paste them below. Quiz me on the shaky bits comes at the end." : "Ask me to explain any part differently whenever it doesn't click — cut in any time."}</div>
              </div>
            ) : null}
            {msgs.map((m, i) => (
              <div key={i} className={`aha-line ${m.r === "u" ? "aha-user" : "aha-bot"}`}>
                {m.files?.length ? <span className="aha-files">{(m.files ?? []).map((f) => f.name).join(", ")}</span> : null}
                {m.r === "u" ? <span className="aha-tag">you</span> : null}
                <span className="aha-text">{m.text}</span>
              </div>
            ))}
            {busy ? <div className="aha-line aha-note">{note || "the tutor is thinking…"}</div> : null}
          </div>
          <div className="aha-controls">
            {mode === "topic" ? (
              <>
                <button className="btn" disabled={busy || !st.active} onClick={() => step("next", "Next part, please")}>Next part →</button>
                <button className="btn" disabled={busy || !st.active} onClick={() => step("again", "Explain that a different way")}>Explain differently</button>
                <input placeholder="Ask a question about this…" value={input} onChange={(e) => setInput(e.target.value)} disabled={busy}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && input.trim()) { e.preventDefault(); step("ask", input.trim()); } }} />
                {input.trim() ? <button className="btn primary" disabled={busy} onClick={() => step("ask", input.trim())}>Ask</button> : null}
              </>
            ) : mode === "exam" ? (
              <>
                {!st.quizzing
                  ? <>
                      <button className="btn" disabled={busy || !st.active} onClick={() => step("next", "Next key point, please")}>Next key point →</button>
                      <button className="btn primary" disabled={busy || !st.active} onClick={() => step("quiz", "Quiz me on the shaky bits")}>Quiz me</button>
                    </>
                  : <span className="aha-quiztag">quiz time — answer below</span>}
                <input placeholder={st.quizzing ? "Your answer…" : "A question about this point…"} value={input} onChange={(e) => setInput(e.target.value)} disabled={busy}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && input.trim()) { e.preventDefault(); step(st.quizzing ? "answer" : "ask", input.trim(), st.quizzing ? { attempt: input.trim() } : {}); } }} />
                {input.trim() ? <button className="btn primary" disabled={busy} onClick={() => step(st.quizzing ? "answer" : "ask", input.trim(), st.quizzing ? { attempt: input.trim() } : {})}>{st.quizzing ? "Answer" : "Ask"}</button> : null}
              </>
            ) : (
              <>
                <button className="btn" disabled={busy || !st.active} onClick={() => step("hint", `Hint ${st.hints + 1}, please`)}>Another hint</button>
                <input placeholder="Your attempt (the tutor checks it step by step)…" value={attempt} onChange={(e) => setAttempt(e.target.value)} disabled={busy}
                  onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing && attempt.trim()) { e.preventDefault(); step("check", "Check my attempt"); } }} />
                {attempt.trim() ? <button className="btn primary" disabled={busy} onClick={() => step("check", "Check my attempt")}>Check it</button> : null}
                <button className="btn danger" disabled={busy || !st.active} onClick={reveal} title="Only when you truly give up — the hints are right there">Show solution</button>
              </>
            )}
          </div>
        </>
      )}
    </div>
  );
}

// the pure tutor engine (electron/ahaboard.cjs): the same prompts the tests check
const AHA = {
  AHA_MODES: [
    { id: "topic", name: "Topic", tagline: "Learn a topic until it clicks — one small part at a time" },
    { id: "exam", name: "Exam prep", tagline: "Your notes, every key point, the classic traps — then a quiz" },
    { id: "homework", name: "Homework", tagline: "One hint at a time — you solve it, the board guides" },
  ],
  parsePartHeader(text) {
    const m = /PART\s+(\d+)\s*(?:OF|\/)\s*(\d+)/i.exec(String(text ?? ""));
    if (!m) return null;
    return { part: Math.max(1, parseInt(m[1], 10) || 1), parts: Math.min(8, Math.max(1, parseInt(m[2], 10) || 1)) };
  },
  ahaInitialState() { return { mode: null, phase: "pick", part: 1, parts: 0, hints: 0, quizzing: false, active: false }; },
  nextAhaState(state, event) {
    const s = { ...this.ahaInitialState(), ...(state ?? {}) };
    switch (event?.type) {
      case "start": return { ...s, active: true, phase: "teaching", part: 1, parts: 0, hints: 0, quizzing: false };
      case "next": return s.active ? { ...s, phase: "teaching", part: Math.min((s.part ?? 1) + 1, s.parts || 8) } : s;
      case "quiz": return s.active ? { ...s, phase: "quiz", quizzing: true } : s;
      case "hint": return (s.mode === "homework" && s.active) ? { ...s, hints: (s.hints ?? 0) + 1, phase: "hinting" } : s;
      case "reveal": return (s.mode === "homework" && s.active) ? { ...s, phase: "revealed" } : s;
      case "reset": return this.ahaInitialState();
      default: return s;
    }
  },
};

/** ---------------- The blackboard: chalk on a board, not a chat ---------------- */
export function Blackboard({ onToast, permMode, routeMode }) {
  const [msgs, setMsgs] = useState([]);        // {r:'u'|'b', text, images?}
  const [box, setBox] = useState("");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [dropMsg, setDropMsg] = useState(null); // "Reading that PDF…" while extracting
  const sessionRef = useRef(`sb-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
  const boardRef = useRef(null);
  const offRef = useRef(null);

  useEffect(() => () => { if (offRef.current) { try { offRef.current(); } catch { /* gone */ } } }, []);
  useEffect(() => { if (boardRef.current) boardRef.current.scrollTop = boardRef.current.scrollHeight; }, [msgs, busy]);

  const append = (fn) => setMsgs((prev) => fn(prev));

  const send = useCallback(async (text, images = null, files = []) => {
    const t = String(text ?? "").trim();
    if (!t || busy) return;
    setBox(""); setBusy(true); setNote("");
    append((prev) => [...prev, { r: "u", text: t, images }]);
    append((prev) => [...prev, { r: "b", text: "" }]);
    if (offRef.current) { try { offRef.current(); } catch { /* gone */ } offRef.current = null; }
    const sid = sessionRef.current;
    const off = window.ketcode.chat.onEvent(sid, (ev) => {
      if (ev.token) append((prev) => prev.map((m, i) => (i === prev.length - 1 ? { ...m, text: (m.text ?? "") + ev.token } : m)));
      if (ev.note) setNote(ev.note);
      if (ev.error) append((prev) => prev.map((m, i) => (i === prev.length - 1 ? { ...m, text: (m.text ?? "") + `\n[error: ${ev.error}]` } : m)));
      if (ev.done) setBusy(false);
    });
    offRef.current = off;
    try {
      // V5.14.5: files ride into the web AI chat as REAL uploads (images still go to
      // the local models natively as before)
      await window.ketcode.chat.send({ sessionId: sid, mode: 1, text: t, permMode, routeMode, images, files });
    } catch (e) {
      append((prev) => prev.map((m, i) => (i === prev.length - 1 ? { ...m, text: (m.text || "") + `\n[error: ${e.message}]` } : m)));
    } finally {
      setBusy(false);
      try { off(); } catch { /* gone */ }
      // the board's turns are normal study sessions — they persist and appear in the list
      const finalMsgs = [];
      setMsgs((prev) => {
        for (const m of prev) if (m.r === "u" || (m.text ?? "").trim()) finalMsgs.push({ r: m.r, text: m.text ?? "" });
        return prev;
      });
      setTimeout(() => { window.ketcode.sessions.save({ id: sid, title: `Board — ${t.slice(0, 36)}`, mode: 1, msgs: finalMsgs }).catch(() => {}); }, 60);
    }
  }, [busy, permMode, routeMode]);

  // ---- drop a PDF / picture, or paste (readB64 is the shared module-level helper) ----
  const readAsBase64 = readB64;

  async function onDrop(e) {
    e.preventDefault();
    const files = [...(e.dataTransfer?.files ?? [])];
    if (files.length === 0) return;
    const f = files[0];
    try {
      if (f.type === "application/pdf" || /\.pdf$/i.test(f.name)) {
        setDropMsg(`Reading "${f.name}"…`);
        const base64 = await readAsBase64(f);
        const r = await window.ketcode.study.extractPdf(base64, f.name.replace(/\.pdf$/i, ""));
        setDropMsg(null);
        if (!r.ok) { onToast?.(r.error); setBox(`Please explain this PDF I could not read automatically: "${f.name}"`); return; }
        onToast?.(`Added "${r.material.title}" (${r.chars.toLocaleString()} characters)`);
        const excerpt = (r.material.text ?? "").slice(0, 6000);
        // V5.14.5: the real PDF also rides into the web AI chat as an uploaded file
        await send(`Please help me study this material — give me a clear summary, the key points as a short list, and 3 things worth remembering.\n\nMaterial: "${r.material.title}"\n\n${excerpt}`, null, [{ name: f.name, mime: "application/pdf", b64: base64, size: f.size }]);
      } else if (f.type.startsWith("image/")) {
        setDropMsg(`Reading "${f.name}"…`);
        const data = await readAsBase64(f);
        setDropMsg(null);
        // V5.14.5: the image also rides into the web AI chat as a real uploaded file
        onToast?.(`Picture pinned to the board — Ket will look at it`);
        await send(`Please look at this picture and explain what it shows — clearly and completely, like a good teacher.`, [{ mime: f.type, data }], [{ name: f.name, mime: f.type, b64: data, size: f.size }]);
      } else {
        onToast?.("The board takes PDFs, pictures and pasted text");
      }
    } catch (err) {
      setDropMsg(null);
      onToast?.(`Could not read that file: ${err.message ?? err}`);
    }
  }

  const lastBot = msgs.length && msgs[msgs.length - 1].r === "b" ? msgs[msgs.length - 1] : null;
  return (
    <div className="bb-wrap" id="blackboard">
      <div className="bb-hint">Drop a PDF or picture anywhere on the board · or paste text · then ask</div>
      <div
        className="bb-board"
        ref={boardRef}
        onDragOver={(e) => { e.preventDefault(); e.currentTarget.classList.add("bb-drag"); }}
        onDragLeave={(e) => e.currentTarget.classList.remove("bb-drag")}
        onDrop={onDrop}
      >
        {msgs.length === 0 && (
          <div className="bb-empty">
            <div className="bb-title">KeT Study — the board</div>
            <div className="bb-sub">Ask anything. Drop a PDF or a picture on the board, paste your notes, or type below.</div>
            <div className="bb-sub chalk-dim">answers get written here in chalk</div>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={`bb-line ${m.r === "u" ? "bb-user" : "bb-bot"}`}>
            {m.images?.length ? (
              <div className="bb-photos">
                {m.images.map((img, j) => <img key={j} src={`data:${img.mime};base64,${img.data}`} alt="pinned" />)}
              </div>
            ) : null}
            {m.r === "u" ? <span className="bb-tag">you</span> : null}
            <span className="bb-text">{chalkText(m.text)}</span>
            {busy && m.r === "b" && i === msgs.length - 1 ? <span className="bb-cursor">✎</span> : null}
          </div>
        ))}
        {busy && !lastBot?.text ? <div className="bb-line bb-note">{note || "Ket is thinking…"}</div> : null}
        {dropMsg ? <div className="bb-line bb-note">{dropMsg}</div> : null}
      </div>
      <div className="bb-composer">
        <textarea
          id="boardBox"
          className="bb-input"
          rows={1}
          placeholder="Ask the board… (Enter to write, Shift+Enter for a new line, Ctrl+V to paste notes)"
          value={box}
          onChange={(e) => { setBox(e.target.value); e.target.style.height = "auto"; e.target.style.height = `${Math.min(e.target.scrollHeight, 120)}px`; }}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(box); } }}
          disabled={busy}
        />
        <button id="boardSend" className="bb-send" disabled={busy || !box.trim()} onClick={() => send(box)}>Write it</button>
      </div>
    </div>
  );
}

/** Markdown tokens would look wrong in chalk — keep it plain and readable. */
function chalkText(t) {
  return String(t ?? "")
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-z]*\n?/gi, "").trim())
    .replace(/[*_#>`]/g, "")
    .replace(/^\s*[-•]\s/gm, "· ");
}

/** ---------------- The dashboard ---------------- */
export function StudyDash({ onToast, onAsk, onBoard }) {
  const [snap, setSnap] = useState(null);
  const [clock, setClock] = useState(null);
  const [topic, setTopic] = useState("");
  const [form, setForm] = useState(null);           // new-note form
  const [openMat, setOpenMat] = useState(null);    // expanded material id
  const [review, setReview] = useState(null);      // {queue, i, flipped}
  const [cfgOpen, setCfgOpen] = useState(false);
  const tickRef = useRef(null);

  const refresh = useCallback(async () => {
    try { setSnap(await window.ketcode.study.snapshot()); } catch { /* booting */ }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    clearInterval(tickRef.current);
    tickRef.current = setInterval(() => {
      window.ketcode.study.snapshot().then((s) => {
        setSnap(s);
        if (s.active) {
          const c = s.config;
          const cycleMs = (s.active.plannedMin + s.active.breakMin) * 60000;
          const elapsed = Date.now() - s.active.startMs;
          const inCycle = elapsed % cycleMs;
          const phase = inCycle < s.active.plannedMin * 60000 ? "focus" : "break";
          setClock({
            phase, cycle: Math.floor(elapsed / cycleMs) + 1,
            leftMs: phase === "focus" ? s.active.plannedMin * 60000 - inCycle : cycleMs - inCycle,
          });
        } else setClock(null);
      }).catch(() => {});
    }, 1000);
    return () => clearInterval(tickRef.current);
  }, []);

  if (!snap) return <div className="study-dash" id="dash-study"><div className="meta">Loading the study dashboard…</div></div>;
  const c = snap.config;

  async function startSession() {
    await window.ketcode.study.startSession({ topic: topic.trim() || "Study", focusMin: c.focusMin, breakMin: c.breakMin });
    setTopic(""); refresh();
  }
  async function endSession(completed) {
    await window.ketcode.study.endSession({ completed });
    onToast?.(completed ? `Session booked — nice work` : "Session ended");
    refresh();
  }

  async function startReview() {
    const due = await window.ketcode.study.dueCards();
    if (!due.length) { onToast?.("Nothing due right now — add cards or come back tomorrow"); return; }
    setReview({ queue: due, i: 0, flipped: false });
  }
  async function grade(quality) {
    const card = review.queue[review.i];
    await window.ketcode.study.gradeCard(card.id, quality);
    const nextI = review.i + 1;
    if (nextI >= review.queue.length) { setReview(null); onToast?.("Review done — see you at the next due day"); }
    else setReview({ queue: review.queue, i: nextI, flipped: false });
    refresh();
  }

  return (
    <div className="study-dash" id="dash-study">
      <div className="study-hero">
        <div className="study-stat"><b id="stStreak">{snap.streak}</b><span>day streak</span></div>
        <div className="study-stat"><b id="stToday">{fmtMin(snap.today.focusMs)}</b><span>min focused today</span></div>
        <div className="study-stat"><b id="stDue">{snap.dueCount}</b><span>cards due</span></div>
        <div className="study-stat"><b>{snap.cardsTotal}</b><span>cards total</span></div>
        <button className="bb-open" id="boardToggle" onClick={onBoard}>Open the Board</button>
      </div>

      <div className="study-grid">
        {/* ---- Session & Focus Manager ---- */}
        <section className="study-card" id="focusCard">
          <h3>Focus session</h3>
          {snap.active ? (
            <>
              <div className={`focus-clock ${clock?.phase === "break" ? "break" : ""}`} id="focusClock">
                {clock ? fmtMS(clock.leftMs) : fmtMS(snap.active.plannedMin * 60000)}
              </div>
              <div className="meta" style={{ marginTop: 4 }}>
                {snap.active.topic} · {clock ? `${clock.phase === "focus" ? "focus" : "break"} #${clock.cycle}` : "starting…"} · {snap.active.plannedMin}/{snap.active.breakMin} min
              </div>
              <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                <button className="btn primary" onClick={() => endSession(true)}>Done — book it</button>
                <button className="btn" onClick={() => endSession(false)}>End early</button>
              </div>
              {c.blockerEnabled && (c.blockedSites ?? []).length > 0 ? (
                <div className="focus-block" style={{ marginTop: 10 }}>
                  <b>Distraction blocker on</b> — stay out of: {(c.blockedSites).join(", ")}
                </div>
              ) : null}
            </>
          ) : (
            <>
              <div style={{ display: "flex", gap: 8 }}>
                <input id="focusTopic" placeholder="What are you studying?" value={topic} onChange={(e) => setTopic(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") startSession(); }} style={{ flex: 1 }} />
                <button className="btn primary" onClick={startSession}>Start</button>
              </div>
              <div className="meta" style={{ marginTop: 8 }}>Pomodoro: {c.focusMin} min focus · {c.breakMin} min break · long break {c.longBreakMin} min after {c.cyclesBeforeLongBreak} cycles</div>
              <button className="linklike" onClick={() => setCfgOpen(!cfgOpen)}>{cfgOpen ? "hide settings" : "change timings + blocker"}</button>
              {cfgOpen ? (
                <div className="focus-cfg">
                  <CfgRow label="Focus (min)" value={c.focusMin} onChange={(v) => window.ketcode.study.configSet({ focusMin: v }).then(refresh)} min={5} max={180} />
                  <CfgRow label="Break (min)" value={c.breakMin} onChange={(v) => window.ketcode.study.configSet({ breakMin: v }).then(refresh)} min={1} max={60} />
                  <CfgRow label="Long break (min)" value={c.longBreakMin} onChange={(v) => window.ketcode.study.configSet({ longBreakMin: v }).then(refresh)} min={5} max={90} />
                  <label className="chk">
                    <input type="checkbox" checked={c.blockerEnabled === true} onChange={(e) => window.ketcode.study.configSet({ blockerEnabled: e.target.checked }).then(refresh)} />
                    Distraction blocker — show my blocklist while a session runs
                  </label>
                  <input
                    id="blockList" placeholder="Sites to avoid, comma separated (youtube.com, x.com)"
                    defaultValue={(c.blockedSites ?? []).join(", ")}
                    onBlur={(e) => window.ketcode.study.configSet({ blockedSites: e.target.value.split(",").map((s) => s.trim()).filter(Boolean) }).then(refresh)}
                  />
                </div>
              ) : null}
            </>
          )}
        </section>

        {/* ---- Knowledge & Material Hub ---- */}
        <section className="study-card" id="materialHub">
          <h3>Knowledge hub
            <button className="dn" onClick={() => setForm({ title: "", text: "" })}>+ Note</button>
          </h3>
          {form ? (
            <div className="note-form">
              <input id="noteTitle" placeholder="Title (e.g. MAT125 — derivatives)" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
              <textarea id="noteText" rows={4} placeholder="Paste or write your notes here…" value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} />
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn primary" onClick={async () => {
                  if (!form.title.trim()) return;
                  await window.ketcode.study.addMaterial({ kind: "note", title: form.title, text: form.text });
                  setForm(null); refresh();
                }}>Save note</button>
                <button className="btn" onClick={() => setForm(null)}>Cancel</button>
              </div>
            </div>
          ) : null}
          <div className="mat-list" id="matList">
            {snap.materials.length === 0 && <div className="meta">No materials yet — add a note, or drop a PDF onto the Board.</div>}
            {snap.materials.slice(0, 8).map((m) => (
              <div key={m.id} className={`mat-row${openMat === m.id ? " open" : ""}`}>
                <div className="mat-head">
                  <span className={`mat-kind ${m.kind}`}>{m.kind === "pdf" ? "PDF" : m.kind === "image" ? "PIC" : m.kind === "summary" ? "SUM" : "NOTE"}</span>
                  <span className="mat-title">{m.title}</span>
                  <span className="meta">{(m.text ?? "").length.toLocaleString()} chars</span>
                  <button className="mat-x" title="Delete" onClick={async () => { await window.ketcode.study.deleteMaterial(m.id); refresh(); }}>×</button>
                </div>
                {openMat === m.id ? <div className="mat-body">{(m.text ?? "").slice(0, 1200)}{(m.text ?? "").length > 1200 ? "…" : ""}</div> : null}
                <div className="mat-actions">
                  <button className="linklike" onClick={() => setOpenMat(openMat === m.id ? null : m.id)}>{openMat === m.id ? "close" : "read"}</button>
                  <button className="linklike" onClick={() => onAsk(`Please explain my study material "${m.title}" — a clear summary, the key points, and 3 questions a teacher could ask about it. Here is the material:\n"""\n${(m.text ?? "").slice(0, 6000)}\n"""`)}>explain it</button>
                  <button className="linklike" onClick={() => onAsk(`Please turn my study material "${m.title}" into flashcards — make 5-8 cards with precise question fronts and short answer backs, then save them with study_add_cards. Here is the material:\n"""\n${(m.text ?? "").slice(0, 6000)}\n"""`)}>make cards</button>
                  <button className="linklike" onClick={() => onAsk(`Please quiz me from my study material "${m.title}" — one question at a time, wait for my answer, then tell me if I was right before the next one. Here is the material:\n"""\n${(m.text ?? "").slice(0, 6000)}\n"""`)}>quiz me</button>
                </div>
              </div>
            ))}
          </div>
        </section>

        {/* ---- Progress & Analytics ---- */}
        <section className="study-card" id="progressCard">
          <h3>Progress</h3>
          <div className="spark14">
            {snap.last14.map((d) => (
              <div key={d.day} className="spark-col" title={`${d.day}: ${fmtMin(d.focusMs)} min focused, ${d.cards} cards`}>
                <div className="spark-bar" style={{ height: `${Math.min(100, (d.focusMs / 60000 / 60) * 100 + (d.focusMs > 0 ? 6 : 0))}%` }} />
                <span>{DAY_LBL[new Date(d.day).getDay()]?.[0] ?? ""}</span>
              </div>
            ))}
          </div>
          <div className="meta" style={{ marginTop: 6 }}>last 14 days · focus minutes</div>
          {snap.weakAreas.length > 0 ? (
            <div style={{ marginTop: 10 }}>
              <b className="weak-h">Weak areas</b>
              {snap.weakAreas.map((w) => (
                <div key={w.topic} className="weak-row">
                  <span>{w.topic}</span>
                  <span className="meta">{Math.round(w.rate * 100)}% missed ({w.reviews} reviews)</span>
                  <button className="linklike" onClick={() => onAsk(`I keep missing ${w.topic} in reviews (${Math.round(w.rate * 100)}% wrong). Please teach it to me properly — simple explanation first, then a worked example, then 3 practice questions with answers.`)}>fix it</button>
                </div>
              ))}
            </div>
          ) : null}
          <div style={{ marginTop: 10 }}>
            <b className="weak-h">Review schedule</b>
            {snap.schedule.map((s) => (
              <div key={s.day} className="sched-row">
                <span>{s.day}</span><span className="meta">{s.due} due{s.overdue ? ` (+${s.overdue} overdue)` : ""}</span>
              </div>
            ))}
          </div>
          {snap.dueCount > 0 && !review ? (
            <button className="btn primary" style={{ marginTop: 10 }} onClick={startReview}>Review {snap.dueCount} due card{snap.dueCount > 1 ? "s" : ""}</button>
          ) : null}
        </section>
      </div>

      {/* ---- flashcard review ---- */}
      {review ? (
        <div className="fc-overlay" id="fcOverlay">
          <div className="fc-card" onClick={() => setReview({ ...review, flipped: !review.flipped })}>
            <div className="fc-count">{review.i + 1} / {review.queue.length}</div>
            {!review.flipped ? (
              <div className="fc-face"><div className="fc-label">question</div><div className="fc-text">{review.queue[review.i].front}</div><div className="meta">click to flip</div></div>
            ) : (
              <div className="fc-face"><div className="fc-label">answer</div><div className="fc-text">{review.queue[review.i].back}</div></div>
            )}
          </div>
          <div className="fc-btns">
            <button className="btn" onClick={() => grade(1)}>Missed it</button>
            <button className="btn primary" onClick={() => grade(5)}>Got it</button>
          </div>
          <button className="linklike fc-close" onClick={() => setReview(null)}>close review</button>
        </div>
      ) : null}
    </div>
  );
}

function CfgRow({ label, value, onChange, min, max }) {
  return (
    <label className="cfg-row">
      <span>{label}</span>
      <input type="number" min={min} max={max} defaultValue={value}
        onBlur={(e) => { const v = Number(e.target.value); if (v >= min && v <= max && v !== value) onChange(v); }} />
    </label>
  );
}
