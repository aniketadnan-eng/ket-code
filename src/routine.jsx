// KetCode V5 — Routine System home. Order: profile → reset → DAILY QUESTS (quick activity
// input at the top of the list) → Now/Next → Alerts + System → AI proposal → completion
// chart → the full weekly timetable at the bottom. TimetableGrid renders the whole week
// (Sat → Fri) from the real template, course-coloured, with per-cell add/delete.
import React, { useEffect, useRef, useState } from "react";

const DAY_ABBR = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];
const DAY_COLS = [
  { day: 6, name: "Sat" }, { day: 0, name: "Sun" }, { day: 1, name: "Mon" }, { day: 2, name: "Tue" },
  { day: 3, name: "Wed" }, { day: 4, name: "Thu" }, { day: 5, name: "Fri" },
];
const COURSE_COLORS = {
  MAT125: { text: "#c084fc", bg: "rgba(192,132,252,.16)", border: "rgba(192,132,252,.5)" },
  CSE173: { text: "#60a5fa", bg: "rgba(96,165,250,.16)", border: "rgba(96,165,250,.5)" },
  ENG111: { text: "#34d399", bg: "rgba(52,211,153,.16)", border: "rgba(52,211,153,.5)" },
};
function courseColor(title, category) {
  const t = String(title).toUpperCase();
  for (const key of Object.keys(COURSE_COLORS)) if (t.includes(key)) return COURSE_COLORS[key];
  if (category === "workout") return { text: "#fb923c", bg: "rgba(251,146,60,.16)", border: "rgba(251,146,60,.5)" };
  if (category === "review") return { text: "#facc15", bg: "rgba(250,204,21,.14)", border: "rgba(250,204,21,.45)" };
  return { text: "#c9c9c9", bg: "rgba(255,255,255,.06)", border: "rgba(255,255,255,.18)" };
}
function pad(n) { return String(Math.floor(n)).padStart(2, "0"); }
const fmtClock = (min) => `${Math.floor(min / 60) % 12 || 12}:${pad(min % 60)} ${min < 720 ? "AM" : "PM"}`;
function fmtHMS(sec) { return `${pad(sec / 3600)}:${pad((sec % 3600) / 60)}:${pad(sec % 60)}`; }
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ATTR = { workout: ["STR", "var(--danger)"], class: ["COURSE", "var(--blue)"], study: ["INT", "var(--blue)"], review: ["INT", "var(--teal)"], exam: ["EXAM", "var(--danger)"], break: ["REST", "var(--text-faint)"], other: ["TASK", "var(--text-dim)"] };

/** The full weekly grid — sits at the bottom of the System home. */
export function TimetableGrid({ dash, onChanged }) {
  const [form, setForm] = useState(null);
  const refresh = onChanged;
  const slots = dash.template ?? [];

  // group slots into visual rows: same start time, or same category starting within 60 min
  const starts = [...new Set(slots.map((s) => s.startMin))].sort((a, b) => a - b);
  const rows = [];
  for (const start of starts) {
    const last = rows[rows.length - 1];
    const sameCat = last && slots.some((s) => s.startMin === start && slots.some((p) => p.startMin === last.startMin && p.category === s.category && start - last.startMin <= 60));
    if (last && sameCat) last.ends = Math.max(last.ends, start + Math.max(...slots.filter((s) => s.startMin === start).map((s) => s.durMin)));
    else rows.push({ startMin: start, ends: start + Math.max(...slots.filter((s) => s.startMin === start).map((s) => s.durMin)) });
  }
  const rowLabel = (r) => {
    const rowSlots = slots.filter((s) => s.startMin >= r.startMin && s.startMin < r.ends && s.startMin - r.startMin < 90);
    const cats = [...new Set(rowSlots.map((s) => s.category))];
    const range = `${fmtClock(r.startMin)} – ${fmtClock(r.ends)}`;
    if (cats.length === 1 && cats[0] === "workout") return <><b className="tt-lab workout">WORKOUT</b><span>{range}</span></>;
    if (cats.length === 1 && cats[0] === "study" && r.startMin >= 1020 && r.startMin < 1140) return <><b className="tt-lab study">HOME STUDY</b><span>after workout · 60–90 min</span></>;
    if (cats.length === 1 && cats[0] !== "review" && r.startMin >= 1140) return <><b className="tt-lab study">EVENING STUDY</b><span>after dinner</span></>;
    return <span className="tt-range">{range}</span>;
  };
  const cellSlots = (r, day) => slots.filter((s) => s.day === day && s.startMin >= r.startMin && s.startMin < r.ends && s.startMin - r.startMin < 90);

  return (
    <>
      <div className="tt-head">
        <h3 style={{ margin: 0 }}>Class + Workout + Study Routine <span className="meta">· NSU Fall 2026 · CSE173 45% | MAT125 35% | ENG111 20%</span></h3>
        <button className="dn" onClick={() => setForm({ day: 6, dayName: "Sat", startMin: 990, time: fmtClock(990), title: "" })}>+ Slot</button>
      </div>
      <div className="tt-grid-card">
        <div className="tt-grid">
          <div className="tt-row tt-header">
            <div className="tt-time lbl">Time</div>
            {DAY_COLS.map((d) => <div key={d.day} className="tt-col-head">{d.name}</div>)}
          </div>
          {rows.map((r) => (
            <div key={r.startMin} className="tt-row">
              <div className="tt-time">{rowLabel(r)}</div>
              {DAY_COLS.map((d) => {
                const cell = cellSlots(r, d.day);
                return (
                  <div key={d.day} className="tt-cell">
                    {cell.map((s) => {
                      const c = courseColor(s.title, s.category);
                      return (
                        <div key={s.id} className="tt-block" style={{ background: c.bg, borderColor: c.border }}>
                          <div className="tt-block-title" style={{ color: c.text }}>{s.title}</div>
                          {s.sub ? <div className="tt-block-sub">{s.sub}</div> : null}
                          {s.category !== "class" ? <div className="tt-block-sub">{s.durMin} min</div> : null}
                          <button className="tt-del" title="Delete this slot" onClick={async () => { await window.ketcode.routine.deleteTemplate(s.id); refresh(); }}>×</button>
                        </div>
                      );
                    })}
                    {cell.length === 0 ? (
                      <button className="tt-add" title="Add a slot here" onClick={() => setForm({ day: d.day, dayName: d.name, startMin: r.startMin, title: "", time: fmtClock(r.startMin) })}>+</button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
        <div className="meta tt-foot">
          Workout sessions: 4:30–5:00 PM • Monday, Tuesday, Thursday and Saturday.<br />
          Each exercise: 3–4 rounds, 8–15 reps, stop 1–2 reps before failure, rest 60–90 sec. Write your reps in a notebook and beat them next week.
        </div>
      </div>
      {form ? (
        <div style={{ marginTop: 12 }}>
          <h3 style={{ margin: "0 0 8px" }}>New slot — {form.dayName} at {form.time}</h3>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input placeholder="Title (MAT125, Gym…)" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} style={{ flex: 1, minWidth: 180 }} />
            <input placeholder="Minutes (60)" type="number" value={form.dur ?? ""} onChange={(e) => setForm({ ...form, dur: Number(e.target.value) })} style={{ width: 110 }} />
            <button className="btn primary" onClick={async () => {
              if (!form.title.trim()) return;
              try {
                await window.ketcode.routine.addTask({ title: form.title, time: form.time, duration_min: form.dur || undefined, repeat_weekly: true });
                setForm(null); refresh();
              } catch { /* invalid input */ }
            }}>Add to timetable</button>
            <button className="btn" onClick={() => setForm(null)}>Cancel</button>
          </div>
          <div className="meta" style={{ marginTop: 6 }}>Repeats every week on {form.dayName}.</div>
        </div>
      ) : null}
    </>
  );
}

/** The System home. One store in main; every action re-renders from a fresh snapshot. */
export function RoutineDash({ onToast }) {
  const [dash, setDash] = useState(null);
  const [alerts, setAlerts] = useState([]);
  const [left, setLeft] = useState(null);
  const [resetIn, setResetIn] = useState("");
  const [nowTxt, setNowTxt] = useState("");
  const [selectedDay, setSelectedDay] = useState(0);   // 0 = today, 1..6 = weekday template
  const [newTask, setNewTask] = useState(null);
  const [newAlert, setNewAlert] = useState(null);
  const [quick, setQuick] = useState("");
  const lastTaskRef = useRef(null);

  const refresh = async () => {
    setDash(await window.ketcode.routine.snapshot());
    setAlerts(await window.ketcode.alerts.list());
  };
  useEffect(() => { refresh(); }, []);
  useEffect(() => window.ketcode.app.onRoutineChanged(() => refresh()), []);
  useEffect(() => {
    if (dash?.now?.leftSec != null) setLeft(dash.now.leftSec);
    else setLeft(null);
  }, [dash?.now?.leftSec, dash?.now?.taskId]);
  useEffect(() => {
    const t = setInterval(() => {
      setLeft((v) => (v == null ? v : Math.max(0, v - 1)));
      const n = new Date();
      const midnight = new Date(n); midnight.setHours(24, 0, 0, 0);
      setResetIn(fmtHMS(Math.max(0, Math.floor((midnight - n) / 1000))));
      setNowTxt(n.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }));
    }, 1000);
    return () => clearInterval(t);
  }, []);

  async function done(id) {
    lastTaskRef.current = id;
    await window.ketcode.routine.done(id);
    refresh();
    onToast?.("Quest complete — XP added");
  }
  async function undoDone() {
    if (lastTaskRef.current == null) return;
    await window.ketcode.routine.undoDone(lastTaskRef.current);
    lastTaskRef.current = null;
    refresh();
    onToast?.("Undone");
  }
  async function quickAdd() {
    const text = quick.trim();
    if (!text) return;
    const m = text.match(/^(.*?)(?:\s+(?:at|@)?\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)|\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?))?$/i);
    const title = (m?.[1] ?? text).trim();
    const time = (m?.[2] ?? m?.[3] ?? "").trim() || null;
    try {
      await window.ketcode.routine.addTask({ title: title || text, time, repeat_weekly: false });
      setQuick(""); refresh();
      onToast?.("Quest added to today");
    } catch (e) { onToast?.(e.message); }
  }
  const attrChip = (cat) => {
    const [label, color] = ATTR[cat] ?? ATTR.other;
    return <span className="q-chip" style={{ color, borderColor: color }}>{label}</span>;
  };

  if (!dash) return <div className="dash" id="dash"><div className="dh"><div><h2>Ket Routine</h2><p>Loading…</p></div></div></div>;

  const days = dash.days ?? [];
  const now = dash.now ?? {};
  const nowDate = new Date();
  const selDay = (nowDate.getDay() + selectedDay) % 7;
  const agenda = selectedDay === 0
    ? (dash.agenda ?? [])
    : (dash.template ?? []).filter((s) => s.day === selDay).sort((x, y) => x.startMin - y.startMin)
        .map((s) => ({ id: s.id, title: s.title, time: fmtClock(s.startMin), durMin: s.durMin, xp: s.xp, category: s.category, done: false, isTemplate: true }));
  const selAbbr = DAY_ABBR[selDay];
  const selDom = nowDate.getDate() + selectedDay;

  return (
    <div className="dash" id="dash">
      {dash.sample ? (
        <div className="card" style={{ marginBottom: 14, borderColor: "var(--blue)", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div><b>Sample data</b><div className="meta">An example week so nothing looks empty — it never sends notifications. Add your real slots on the timetable below, then remove the sample.</div></div>
          <button className="danger-btn" style={{ flex: "none" }} onClick={async () => { await window.ketcode.routine.clearSample(); refresh(); onToast?.("Sample removed"); }}>Remove sample</button>
        </div>
      ) : null}

      <div className="card profile">
        <div className="ket" style={{ "--size": "64px", flex: "none" }}>
          <img className="ket-img" src="assets/ket-mascot.png" alt="" />
          <span className="ket-eye l"></span><span className="ket-eye r"></span>
        </div>
        <div className="p-mid">
          <div className="p-name">Aniket</div>
          <div className="p-streak">🔥 {dash.streak} day{dash.streak === 1 ? "" : "s"}{dash.streakAtRisk ? " · at risk today" : ""}</div>
        </div>
        <div className="p-rank">
          <div className="hex"><b>{dash.rank}</b></div>
          <small>LEVEL {dash.level}</small>
        </div>
      </div>

      <div className="card resetrow">
        <div><div className="lbl">Reset in</div><div className="mono big-time">{resetIn || "--:--:--"}</div><div className="meta">now {nowTxt}</div></div>
        <div className="r-date">
          <div className="meta">DATE: <b>{MONTHS[nowDate.getMonth()]} {nowDate.getDate()}, {nowDate.getFullYear()}</b></div>
          <div className="meta">DAY: <b className="teal">{DAY_ABBR[nowDate.getDay()]}</b></div>
        </div>
      </div>

      {/* daily quests — quick activity input at the top of the list */}
      <div className="card" style={{ marginBottom: 14 }}>
        <h3 style={{ display: "flex", justifyContent: "space-between" }}>
          {selectedDay === 0 ? "DAILY QUESTS" : `QUESTS · ${selAbbr} ${selDom}`}
          <span className="meta">{selectedDay === 0 ? `${dash.agendaDone}/${dash.tasksTotal} done` : ""}</span>
        </h3>
        <div className="quickrow">
          <input id="quick" placeholder="Say what you did or didn't do — or add a quest: “CSE173 at 3 PM”" value={quick}
            onChange={(e) => setQuick(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) quickAdd(); }} />
          <button className="btn primary" onClick={quickAdd}>OK</button>
        </div>
        {agenda.length === 0 ? (
          <div className="empty">
            {selectedDay === 0
              ? <>Nothing planned today. <button className="dn" style={{ marginLeft: 8 }} onClick={() => setNewTask({ title: "", time: "", xp: 25 })}>Add your first quest</button></>
              : <>No tasks on this weekday yet — add one on the timetable below.</>}
          </div>
        ) : null}
        <div id="agenda">
          {agenda.map((a) => (
            <div key={a.id} className={`quest${a.done ? " done" : ""}${a.important ? " imp" : ""}`}>
              {a.isTemplate
                ? <span className="q-check" style={{ opacity: .35, cursor: "default" }} title="Recurring slot — becomes a quest on that day" />
                : <button className={`q-check${a.done ? " on" : ""}`} title={a.done ? "Mark not done" : "Mark done"} onClick={async () => { if (a.done) { await window.ketcode.routine.undoDone(a.id); lastTaskRef.current = null; } else { lastTaskRef.current = a.id; await window.ketcode.routine.done(a.id); onToast?.("Quest complete — XP added"); } refresh(); }} />}
              <div className="q-mid">
                <div className="q-title">{a.title}{a.isTemplate ? <span className="meta"> · recurring</span> : null}</div>
                <div className="q-meta">{a.time !== "—" ? `${a.time} · ${a.durMin} min` : `${a.durMin} min`}</div>
              </div>
              {attrChip(a.category)}
              <div className="q-xp">+{a.xp}<small> XP</small></div>
              {a.done
                ? null
                : <button className="x" title={a.isTemplate ? "Delete recurring slot" : "Delete quest"} onClick={async () => { if (a.isTemplate) { await window.ketcode.routine.deleteTemplate(a.id); } else { await window.ketcode.routine.deleteTask(a.id); } refresh(); }}>×</button>}
            </div>
          ))}
        </div>
        {selectedDay === 0 && dash.agendaDone > 0 ? <button className="dn" style={{ marginTop: 8 }} onClick={undoDone}>Undo last Done</button> : null}
        {newTask ? (
          <div style={{ display: "flex", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
            <input placeholder="Title" value={newTask.title} onChange={(e) => setNewTask({ ...newTask, title: e.target.value })} style={{ flex: 1, minWidth: 160 }} />
            <input placeholder="3:00 PM" value={newTask.time} onChange={(e) => setNewTask({ ...newTask, time: e.target.value })} style={{ width: 110 }} />
            <input placeholder="XP" type="number" value={newTask.xp} onChange={(e) => setNewTask({ ...newTask, xp: Number(e.target.value) })} style={{ width: 70 }} />
            <button className="btn primary" onClick={async () => {
              if (!newTask.title.trim()) return;
              await window.ketcode.routine.addTask({ title: newTask.title, time: newTask.time || null, xp: newTask.xp || undefined });
              setNewTask(null); refresh();
            }}>Add</button>
            <button className="btn" onClick={() => setNewTask(null)}>Cancel</button>
          </div>
        ) : null}
      </div>

      {/* now / next */}
      <div className="grid2">
        <div className="card">
          <div className="lbl">{now.kind === "important" ? "Most important now" : "Now"}</div>
          <div className="now-t" id="nownext"><span className={`dot${now.kind === "important" ? " imp" : ""}`}></span>{now.title ?? "Nothing scheduled"}</div>
          <div className="meta">{now.meta ?? ""}</div>
          {now.pct ? <div className="bar"><i style={{ width: `${now.pct}%` }}></i></div> : null}
          {left != null && left > 0 ? <div className="left">{left >= 3600 ? fmtHMS(left) : `${pad(left / 60)}:${pad(left % 60)}`} left</div> : null}
        </div>
        <div className="card">
          <div className="lbl">Next</div>
          <div className="now-t">{dash.next?.title ?? "—"}</div>
          <div className="meta">{dash.next?.meta ?? ""}{dash.next?.startsInMin != null ? ` · in ${dash.next.startsInMin} min` : ""}</div>
        </div>
      </div>

      {/* alerts + system */}
      <div className="gridm">
        <div className="card">
          <h3>Alerts <button className="dn" onClick={() => setNewAlert({ title: "", when: "in 30 minutes" })}>+ Alert</button></h3>
          {newAlert ? (
            <div style={{ display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              <input placeholder="Exam, class, deadline…" value={newAlert.title} onChange={(e) => setNewAlert({ ...newAlert, title: e.target.value })} style={{ flex: 1, minWidth: 160 }} />
              <input placeholder="in 10 minutes / 6:08 PM" value={newAlert.when} onChange={(e) => setNewAlert({ ...newAlert, when: e.target.value })} style={{ width: 190 }} />
              <button className="btn primary" onClick={async () => { try { await window.ketcode.alerts.create({ title: newAlert.title, when: newAlert.when }); setNewAlert(null); refresh(); } catch (e) { onToast?.(e.message); } }}>Set</button>
              <button className="btn" onClick={() => setNewAlert(null)}>Cancel</button>
            </div>
          ) : null}
          {alerts.length === 0 ? <div className="empty">No pending alerts. Ask Ket, or click “+ Alert”.</div> : alerts.map((a) => (
            <div key={a.id} className={`alertrow${a.overdue ? " overdue" : ""}`}>
              <span className="when">{fmtWhen(a.snoozeUntil ?? a.at)}</span>
              <span style={{ flex: 1 }}>{a.title}{a.overdue ? " · overdue" : ""}</span>
              <button className="dn" onClick={async () => { await window.ketcode.alerts.snooze(a.id, 5); refresh(); }}>+5 min</button>
              <button className="x" title="Dismiss" onClick={async () => { await window.ketcode.alerts.done(a.id); refresh(); }}>✕</button>
            </div>
          ))}
        </div>
        <div className="card">
          <h3>System</h3>
          <div className="meta" style={{ display: "flex", justifyContent: "space-between" }}><span>XP today</span><span>{dash.xpToday}</span></div>
          <div className="bar"><i style={{ width: `${dash.xpGoalToday ? Math.min(100, (dash.xpToday / dash.xpGoalToday) * 100) : 0}%` }}></i></div>
          <div className="meta">{dash.xpIntoLevel} / {dash.xpForNext} XP to level {dash.level + 1}</div>
          <div className="bigs">
            <div className="big"><small className="lbl">Tasks</small><b>{dash.tasksDone}</b></div>
            <div className="big"><small className="lbl" id="xp">Total XP</small><b>{dash.totalXp}</b></div>
          </div>
        </div>
      </div>

      <div className="ai">
        <div className="row"><span className="lbl">AI proposal</span><span className="meta">validated</span></div>
        <h4>{dash.proposal?.title ?? "No proposal right now"}</h4>
        <pre>{dash.proposal?.body ?? ""}</pre>
        {dash.proposal && (
          <>
            <button className="ok" onClick={async () => { const r = await window.ketcode.routine.applyProposal(); onToast?.(r.ok ? `Added ${r.added} task(s)` : r.error); refresh(); }}>Apply</button>
            <button className="no" onClick={async () => { await window.ketcode.routine.dismissProposal(); refresh(); }}>Dismiss</button>
          </>
        )}
      </div>
      {!newTask ? <button className="newtask" onClick={() => { setSelectedDay(0); setNewTask({ title: "", time: "", xp: 25 }); }}>+ New quest</button> : <div style={{ height: 48, marginBottom: 14 }} />}

      <div className="card" style={{ marginBottom: 14 }}>
        <h3>Completion — last 7 days</h3>
        <div className="chart">
          {days.map((d, i) => (
            <div key={i} className="col">
              <div className="bars">
                <div className="b1" style={{ height: `${d.planned * 18}px` }}></div>
                <div className="b2" style={{ height: `${d.completed * 18}px` }}></div>
              </div>
              <small>{d.date}</small>
            </div>
          ))}
        </div>
        <div className="legend"><span><i style={{ background: "#555" }}></i>planned</span><span><i style={{ background: "var(--teal)" }}></i>completed</span></div>
      </div>

      {/* the routine at the bottom: full weekly timetable */}
      <TimetableGrid dash={dash} onChanged={refresh} />
    </div>
  );
}

function fmtWhen(ms) {
  const d = new Date(ms), n = new Date();
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  const diff = Math.round((new Date(n.getFullYear(), n.getMonth(), n.getDate()) - new Date(d.getFullYear(), d.getMonth(), d.getDate())) / 86400000);
  if (diff === 0) return t;
  if (diff === 1) return `Tomorrow ${t}`;
  if (diff === -1) return `Yesterday ${t}`;
  return `${d.toLocaleDateString([], { weekday: "short" })} ${t}`;
}
