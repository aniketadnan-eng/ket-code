// src/coach.jsx — the question trainer. MCQ is interactive (click or keys 1-4), the answer
// explanation is part of the item, and the architecture is visible: you can see which model
// wrote a question, which one verified it, and what the local model was told to do.
import React, { useCallback, useEffect, useRef, useState } from "react";

const LETTERS = ["A", "B", "C", "D"];
const SOURCE_LABEL = { local: "written by your local model", cloud: "answered by the cloud solver", template: "built-in fallback", "cloud-verified": "verified by the cloud solver", "cloud-corrected": "corrected by the cloud solver" };

function masteryColor(m) { return m >= 0.75 ? "good" : m >= 0.45 ? "warn" : "bad"; }

export function CoachDash({ onToast, snapshot: passed, refreshSnapshot }) {
  const [snap, setSnap] = useState(passed || null);
  const [plan, setPlan] = useState(null);
  const [queue, setQueue] = useState([]);
  const [pos, setPos] = useState(0);
  const [picked, setPicked] = useState(null);   // {index, ok, ms, hinted}
  const [result, setResult] = useState(null);   // what recordAnswer returned
  const [events, setEvents] = useState([]);
  const [busy, setBusy] = useState(false);
  const [script, setScript] = useState(null);
  const [editing, setEditing] = useState(false);
  const [narration, setNarration] = useState(null);
  const startedAt = useRef(0);

  const load = useCallback(async () => {
    try {
      const [s, p] = await Promise.all([window.ketcode.coach.snapshot(), window.ketcode.coach.plan()]);
      setSnap(s); setPlan(p);
    } catch (e) { onToast?.(`Coach store unavailable: ${e.message}`, { kind: "bad" }); }
  }, [onToast]);
  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (refreshSnapshot) refreshSnapshot((s) => setSnap(s));
    const off = window.ketcode.coach?.onEvent?.((ev) => { setEvents((e) => [...e.slice(-7), ev]); });
    return () => off?.();
  }, [refreshSnapshot]);

  const item = queue[pos] || null;
  const stats = snap?.stats || {};

  // Keyboard 1-4 answers the visible question, the way a quiz app should.
  useEffect(() => {
    function onKey(e) {
      if (!item || picked || editing) return;
      const n = Number(e.key);
      if (n >= 1 && n <= 4) { e.preventDefault(); answer(n - 1); }
      if (e.key === "Enter" && picked) { e.preventDefault(); next(); }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  async function buildPacket() {
    setBusy(true); setEvents([]);
    try {
      const r = await window.ketcode.coach.packet({ count: plan?.items || 4, extra: plan?.reason || "" });
      setQueue(r.items || []); setPos(0); setPicked(null); setResult(null); setNarration(null);
      await load();
      const tier = r.tier === "template" ? "the built-in bank (the local answer failed validation)" : "your local model";
      onToast?.(`${(r.items || []).length} questions from ${tier}${r.cloudCalls ? ` · ${r.cloudCalls} sent to the cloud solver` : ""}${r.retired ? ` · ${r.retired} retired` : ""}`, { kind: r.tier === "template" ? "warn" : "good" });
    } catch (e) { onToast?.(`Packet failed: ${e.message}`, { kind: "bad" }); }
    setBusy(false);
  }

  function answer(index) {
    if (!item || picked) return;
    const ms = startedAt.current ? Date.now() - startedAt.current : 0;
    const ok = index === item.answer;
    setPicked({ index, ok, ms, hinted: Boolean(narration) });
    window.ketcode.coach.answer({ itemId: item.id, ok, ms, hinted: Boolean(narration), chosen: index }).then((r) => { setResult(r); load(); }).catch(() => {});
  }

  function next() {
    setPicked(null); setResult(null); setNarration(null); startedAt.current = Date.now();
    setPos((p) => (p + 1) % Math.max(1, queue.length));
  }

  async function explainDifferently() {
    setBusy(true);
    try {
      const r = await window.ketcode.coach.explain(item.id);
      // r.tier says where the words came from: the local model, or the stored explanation when it did not answer
      setNarration({ text: r.text, label: r.tier === "local" ? "local model, second way" : "stored explanation" });
      if (!r.ok && r.error) onToast?.(r.error, { kind: "warn" });
    } catch (e) { onToast?.(e.message, { kind: "bad" }); }
    setBusy(false);
  }

  async function solveHard() {
    setBusy(true);
    try {
      const r = await window.ketcode.coach.solve(item.id);
      if (r.ok) setNarration({ text: r.text, label: r.tier === "cloud" ? "cloud coder, worked" : "local model, worked" });
      else setNarration({ text: r.text || `Could not reach ${"the model"}: ${r.error}`, label: "unavailable" });
    } catch (e) { onToast?.(e.message, { kind: "bad" }); }
    setBusy(false);
  }

  async function saveScript() {
    setBusy(true);
    try { const r = await window.ketcode.coach.scriptSet(script); if (r.ok) { setEditing(false); await load(); onToast?.("Script saved — the next packet follows it.", { kind: "good" }); } else onToast?.(r.error, { kind: "bad" }); }
    catch (e) { onToast?.(e.message, { kind: "bad" }); }
    setBusy(false);
  }

  if (!snap) return <section className="pane coach-pane"><div className="empty big">Loading your coach…</div></section>;

  const topics = snap.topics || [];
  const activity = snap.activity || {};

  return (
    <section className="pane coach-pane" id="coachPane">
      <header className="pane-head">
        <div>
          <div className="pane-title">Ket Coach</div>
          <div className="pane-sub">{plan?.reason || "Building your first plan from your data."}</div>
        </div>
        <div className="arch-strip" title="Which model did what, this session">
          <span className="arch local">◈ local {stats.localCalls || 0}</span>
          <span className="arch cloud">☁ cloud {stats.cloudCalls || 0}</span>
          <span className="arch ghost">{stats.validated || 0} accepted · {stats.rejected || 0} rejected · {stats.fallbacks || 0} fallback{stats.errors ? ` · ${stats.errors} call failed` : ""}</span>
        </div>
      </header>

      <div className="coach-grid">
        <div className="q-col">
          <div className="q-actions">
            <button className="btn primary" onClick={buildPacket} disabled={busy}>{queue.length ? "New packet" : "Write my questions"}</button>
            <span className="q-hint">Local writes the questions ({`~187`} tok/s on JSON); the cloud is only called to solve the few that need it.</span>
          </div>

          {item ? (
            <article className="qcard" id="qcard">
              <div className="qc-meta">
                <span className="q-topic">{item.topic}</span>
                <span className="q-diff" title={`difficulty ${item.difficulty}/5`}>{"●".repeat(item.difficulty)}{"○".repeat(5 - item.difficulty)}</span>
                <span className={`q-src ${item.source}`} title={SOURCE_LABEL[item.verified] || SOURCE_LABEL[item.source]}>{item.verified ? `cloud-verified` : item.source}</span>
                {item.needsCloud ? <span className="q-flag" title="This one is routed to the cloud solver">→ cloud</span> : null}
                <span className="q-when">{queue.length ? `question ${pos + 1} of ${queue.length}` : ""}</span>
              </div>
              <h3 className="q-stem">{item.stem}</h3>
              <div className="q-opts" id="qOpts">
                {item.options.map((opt, i) => {
                  const cls = picked ? (i === item.answer ? "right" : i === picked.index ? "wrong" : "dim") : "";
                  return (
                    <button key={i} className={`q-opt ${cls}`} onClick={() => answer(i)} disabled={Boolean(picked)} data-i={i}>
                      <span className="q-key">{LETTERS[i]}</span>
                      <span className="q-text">{opt}</span>
                    </button>
                  );
                })}
              </div>
              {picked ? (
                <div className={`q-verdict ${picked.ok ? "ok" : "no"}`}>
                  <div className="qv-head">
                    <b>{picked.ok ? (picked.hinted ? "Right — with a look at the explanation" : "Correct") : "Not yet"}</b>
                    <span className="qv-ms">{Math.round(picked.ms / 1000)}s</span>
                    {result ? <span className="qv-delta">{result.delta >= 0 ? `+${result.delta}` : result.delta} knowledge · due in {result.dueInDays ?? 1}d</span> : null}
                  </div>
                  <p className="qv-why">{item.why}</p>
                  {result?.nextHint ? <p className="qv-next">{result.nextHint}</p> : null}
                  <div className="qv-row">
                    <button className="btn sm" onClick={next}>Next question</button>
                    <button className="btn sm" onClick={explainDifferently} disabled={busy}>Explain it differently</button>
                    {item.needsCloud || item.difficulty >= 4 ? <button className="btn sm" onClick={solveHard} disabled={busy}>Solve it with the cloud</button> : null}
                  </div>
                </div>
              ) : (
                <div className="q-idle">Pick one — or press <kbd>1</kbd>–<kbd>4</kbd>. The explanation only appears after you commit, because reading it first teaches nothing.</div>
              )}
              {narration ? <div className="q-narr" id="qNarr"><span className="qn-label">{narration.label}</span><p>{narration.text}</p></div> : null}
            </article>
          ) : (
            <article className="qcard idle">
              <h3 className="q-stem">No questions in the queue yet.</h3>
              <div className="q-idle">Press <b>Write my questions</b>. The local model is handed everything in the right column — your mastery per topic, the exact options you keep choosing wrong, your puzzle Elo and your measured traits — and it returns a JSON packet that this app validates before it is allowed to touch your schedule.</div>
            </article>
          )}

          {events.length ? (
            <div className="evts" id="coachEvents">
              {events.map((ev, i) => (
                <div key={i} className={`evt ${ev.type}`}>
                  <span className="evt-k">{ev.type}</span>
                  <span className="evt-v">{ev.topic || ev.why || ev.motif || ev.text || (ev.made ? `${ev.made} template items` : "")}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <aside className="side-col">
          <div className="card">
            <div className="card-h">Where you stand</div>
            <div className="kpis">
              <div><b>{activity.streak || 0}</b><span>streak</span></div>
              <div><b>{activity.last40 || 0}/{activity.attempts || 0}</b><span>recent right</span></div>
              <div><b>{Math.round((snap.profile?.elo || 800))}</b><span>Elo</span></div>
            </div>
            <div className="mastery-list">
              {topics.length ? topics.slice(0, 8).map((t) => (
                <div key={t.name} className="crow" title={`${t.correct}/${t.reps} correct · ${t.lapses} lapses`}>
                  <span className="mname">{t.name}</span>
                  <span className="mbar"><i className={masteryColor(t.mastery)} style={{ width: `${Math.round(t.mastery * 100)}%` }} /></span>
                  <span className="mpct">{Math.round(t.mastery * 100)}%</span>
                  <span className="mdue">{t.dueIn != null ? (t.dueIn <= 0 ? "due now" : `in ${t.dueIn}d`) : "new"}</span>
                </div>
              )) : <div className="empty">No topics yet — answer a few questions and this fills in.</div>}
            </div>
          </div>

          <div className="card">
            <div className="card-h">What Ket noticed about you</div>
            <div className="traits">
              {Object.entries(snap.traits || {}).map(([k, v]) => (
                <div key={k} className="trait">
                  <span className="tname">{TRAIT_NAMES[k] || k}</span>
                  <span className="tbar"><i style={{ width: `${Math.round((v.value || 0) * 100)}%` }} /></span>
                  <span className="tn">{v.evidence} events</span>
                </div>
              ))}
              {!Object.keys(snap.traits || {}).length ? <div className="empty">Inferred from how you answer, not from questions you are asked.</div> : null}
            </div>
            <div className="notes">
              {(snap.notes || []).slice(0, 6).map((n) => (
                <div key={n.at + n.text} className="note-row">
                  <span className={`nb nb-${n.source}`}>{n.source}</span>
                  <span className="nt">{n.text}</span>
                  <button className="nx" title="Forget this" onClick={async () => { await window.ketcode.coach.dismissNote(n.text); load(); }}>×</button>
                </div>
              ))}
            </div>
          </div>

          <div className="card">
            <div className="card-h">
              The script your local model follows
              <button className="btn sm ghost" onClick={() => { setScript(snap.script); setEditing((e) => !e); }}>{editing ? "Cancel" : "Edit"}</button>
            </div>
            {editing ? (
              <>
                <textarea className="script" value={script || ""} onChange={(e) => setScript(e.target.value)} rows={14} />
                <button className="btn primary sm" onClick={saveScript} disabled={busy}>Save script</button>
                <span className="q-hint">Placeholders: {"{{count}}"} and {"{{difficultyRange}}"}.</span>
              </>
            ) : (
              <pre className="script-view">{snap.script}</pre>
            )}
            <div className="hint-line">It is handed your learner data block every time ({`~4,000`} tok/s prefill makes that cheap) and its JSON is validated before it can change your schedule.</div>
          </div>
        </aside>
      </div>
    </section>
  );
}

const TRAIT_NAMES = {
  numeric: "numeric fluency", verbal: "verbal fluency", usesHints: "takes hints", guesses: "guesses first",
  persistence: "warms up", seeksHard: "wants harder", deliberate: "slow, careful thinks",
};
