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
  const [claimCard, setClaimCard] = useState(null);
  const [claimBusy, setClaimBusy] = useState(false);
  const [tab, setTab] = useState("today");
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
  async function submitClaim() {
    const text = quick.trim();
    if (!text || claimBusy) return;
    setClaimBusy(true);
    try {
      const res = await window.ketcode.routine.claimJudge(text);
      setClaimCard(res);
    } catch (e) {
      setClaimCard({ ok: false, error: `Claim failed: ${e?.message || e}, try again` });
    } finally {
      setClaimBusy(false);
    }
  }
  async function acceptClaim() {
    if (!claimCard || !claimCard.ok || claimCard.applyable === false) return;
    const res = await window.ketcode.routine.claimApply({ taskId: claimCard.taskId, category: claimCard.category });
    if (res && res.ok) {
      setClaimCard(null);
      setQuick("");
      refresh();
      onToast?.(`Claim applied (+${res.amount} XP)`);
    } else {
      setClaimCard({ ok: false, error: res?.error || "Claim apply failed" });
    }
  }
  const attrChip = (cat) => {
    const [label, color] = ATTR[cat] ?? ATTR.other;
    return <span className="q-chip" style={{ color, borderColor: color }}>{label}</span>;
  };

  if (!dash) return <div className="rt-screen" id="dash"><div className="rt-card">Loading...</div></div>;

  const days = dash.days ?? [];
  const totalXp = dash.totalXp ?? 0;
  const xpIntoLevel = dash.xpIntoLevel ?? 0;
  const xpForNext = dash.xpForNext ?? 0;
  const xpPct = xpForNext > 0 ? Math.min(100, (xpIntoLevel / xpForNext) * 100) : 0;
  const xpByCat = dash.xpByCategory ?? {};
  const strXp = xpByCat.workout ?? 0;
  const intXp = (xpByCat.study ?? 0) + (xpByCat.review ?? 0);
  const courseXp = xpByCat.class ?? 0;
  const xpUnattributed = dash.xpUnattributed ?? 0;
  const statDenom = Math.max(totalXp, 1);

  const nowDate = new Date();
  const nowMin = nowDate.getHours() * 60 + nowDate.getMinutes();
  const rawAgenda = dash.agenda ?? [];
  const agenda = rawAgenda.slice().sort((a, b) => (a.startMin ?? 9999) - (b.startMin ?? 9999));

  const catLabel = (cat) => {
    if (cat === "class") return "Course";
    if (cat === "workout") return "STR";
    if (cat === "study" || cat === "review") return "INT";
    return "Task";
  };
  const isEndedClass = (a) => a.category === "class" && a.endMin != null && nowMin > a.endMin && !a.done;
  const upcomingCount = agenda.filter((a) => !a.done && !a.failed && !isEndedClass(a)).length;

  const xpToday = dash.xpToday ?? 0;
  const xpGoalToday = dash.xpGoalToday ?? 0;
  const ringR = 40;
  const ringCirc = 2 * Math.PI * ringR;
  const ringRatio = Math.min(1, xpToday / Math.max(xpGoalToday, 1));
  const ringDash = `${(ringRatio * ringCirc).toFixed(2)} ${ringCirc.toFixed(2)}`;
  const maxPlanned = Math.max(1, ...days.map((d) => d.planned ?? 0));

  return (
    <div className="rt-screen" id="dash">
      <div className="rt-strip">
        <div className="rt-rank">{dash.rank} - Lv {dash.level}</div>
        <div className="rt-exp">
          <div className="rt-exp-label">
            <span>EXP</span>
            <span>{dash.locked ? "Locked" : `${xpIntoLevel} / ${xpForNext} XP`}</span>
          </div>
          <div className="rt-bar"><div className="rt-bar-fill" style={{ width: `${dash.locked ? 100 : xpPct}%` }} /></div>
          {dash.locked ? (
            <div className="rt-exp-label">
              <span>
                {dash.rankTest?.passed
                  ? "Rank test passed"
                  : (dash.rankTest?.planned ?? 0) === 0
                    ? "Rank test: no quests to judge yet"
                    : `Rank test: ${Math.round(dash.rankTest.pct * 100)}% of ${Math.round(dash.rankTest.needed * 100)}% needed - ${dash.rankTest.done} of ${dash.rankTest.planned} quests, last ${dash.rankTest.windowDays} days`}
              </span>
            </div>
          ) : null}
        </div>
        <div className="rt-stat">
          <div className="rt-stat-head"><span>STR</span><span className="rt-stat-val">{strXp}</span></div>
          <div className="rt-bar"><div className="rt-bar-fill" style={{ width: `${Math.min(100, (strXp / statDenom) * 100)}%` }} /></div>
        </div>
        <div className="rt-stat">
          <div className="rt-stat-head"><span>INT</span><span className="rt-stat-val">{intXp}</span></div>
          <div className="rt-bar"><div className="rt-bar-fill" style={{ width: `${Math.min(100, (intXp / statDenom) * 100)}%` }} /></div>
        </div>
        <div className="rt-stat">
          <div className="rt-stat-head"><span>SPD</span><span className="rt-stat-val">-</span></div>
          <div className="rt-bar"><div className="rt-bar-fill" style={{ width: "0%" }} /></div>
        </div>
      </div>

      <div className="rt-tabs">
        <button className={`rt-tab${tab === "today" ? " is-active" : ""}`} onClick={() => setTab("today")}>Today&apos;s quests</button>
        <button className={`rt-tab${tab === "weekly" ? " is-active" : ""}`} onClick={() => setTab("weekly")}>Weekly routine</button>
      </div>

      {tab === "weekly" ? (
        <div className="rt-timeline">
          <TimetableGrid dash={dash} onChanged={refresh} />
        </div>
      ) : (
        <div className="rt-body">
          <div className="rt-timeline">
            {dash.sample ? (
              <div className="rt-card" style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <b>Sample data</b>
                  <div className="meta">An example week so nothing looks empty. Add your real slots on the weekly routine, then remove the sample.</div>
                </div>
                <button className="rt-btn" style={{ flex: "none" }} onClick={async () => { await window.ketcode.routine.clearSample(); refresh(); onToast?.("Sample removed"); }}>Remove sample</button>
              </div>
            ) : null}

            <div className="quickrow">
              <input id="quick" placeholder="Say what you did or didn't do - or add a quest" value={quick}
                onChange={(e) => setQuick(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.isComposing) quickAdd(); }} />
              <button className="rt-btn-primary" onClick={quickAdd}>OK</button>
              <button className="rt-btn" onClick={submitClaim} disabled={claimBusy || !quick.trim()}>{claimBusy ? "..." : "Claim"}</button>
            </div>
            {claimCard ? (
              <div className="rt-card" style={{ marginTop: 8, padding: 10 }}>
                {!claimCard.ok ? (
                  <div className="rt-warn" style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <span>{claimCard.error}</span>
                    <button className="rt-btn" onClick={() => setClaimCard(null)}>Cancel</button>
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong>{claimCard.title}</strong>
                      <span className="meta">{claimCard.category} - +{claimCard.xp} XP{claimCard.willRefund ? " - penalty removed" : ""}</span>
                    </div>
                    <div className="meta">{claimCard.message || claimCard.reason}</div>
                    <div className="meta">Model: {claimCard.modelName}</div>
                    <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
                      <button className="rt-btn" onClick={() => setClaimCard(null)}>Cancel</button>
                      {claimCard.applyable !== false ? (
                        <button className="rt-btn-primary" onClick={acceptClaim}>Accept</button>
                      ) : null}
                    </div>
                  </div>
                )}
              </div>
            ) : null}

            {agenda.length === 0 ? (
              <div className="meta" style={{ padding: "12px 0" }}>No quests today</div>
            ) : agenda.map((a) => {
              const isDone = !!a.done;
              const isFailed = !isDone && !!a.failed;
              const isEnded = !isDone && !isFailed && isEndedClass(a);
              const isActive = !isDone && !isFailed && !isEnded && dash.now?.kind === "slot" && dash.now?.taskId === a.id;
              const isOverdue = !isDone && !isFailed && !isEnded && !isActive && a.category !== "class" && a.endMin != null && nowMin > a.endMin;

              let stateCls = "is-upcoming";
              if (isDone) stateCls = "is-done";
              else if (isFailed) stateCls = "is-failed";
              else if (isEnded) stateCls = "is-ended";
              else if (isActive) stateCls = "is-active";

              const timeText = a.startMin != null && a.endMin != null
                ? `${fmtClock(a.startMin)} - ${fmtClock(a.endMin)}`
                : a.time;

              return (
                <div key={a.id} className={`rt-row ${stateCls}`}>
                  {!isFailed && !isEnded && !isActive ? (
                    <button
                      className={`q-check${isDone ? " on" : ""}`}
                      title={isDone ? "Mark not done" : "Mark done"}
                      onClick={async () => {
                        if (isDone) {
                          await window.ketcode.routine.undoDone(a.id);
                          lastTaskRef.current = null;
                        } else {
                          lastTaskRef.current = a.id;
                          await window.ketcode.routine.done(a.id);
                          onToast?.("Quest complete - XP added");
                        }
                        refresh();
                      }}
                    />
                  ) : null}
                  <div className="rt-row-main">
                    <div className="rt-row-top">
                      <span className="rt-time">{timeText}</span>
                      <span className="rt-title">{a.title}</span>
                      <span className="rt-tag">{catLabel(a.category)}</span>
                      {isFailed ? <span className="rt-state">Time passed</span> : null}
                      {isEnded ? <span className="rt-state" style={{ color: "var(--rt-dim)" }}>Ended</span> : null}
                      {isOverdue ? <span className="rt-state" style={{ color: "var(--rt-warn)" }}>Overdue</span> : null}
                      <span className="rt-xp">+{isFailed ? 0 : a.xp} XP</span>
                    </div>
                    {isActive ? (
                      <div className="rt-progress">
                        <div className="rt-progress-fill" style={{ width: `${dash.now?.pct ?? 0}%` }} />
                      </div>
                    ) : null}
                  </div>
                  {isActive ? (
                    <>
                      {left != null && left > 0 ? <span className="rt-left">{left >= 3600 ? fmtHMS(left) : `${pad(left / 60)}:${pad(left % 60)}`} left</span> : null}
                      <button className="rt-btn-primary" onClick={() => done(a.id)}>Complete quest</button>
                    </>
                  ) : null}
                  {!isDone ? (
                    <button className="x" title="Delete quest" onClick={async () => {
                      if (a.isTemplate) { await window.ketcode.routine.deleteTemplate(a.id); }
                      else { await window.ketcode.routine.deleteTask(a.id); }
                      refresh();
                    }}>x</button>
                  ) : null}
                </div>
              );
            })}

            {(dash.agendaDone ?? 0) > 0 ? (
              <div><button className="rt-btn" onClick={undoDone}>Undo last Done</button></div>
            ) : null}

            {newTask ? (
              <div className="rt-card" style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
                <input placeholder="Title" value={newTask.title} onChange={(e) => setNewTask({ ...newTask, title: e.target.value })} style={{ flex: 1, minWidth: 160 }} />
                <input placeholder="3:00 PM" value={newTask.time} onChange={(e) => setNewTask({ ...newTask, time: e.target.value })} style={{ width: 110 }} />
                <input placeholder="XP" type="number" value={newTask.xp} onChange={(e) => setNewTask({ ...newTask, xp: Number(e.target.value) })} style={{ width: 70 }} />
                <button className="rt-btn-primary" onClick={async () => {
                  if (!newTask.title.trim()) return;
                  await window.ketcode.routine.addTask({ title: newTask.title, time: newTask.time || null, xp: newTask.xp || undefined });
                  setNewTask(null); refresh();
                }}>Add</button>
                <button className="rt-btn" onClick={() => setNewTask(null)}>Cancel</button>
              </div>
            ) : null}
          </div>

          <div className="rt-side">
            <div className="rt-card">
              <div className="rt-card-title">Daily progress</div>
              <div className="rt-ring">
                <svg viewBox="0 0 88 88">
                  <circle className="rt-ring-track" cx="44" cy="44" r={ringR} />
                  <circle className="rt-ring-fill" cx="44" cy="44" r={ringR} strokeDasharray={ringDash} />
                </svg>
                <div className="rt-ring-label">{xpToday} / {xpGoalToday} XP</div>
              </div>
            </div>

            <div className="rt-card">
              <div className="rt-card-title">Streak</div>
              <div className="rt-streak"><span>{dash.streak ?? 0} days</span></div>
              {dash.streakAtRisk ? <div className="meta">At risk today</div> : null}
            </div>

            <div className="rt-card">
              <div className="rt-card-title">Quest progress</div>
              <div className="rt-progress-list">
                <div className="rt-progress-item"><span>Completed</span><strong>{dash.tasksDone ?? 0}</strong></div>
                <div className="rt-progress-item"><span>Failed</span><strong>{dash.tasksFailed ?? 0}</strong></div>
                <div className="rt-progress-item"><span>Upcoming</span><strong>{upcomingCount}</strong></div>
              </div>
            </div>

            <div className="rt-card">
              <div className="rt-card-title">XP sources</div>
              <div className="rt-progress-list">
                <div className="rt-progress-item"><span>Course</span><span>{courseXp}</span></div>
                <div className="rt-progress-item"><span>STR</span><span>{strXp}</span></div>
                <div className="rt-progress-item"><span>INT</span><span>{intXp}</span></div>
                <div className="rt-progress-item"><span>Other / bonus</span><span>{xpUnattributed}</span></div>
              </div>
            </div>

            <div className="rt-card">
              <div className="rt-card-title" style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <span>Alerts</span>
                <button className="rt-btn" onClick={() => setNewAlert({ title: "", when: "in 30 minutes" })}>+ Alert</button>
              </div>
              {newAlert ? (
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <input placeholder="Exam, class, deadline..." value={newAlert.title} onChange={(e) => setNewAlert({ ...newAlert, title: e.target.value })} style={{ flex: 1, minWidth: 120 }} />
                  <input placeholder="in 10 minutes / 6:08 PM" value={newAlert.when} onChange={(e) => setNewAlert({ ...newAlert, when: e.target.value })} style={{ width: 150 }} />
                  <button className="rt-btn-primary" onClick={async () => { try { await window.ketcode.alerts.create({ title: newAlert.title, when: newAlert.when }); setNewAlert(null); refresh(); } catch (e) { onToast?.(e.message); } }}>Set</button>
                  <button className="rt-btn" onClick={() => setNewAlert(null)}>Cancel</button>
                </div>
              ) : null}
              {alerts.length === 0 ? <div className="meta">No pending alerts.</div> : alerts.map((a) => (
                <div key={a.id} className={`alertrow${a.overdue ? " overdue" : ""}`}>
                  <span className="when">{fmtWhen(a.snoozeUntil ?? a.at)}</span>
                  <span style={{ flex: 1 }}>{a.title}{a.overdue ? " - overdue" : ""}</span>
                  <button className="rt-btn" onClick={async () => { await window.ketcode.alerts.snooze(a.id, 5); refresh(); }}>+5 min</button>
                  <button className="x" title="Dismiss" onClick={async () => { await window.ketcode.alerts.done(a.id); refresh(); }}>x</button>
                </div>
              ))}
            </div>

            <div className="rt-card">
              <div className="rt-card-title">System</div>
              <div className="rt-progress-list">
                <div className="rt-progress-item"><span>XP today</span><span>{xpToday}</span></div>
                <div className="rt-progress-item"><span>Level {dash.level}</span><span>{xpIntoLevel} / {xpForNext} XP</span></div>
                <div className="rt-progress-item"><span>Quests</span><span>{dash.tasksDone ?? 0}</span></div>
                <div className="rt-progress-item"><span>Total XP</span><span>{totalXp}</span></div>
              </div>
            </div>

            <div className="rt-card">
              <div className="rt-card-title">AI proposal</div>
              <div className="meta">{dash.proposal?.title ?? "No proposal right now"}</div>
              {dash.proposal?.body ? <pre style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 12 }}>{dash.proposal.body}</pre> : null}
              {dash.proposal ? (
                <div style={{ display: "flex", gap: 8 }}>
                  <button className="rt-btn-primary" onClick={async () => { const r = await window.ketcode.routine.applyProposal(); onToast?.(r.ok ? `Added ${r.added} task(s)` : r.error); refresh(); }}>Apply</button>
                  <button className="rt-btn" onClick={async () => { await window.ketcode.routine.dismissProposal(); refresh(); }}>Dismiss</button>
                </div>
              ) : null}
            </div>

            <div className="rt-card">
              <div className="rt-card-title">Last 7 days</div>
              <div className="rt-chart">
                {days.map((d, i) => (
                  <div key={i} className="rt-chart-col" title={`${d.date}: ${d.completed}/${d.planned}`}>
                    <div className="rt-chart-bar" style={{ height: `${Math.min(100, ((d.planned ?? 0) / maxPlanned) * 100)}%` }} />
                    <div className="rt-chart-bar is-done" style={{ height: `${Math.min(100, ((d.completed ?? 0) / maxPlanned) * 100)}%` }} />
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="rt-bottom">
        <button className="rt-btn" onClick={() => { setTab("today"); setNewTask({ title: "", time: "", xp: 25 }); }}>+ New quest</button>
        <span>Lifetime XP: {totalXp}</span>
        <span>Reset in {resetIn || "--:--:--"}</span>
        <span style={{ marginLeft: "auto" }}>Local, private</span>
      </div>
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
