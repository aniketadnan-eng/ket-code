// src/chess.jsx — the board: chess.com-style 2D squares, click-or-drag, legal-move dots,
// eval bar, move list, capture trays, and a puzzle mode whose answers are checked by the
// engine's proof tree (electron/chess.cjs), never by a model's memory of a position.
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
const FILES = "abcdefgh";
const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** 64 squares, index 0 = a8 (top-left), matching the FEN row order. */
function squaresFromFen(fen) {
  const rows = String(fen || "").split(" ")[0].split("/");
  const out = [];
  rows.forEach((row, r) => {
    let f = 0;
    for (const ch of row) {
      // Every skipped square still advances the file — otherwise the empty squares of a row all
      // share one name, React keys collide, and the board renders garbage.
      if (/\d/.test(ch)) { for (let k = 0; k < Number(ch); k++) { out.push({ name: `${FILES[f]}${8 - r}`, piece: null }); f++; } continue; }
      out.push({ name: `${FILES[f]}${8 - r}`, piece: ch });
      f++;
    }
  });
  while (out.length < 64) out.push({ name: `${FILES[out.length % 8]}${8 - Math.floor(out.length / 8)}`, piece: null });
  return out.slice(0, 64); // a malformed FEN must not add squares to the grid
}

function Tray({ pieces, side }) {
  if (!pieces || !pieces.length) return <span className="tray-empty">{side === "w" ? "nothing taken yet" : "nothing taken yet"}</span>;
  return (
    <span className="tray">
      {pieces.map((p, i) => <span key={i} className={`tray-pc ${p === p.toUpperCase() ? "tw" : "tb"}`}>{GLYPH[p.toLowerCase()]}</span>)}
      <span className="tray-adv">{pieces.reduce((a, p) => a + VAL[p.toLowerCase()], 0)}</span>
    </span>
  );
}

export function Board({ view, onMove, onHint, disabled, showCoords = true, moves: movesProp = null }) {
  const [sel, setSel] = useState(null);
  const [flipped, setFlipped] = useState(false);
  const [drag, setDrag] = useState(null);
  const boardRef = useRef(null);

  const squares = useMemo(() => squaresFromFen(view?.fen), [view?.fen]);
  // A game view reports san as an array of the moves played; a puzzle view reports the solution
  // line as a string. The move list must show what was PLAYED, so the caller passes it in.
  const moves = useMemo(() => {
    const src = movesProp ?? view?.san;
    if (Array.isArray(src)) return src.filter(Boolean);
    return String(src || "").split(/\s+/).filter(Boolean);
  }, [movesProp, view?.san]);
  // A game view says `turn`; a puzzle view says `side`. Same fact, two names — normalise it
  // here rather than letting the board forget whose pieces may be picked up.
  const turn = view?.turn || view?.side || "w";
  const legal = view?.legal || [];
  const legalTargets = useMemo(() => new Set(sel ? legal.filter((m) => m.from === sel).map((m) => m.to) : []), [sel, legal]);
  const capturable = useMemo(() => new Set(sel ? legal.filter((m) => m.from === sel && m.capture).map((m) => m.to) : []), [sel, legal]);
  const checkSquare = useMemo(() => {
    if (!view?.check) return null;
    const hit = squares.find((s) => s.piece && ((turn === "w" && s.piece === "K") || (turn === "b" && s.piece === "k")));
    return hit?.name || null;
  }, [view?.check, turn, squares]);

  useEffect(() => { setSel(null); }, [view?.fen]);

  const play = useCallback((from, to) => {
    const hit = legal.find((m) => m.from === from && m.to === to);
    if (!hit) return false;
    onMove?.(hit);
    setSel(null);
    return true;
  }, [legal, onMove]);

  function clickSquare(name, hasOwnPiece) {
    if (disabled) return;
    if (sel && legalTargets.has(name)) { play(sel, name); return; }
    if (hasOwnPiece) { setSel((s) => (s === name ? null : name)); return; }
    setSel(null);
  }

  const order = flipped ? [...squares].reverse() : squares;

  return (
    <div className="boardwrap">
      {view?.evalCp == null ? null : (
        <div className="evalbar" title={`Engine evaluation: ${(Number(view.evalCp) / 100).toFixed(1)}`}>
          <div className="eval-fill" style={{ height: `${Math.max(3, Math.min(97, 50 + Math.max(-49, Math.min(49, (Number(view.evalCp) / 100) * 6))))}%` }} />
          <span className="eval-num">{(Number(view.evalCp) / 100).toFixed(1)}</span>
        </div>
      )}
      <div className="board" id="board" ref={boardRef}>
        {order.map((sq, i) => {
          const r = flipped ? 7 - Math.floor(i / 8) : Math.floor(i / 8);
          const f = flipped ? 7 - (i % 8) : i % 8;
          const light = (r + f) % 2 === 0;
          const isLast = view?.lastMove && (view.lastMove.from === sq.name || view.lastMove.to === sq.name);
          const own = sq.piece && ((turn === "w" && sq.piece === sq.piece.toUpperCase()) || (turn === "b" && sq.piece === sq.piece.toLowerCase()));
          return (
            <div key={sq.name}
              className={`sq ${light ? "lt" : "dk"}${sel === sq.name || drag === sq.name ? " sel" : ""}${isLast ? " last" : ""}${checkSquare === sq.name ? " inchk" : ""}${legalTargets.has(sq.name) ? (capturable.has(sq.name) ? " cap" : " mv") : ""}`}
              data-sq={sq.name}
              onClick={() => clickSquare(sq.name, own)}
              onDragOver={(e) => { if (legalTargets.has(sq.name)) e.preventDefault(); }}
              onDrop={(e) => { e.preventDefault(); const from = e.dataTransfer.getData("text/plain"); if (from) play(from, sq.name); setDrag(null); }}
            >
              {showCoords && f === (flipped ? 7 : 0) ? <span className="coord rk">{8 - r}</span> : null}
              {showCoords && r === (flipped ? 0 : 7) ? <span className="coord file">{FILES[f]}</span> : null}
              {sq.piece ? (
                <span className={`pc ${sq.piece === sq.piece.toUpperCase() ? "tw" : "tb"}`}
                  draggable={!disabled && own}
                  onDragStart={(e) => { if (!own) { e.preventDefault(); return; } e.dataTransfer.setData("text/plain", sq.name); e.dataTransfer.effectAllowed = "move"; setSel(sq.name); setDrag(sq.name); }}
                  onDragEnd={() => { setDrag(null); }}>{GLYPH[sq.piece.toLowerCase()]}</span>
              ) : null}
              {legalTargets.has(sq.name) && !capturable.has(sq.name) ? <span className="dot" /> : null}
            </div>
          );
        })}
      </div>
      <div className="board-side">
        <div className="bs-head">
          <button className="btn sm" onClick={() => setFlipped((x) => !x)} title="Flip the board">⇅ Flip</button>
          {onHint ? <button className="btn sm" onClick={onHint} disabled={disabled}>💡 Hint</button> : null}
        </div>
        <div className="ply-list" id="plyList">
          {moves.length === 0 ? <div className="empty">No moves yet.</div> : moves.reduce((acc, san, i) => {
            if (i % 2 === 0) acc.push([Math.floor(i / 2) + 1, san, moves[i + 1] || ""]);
            return acc;
          }, []).map(([n, a, b]) => (
            <div key={n} className="ply-row"><span className="ply-n">{n}.</span><span className="ply-w">{a}</span><span className="ply-b">{b}</span></div>
          ))}
        </div>
        <div className="trays">
          <div className="tray-row"><span className="tray-lbl">You took</span><Tray pieces={view?.captured?.[view?.color === "w" ? "b" : "w"]} side="w" /></div>
          <div className="tray-row"><span className="tray-lbl">Lost</span><Tray pieces={view?.captured?.[view?.color]} side="b" /></div>
        </div>
      </div>
    </div>
  );
}

/**
 * The whole chess tab: puzzles (default, because that is what teaches) and a game against a
 * ladder opponent that tracks your Elo. All rules and all answers come from the Node side.
 */
/** chessView() reports result as "1-0"/"0-1"/"1/2-1/2"; the player's colour decides the words. */
function resultText(view) {
  if (!view || !view.result) return "still playing";
  if (view.result === "1/2-1/2") return "drawn";
  const whiteWon = view.result === "1-0";
  return (view.color === "w") === whiteWon ? "you won" : "you lost";
}

export function ChessPane({ onToast, snapshot }) {
  const [tab, setTab] = useState("puzzles"); // puzzles | play
  const [state, setState] = useState(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState(null);
  const [result, setResult] = useState(null);
  const [voice, setVoice] = useState(null); // the local model's sentence about the last puzzle
  const [lastMisses, setLastMisses] = useState(null);

  const refresh = useCallback(async () => {
    try { setState(await window.ketcode.coach.chessState()); } catch (e) { setNote({ kind: "bad", text: `Chess state failed: ${e.message}` }); }
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  const prof = state?.profile || snapshot?.chess || {};

  async function newPuzzle() {
    setBusy(true); setResult(null); setNote(null); setVoice(null);
    try {
      const r = await window.ketcode.coach.puzzleNew();
      setState(r); setNote(null);
    } catch (e) { setNote({ kind: "bad", text: e.message }); }
    setBusy(false);
  }

  // The pattern in words, from the local model. The engine already decided the outcome; this
  // only dresses it up, and it disappears entirely if the model is not answering.
  async function narrate() {
    try {
      const n = await window.ketcode.coach.narrate();
      if (n && n.ok && n.text) setVoice({ text: n.text, tier: n.tier });
    } catch { /* narration is decoration, never a failure */ }
  }

  async function movePuzzle(m) {
    setBusy(true);
    try {
      const r = await window.ketcode.coach.puzzleMove(`${m.from}${m.to}`);
      if (!r.ok && r.retry) { setNote({ kind: "warn", text: r.error }); if (r.view) setState((s) => ({ ...s, puzzle: r.view })); }
      else if (!r.ok) setNote({ kind: "bad", text: r.error || "illegal move" });
      else {
        setState((s) => ({ ...s, puzzle: r.view }));
        if (r.solved) {
          setNote({ kind: "good", text: r.explanation || "Solved." });
          narrate();
          setResult({ kind: "solved", elo: r.outcome?.puzzleElo, delta: r.outcome?.delta, streak: r.outcome?.streak });
        } else if (r.solved === false && r.outcome) {
          setNote({ kind: "bad", text: r.explanation || "Missed." });
          narrate();
          setResult({ kind: "missed", elo: r.outcome.puzzleElo, delta: r.outcome.delta, streak: 0 });
          setLastMisses(await window.ketcode.coach.chessState().then((x) => x.profile.missesByMotif));
        } else if (r.awaitingReply) setNote({ kind: "info", text: `They played ${r.view.progress.opponentSan}. Now finish it.` });
      }
    } catch (e) { setNote({ kind: "bad", text: e.message }); }
    setBusy(false);
  }

  async function newGame(color) {
    setBusy(true); setResult(null); setNote(null);
    try { setState(await window.ketcode.coach.chessNew({ color })); } catch (e) { setNote({ kind: "bad", text: e.message }); }
    setBusy(false);
  }

  async function moveGame(m) {
    setBusy(true);
    try {
      const r = await window.ketcode.coach.chessMove(`${m.from}${m.to}`);
      if (!r.ok) setNote({ kind: "bad", text: r.error });
      else {
        setState((s) => ({ ...s, game: r.view }));
        if (r.view.over) {
          const won = r.view.color === "w" ? r.view.result === "1-0" : r.view.result === "0-1";
          const draw = r.view.result === "1/2-1/2";
          setResult({ kind: draw ? "draw" : won ? "win" : "loss", reason: r.view.reason });
          const st = await window.ketcode.coach.chessState();
          setState(st);
          onToast?.(draw ? "Drawn." : won ? "You won the game." : "Game lost.", { kind: won ? "good" : "info" });
        }
      }
    } catch (e) { setNote({ kind: "bad", text: e.message }); }
    setBusy(false);
  }

  const puzzle = state?.puzzle;
  const game = state?.game;

  return (
    <section className="pane chess-pane" id="chessPane">
      <header className="pane-head">
        <div>
          <div className="pane-title">Ket Chess</div>
          <div className="pane-sub">Rules, search and puzzle answers run locally in JavaScript — no tokens spent on legality. Your model only narrates.</div>
        </div>
        <div className="rating-strip">
          <span className={`rating ${prof.elo > 1200 ? "hi" : ""}`} title="Playing strength — moves with games">♟ {prof.elo || 800}</span>
          <span className="rating" title="Tactical rating — moves with puzzles">◈ {prof.puzzleElo || 750}</span>
          <span className="rating ghost">{prof.games || 0} games · {prof.wins || 0}W/{prof.draws || 0}D/{prof.losses || 0}L</span>
          <span className="rating ghost">streak {prof.streak || 0} · best {prof.best || 0}</span>
        </div>
      </header>

      <div className="tabs" role="tablist">
        <button className={`tab${tab === "puzzles" ? " on" : ""}`} onClick={() => setTab("puzzles")}>Puzzles</button>
        <button className={`tab${tab === "play" ? " on" : ""}`} onClick={() => setTab("play")}>Play a game</button>
      </div>

      {tab === "puzzles" ? (
        <div className="chess-grid">
          <div className="board-col">
            {puzzle ? (
              <>
                <div className="ask-bar">
                  <span className="ask">{puzzle.ask}</span>
                  <span className="motif" title="The pattern this puzzle teaches">{puzzle.motif}</span>
                  <span className="band">rating band {Array.isArray(puzzle.eloBand) ? `${puzzle.eloBand[0]}–${puzzle.eloBand[1]}` : "—"}</span>
                </div>
                <Board view={puzzle} moves={(puzzle.progress && puzzle.progress.san) || []} onMove={movePuzzle} disabled={busy || puzzle.solved || puzzle.failed}
                  onHint={async () => {
                    const h = await window.ketcode.coach.puzzleHint();
                    setNote({ kind: "info", text: h.hint });
                    // the store owns "hinted" (it discounts the rating afterwards) — re-read it, never fake it
                    setState(await window.ketcode.coach.chessState());; }} />
              </>
            ) : <div className="empty big">Loading a proven puzzle…</div>}
          </div>
          <div className="side-col">
            <div className="card">
              <div className="card-h">This set</div>
              <div className="kpis">
                <div><b>{prof.puzzlesSolved || 0}</b><span>solved</span></div>
                <div><b>{prof.puzzlesSeen || 0}</b><span>seen</span></div>
                <div><b>{prof.streak || 0}</b><span>streak</span></div>
              </div>
              {lastMisses || prof.missesByMotif ? (
                <div className="miss-list">
                  <div className="miss-h">Patterns you miss</div>
                  {Object.entries(prof.missesByMotif || {}).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([m, n]) => (
                    <div key={m} className="miss-row"><span>{m}</span><b>×{n}</b></div>
                  ))}
                  {!Object.keys(prof.missesByMotif || {}).length ? <div className="empty">Nothing missed yet.</div> : null}
                  <div className="hint-line">A missed pattern becomes a question tomorrow, not just a lost puzzle.</div>
                </div>
              ) : null}
              <button className="btn primary" onClick={newPuzzle} disabled={busy}>Next puzzle</button>
            </div>
            {note ? <div className={`note ${note.kind}`} id="chessNote">{note.text}</div> : null}
            {result ? (
              <div className={`result-card ${result.kind}`}>
                {result.kind === "solved" ? <><b>Solved</b><span>puzzle Elo {result.elo} ({result.delta >= 0 ? "+" : ""}{result.delta}), streak {result.streak}</span></>
                  : result.kind === "missed" ? <><b>Missed</b><span>puzzle Elo {result.elo} ({result.delta >= 0 ? "+" : ""}{result.delta}) — logged as a weak pattern</span></>
                  : result.kind === "win" ? <><b>You won</b><span>{result.reason}</span></>
                  : result.kind === "draw" ? <><b>Drawn</b><span>{result.reason}</span></>
                  : <><b>Lost</b><span>{result.reason}</span></>}
                {voice ? (
                  <p className={`voice ${voice.tier}`}>
                    “{voice.text}”
                    <em>{voice.tier === "local" ? "your local model, on this pattern" : "written offline — start the local engine for the live version"}</em>
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="chess-grid">
          <div className="board-col">
            {game ? (
              <>
                <div className="ask-bar">
                  <span className="ask">{game.over ? `Game over — ${resultText(game)} (${game.reason || "finished"})` : game.turn === game.color ? "Your move" : "Opponent thinking…"}</span>
                  <span className="band">opponent {game.oppElo} · you play {game.color === "w" ? "white" : "black"}</span>
                  {/* without this a finished game was a dead end: the board stayed up and nothing
                      let you sit down again without leaving the pane */}
                  <span className="ask-actions">
                    <button className={`btn sm${game.over ? " primary" : ""}`} onClick={() => newGame(game.color)} disabled={busy} title={`Reset the opponent to your Elo and start over as ${game.color === "w" ? "white" : "black"}`}>Play again</button>
                    {game.over ? <button className="btn sm" onClick={() => newGame(game.color === "w" ? "b" : "w")} disabled={busy}>Switch colour</button> : null}
                  </span>
                </div>
                <Board view={game} onMove={moveGame} disabled={busy || game.over} />
              </>
            ) : (
              <div className="setup">
                <div className="setup-title">Pick your colour. The opponent is set from your Elo ({prof.elo || 800}) and plays at that strength — including the mistakes that band actually makes.</div>
                <div className="setup-row">
                  <button className="btn primary" onClick={() => newGame("w")} disabled={busy}>Play white</button>
                  <button className="btn" onClick={() => newGame("b")} disabled={busy}>Play black</button>
                  <button className="btn" onClick={() => newGame(Math.random() < 0.5 ? "w" : "b")} disabled={busy}>Random</button>
                </div>
              </div>
            )}
          </div>
          <div className="side-col">
            <div className="card">
              <div className="card-h">Ladder</div>
              <div className="kpis"><div><b>{prof.elo || 800}</b><span>playing Elo</span></div><div><b>{prof.games || 0}</b><span>games</span></div><div><b>{prof.wins || 0}</b><span>wins</span></div></div>
              <div className="hint-line">K-factor 24 (18 in short games), so a win against a stronger opponent moves you more.</div>
              <div className="setup-row">
                <button className="btn sm" onClick={async () => { const r = await window.ketcode.coach.chessUndo(); if (r.ok) setState((s) => ({ ...s, game: r.view })); else setNote({ kind: "bad", text: r.error }); }} disabled={!game || busy || game.over}>Undo</button>
                <button className="btn sm danger" onClick={async () => {
                  const r = await window.ketcode.coach.chessResign();
                  if (!r.ok) { setNote({ kind: "bad", text: r.error || "no game to resign" }); return; }
                  setResult({ kind: "loss", reason: r.result?.reason || "resigned" });
                  // the store already reports over + result + no legal moves, and Elo has moved,
                  // so take the whole snapshot rather than patching one field locally
                  setState(await window.ketcode.coach.chessState());
                }} disabled={!game || game.over}>Resign</button>
                <button className="btn sm" onClick={() => newGame(game?.color || "w")}>New game</button>
              </div>
            </div>
            {note ? <div className={`note ${note.kind}`}>{note.text}</div> : null}
          </div>
        </div>
      )}
    </section>
  );
}
