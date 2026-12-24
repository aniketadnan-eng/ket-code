// V5.16 Ket Coach — the learner model: validation, SRS, Elo, personality, the chess ladder.
// Nothing here calls a model. That is the design: the store owns truth, the writer only supplies text.
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const { CoachStore, validateItem, needsCloud, SRS_INTERVALS, TOPIC_KEYS, DEFAULT_SCRIPT } = require(path.join(appRoot, "electron", "coach.cjs"));

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ket-coach-"));
const NOW = 1798000000000;
const open = (over = {}) => ({ topic: "algebra", stem: "Solve 3x - 7 = 2x + 5 for x.", options: ["x = 12", "x = 2", "x = -2", "x = 1"], answer: 0, why: "Move the x terms left and the numbers right: x = 12. Dropping the sign on the 7 is what gives -2.", difficulty: 2, ...over });

describe("question validation", () => {
  it("accepts a well-formed item and normalises it", () => {
    const r = validateItem(open());
    expect(r.ok).toBe(true);
    expect(r.item.needsCloud).toBe(false);
    expect(r.item.topic).toBe("algebra");
  });

  it("rejects the shapes a model actually produces", () => {
    const cases = [
      [{ options: ["a", "b", "c"] }, /exactly 4 options/],
      [{ options: ["a", "b", "c", "c"] }, /distinct|duplicate|same/i],
      [{ answer: 4 }, /answer index/],
      [{ why: "Because." }, /why|explanation/],
      [{ stem: "2+2?" }, /stem/i],
      [{ options: ["a", "all of the above", "c", "d"] }, /all of the above|none of the above/i],
    ];
    for (const [patch, re] of cases) {
      const r = validateItem(open(patch));
      expect(r.ok, JSON.stringify(patch)).toBe(false);
      expect(r.errors.join(" ")).toMatch(re);
    }
  });

  it("flags the items that need a deeper solver, and not the routine ones", () => {
    expect(needsCloud(open())).toBe(false);
    // the writer's own "I am not sure" flag survives validation — that is the escalation channel
    expect(validateItem(open({ needsCloud: true })).item.needsCloud).toBe(true);
    expect(needsCloud(open({ topic: "calculus", difficulty: 5, stem: "Evaluate the double integral of x*y over the triangle with vertices (0,0), (1,0), (0,1)." }))).toBe(true);
  });
});

describe("the learner model", () => {
  it("ingests a packet, keeps the valid items and reports the rejects", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const ing = c.ingestPacket({ items: [open(), open({ stem: "What is 2+2?", options: ["4", "5", "6", "7"], answer: 0, why: "Counting.", topic: "logic" })], tier: "local" });
    expect(ing.accepted).toHaveLength(1);
    expect(ing.rejected).toHaveLength(1);
    expect(ing.rejected[0].errors.join(" ")).toMatch(/why|stem/i);
    expect(c.snapshot().items.map((x) => x.id)).toEqual([ing.accepted[0].id]);
    const st = c.snapshot().stats;
    expect(st.validated).toBe(1);
    expect(st.rejected).toBe(1); // counted, so the UI can say how much of the model's output was junk
  });

  it("moves mastery and the SRS ladder up on a correct answer, collapses it on a miss", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const { accepted } = c.ingestPacket({ items: [open()], tier: "local" });
    const id = accepted[0].id;
    const good = c.recordAnswer({ itemId: id, ok: true, ms: 5000, chosen: 0 });
    expect(good.ok).toBe(true);
    expect(good.topic.correct).toBe(1);
    expect(good.topic.streak).toBe(1);
    expect(good.dueInDays).toBe(SRS_INTERVALS[Math.min(2, SRS_INTERVALS.length - 1)]);
    const bad = c.recordAnswer({ itemId: id, ok: false, ms: 900, chosen: 1 });
    expect(bad.topic.lapses).toBe(1);
    expect(bad.topic.ease).toBeLessThan(good.topic.ease);   // punished, with a floor
    expect(bad.topic.streak).toBe(0);
    expect(bad.dueInDays).toBeLessThan(good.dueInDays);    // and it comes back sooner
    expect(bad.topic.dueAt).toBeLessThan(NOW + 24 * 3600 * 1000);
    expect(bad.mastery).toBeLessThanOrEqual(good.mastery);
  });

  it("a hinted solve counts for less than an unaided one", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const a = c.recordAnswer({ itemId: c.ingestPacket({ items: [open()], tier: "local" }).accepted[0].id, ok: true, hinted: true });
    const d = c.recordAnswer({ itemId: c.ingestPacket({ items: [open({ stem: "Factorise x^2 - 9 over the integers." })], tier: "local" }).accepted[0].id, ok: true, hinted: false });
    expect(d.delta).toBeGreaterThan(a.delta);
  });

  it("tracks what the learner picked wrong, and learns traits from it", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const id = c.ingestPacket({ items: [open()], tier: "local" }).accepted[0].id;
    c.recordAnswer({ itemId: id, ok: false, ms: 700, chosen: 3 });
    c.recordAnswer({ itemId: id, ok: false, ms: 600, chosen: 1 });
    const s = c.snapshot();
    const item = s.items.find((x) => x.id === id);
    expect(item.wrongChoices).toEqual([3, 1]);
    expect(item.misses).toBe(2);
    // traits are {value, evidence}; a fast wrong pick on a numeric stem reads as guessing
    expect(Object.keys(s.traits).length).toBeGreaterThan(0);
    for (const t of Object.values(s.traits)) {
      expect(t.value).toBeGreaterThanOrEqual(0);
      expect(t.value).toBeLessThanOrEqual(1);
      expect(t.evidence).toBeGreaterThan(0);
    }
    expect(s.notes.some((n) => /algebra/i.test(n.text))).toBe(true);
  });

  it("only ever asks a question that is due, and the template bank covers a cold start", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    expect(c.dueItems(6)).toHaveLength(0); // fresh store: nothing learned, nothing due
    const pack = c.templatePacket(4);
    expect(pack.length).toBeGreaterThan(0);
    for (const it of pack) {
      expect(it.options).toHaveLength(4);
      expect(new Set(it.options).size).toBe(4);
      expect([0, 1, 2, 3]).toContain(it.answer);
      expect(it.options[it.answer]).toBeTruthy();
      expect(it.why.length).toBeGreaterThan(12);
    }
    // the correct option must not always sit in the same seat
    const seats = c.templatePacket(12).map((x) => x.answer);
    expect(new Set(seats).size).toBeGreaterThan(1);
    expect(TOPIC_KEYS.length).toBeGreaterThan(4);
    expect(DEFAULT_SCRIPT).toMatch(/{{count}}/);
  });

  it("survives a reload: the learner is on disk, not in memory", () => {
    const dir = tmp();
    const a = new CoachStore(dir, { now: () => NOW });
    const id = a.ingestPacket({ items: [open()], tier: "local" }).accepted[0].id;
    a.recordAnswer({ itemId: id, ok: true, ms: 1000 });
    const b = new CoachStore(dir, { now: () => NOW });
    expect(b.snapshot().items.map((x) => x.id)).toEqual([id]);
    expect(b.snapshot().topics.find((t) => t.name === "algebra").correct).toBe(1);
    expect(b.snapshot().profile.elo).toBeGreaterThan(a.constructor ? 0 : 0);
  });
});

describe("chess: the board and the ladder", () => {
  it("starts a game the renderer can draw, from the correct side", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const v = c.startGame({});
    expect(v.fen).toBe(require(path.join(appRoot, "electron", "chess.cjs")).START_FEN);
    expect(v.legal).toHaveLength(20);
    expect(v.turn).toBe("w");
    expect(v.color).toBe("w");
    expect(v.evalCp).toBe(0);
    expect(v.oppElo).toBeGreaterThanOrEqual(500);
    const asBlack = c.startGame({ color: "b" });
    expect(asBlack.color).toBe("b");
    expect(asBlack.turn).toBe("b"); // the engine opened, so it is the learner's move again
    expect(asBlack.san).toHaveLength(1);
  });

  it("answers a legal move, refuses an illegal one, and the opponent replies", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    c.startGame({});
    const r = c.chessMove({ uci: "e2e4" });
    expect(r.ok).toBe(true);
    expect(r.view.san[0]).toBe("e4");
    expect(r.view.san).toHaveLength(2);        // engine answered
    expect(r.view.turn).toBe("w");             // and it is the learner's move again
    expect(r.view.lastMove).toMatchObject({ from: expect.any(String), to: expect.any(String), san: expect.any(String) });
    expect(r.view.history.length + r.view.san.length).toBeGreaterThan(0);
    const bad = c.chessMove({ uci: "e2e5" });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/illegal/i);
    const gone = c.chessMove({});
    expect(gone.ok).toBe(false);
  });

  it("undo walks the game back a full pair of plies", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    c.startGame({});
    c.chessMove({ uci: "e2e4" });
    const before = c.chessView().san.join(" ");
    expect(before.split(" ")).toHaveLength(2);
    const back = c.chessUndo();
    expect(back.ok).toBe(true);
    expect(back.view.san).toHaveLength(0);
    expect(back.view.fen).toBe(require(path.join(appRoot, "electron", "chess.cjs")).START_FEN);
  });

  it("resigning ends the game, flips the board shut and moves Elo the right way", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    c.startGame({});
    const elo = c.snapshot().profile.elo;
    c.chessMove({ uci: "e2e4" });
    const out = c.chessResign();
    expect(out.ok).toBe(true);
    // the view is the contract with the renderer: over + result + no clickable moves
    expect(out.view.over).toBe(true);
    expect(out.view.result).toBe("0-1");
    expect(out.view.reason).toBe("resigned");
    expect(out.view.legal).toHaveLength(0);
    expect(c.chessMove({ uci: "d7d5" }).ok).toBe(false);
    expect(c.snapshot().profile.elo).toBeLessThan(elo);
    expect(c.snapshot().chess).toMatchObject({ games: 1, losses: 1, wins: 0 });
    // and a takeback after resigning starts a game again instead of keeping the result card
    const back = c.chessUndo();
    expect(back.ok).toBe(true);
    expect(back.view.over).toBe(false);
    expect(back.view.legal.length).toBeGreaterThan(0);
  });

  it("plays a lost position out: the engine finishes it and the ladder adjudicates", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    c.startGame({ oppElo: 1900 });
    // deterministic: hand the learner a lost position as black. One king shuffle, and a 1900
    // engine has Ra8# — that tests the whole loop (move, reply, adjudicate, rate) without
    // relying on how many plies a random walk happens to survive.
    const chess = require(path.join(appRoot, "electron", "chess.cjs"));
    c.data.game.color = "b";
    c.data.game.fen = "6k1/5ppp/8/8/8/8/5PPP/R5K1 b - - 0 1";
    c.data.game.oppElo = 900; // near the learner's rating, so losing this has to cost Elo
    c.persist();
    const before = c.chessView();
    expect(before.color).toBe("b");
    expect(before.oppElo).toBe(900);
    expect(before.turn).toBe("b");
    expect(before.legal.length).toBeGreaterThan(0);
    const after = c.chessMove({ uci: "g8h8" });
    expect(after.ok).toBe(true);
    expect(after.view.over).toBe(true);
    expect(after.view.result).toBe("1-0");
    expect(after.view.reason).toBe("checkmate");
    expect(after.view.legal).toHaveLength(0); // the board shuts when the game is done
    expect(after.view.san).toEqual(["Kh8", "Ra8#"]);
    expect(chess.status(chess.fromFen(after.view.fen)).reason).toBe("checkmate");
    const prof = c.snapshot().chess;
    expect(prof).toMatchObject({ games: 1, losses: 1, wins: 0 });
    expect(c.snapshot().profile.elo).toBeLessThan(800); // K 24 × (0 − 0.36) ≈ −9
    // and the ladder was written into the view the renderer shows
    expect(c.chessState().game.status).toBe("over");
    expect(c.chessState().game.result).toBe("loss");
  });

  it("keeps a normal game consistent: turns alternate and the engine always answers", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    c.startGame({ oppElo: 1200 });
    for (let i = 0; i < 10; i++) {
      const v = c.chessView();
      if (v.over) break;
      expect(v.turn).toBe(v.color); // never asked to move for the wrong side
      const played = v.san.length; // numbers, not the array: chessView shares it
      const mv = v.legal[(i * 3) % v.legal.length];
      const r = c.chessMove({ uci: `${mv.from}${mv.to}` });
      expect(r.ok).toBe(true);
      expect(r.view.san).toHaveLength(played + 2); // my move plus the engine's answer
      expect(r.view.turn).toBe(r.view.color);
      expect(r.view.evalCp).toBeTypeOf("number");
    }
    const v = c.chessView();
    expect(v.moves).toBeGreaterThanOrEqual(2);
    expect(v.over).toBe(false);
  });

  it("mines a puzzle and solves it: one step, or a key move plus the forced reply", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const p = c.puzzleNew();
    expect(p, "mining produced no puzzle").toBeTruthy();
    expect(p.ask).toMatch(/Mate in \d|Win material/);
    expect(p.legal.length).toBeGreaterThan(0);
    // the renderer reads turn/check from the view, so they have to be there for puzzles too
    expect(p.turn).toBe(p.side);
    expect(typeof p.check).toBe("boolean");
    expect(p.solved).toBe(false);
    expect(p.failed).toBe(false);
    const right = c.puzzleMove({ uci: p.uci });
    expect(right.ok).toBe(true);
    if (p.plies === 2) {
      // the opponent answers, and only the proven mating move is accepted next
      expect(right.solved).toBe(false);
      expect(right.view.progress.expect).toMatch(/^[a-h][1-8][a-h][1-8]$/);
      const follow = c.puzzleMove({ uci: right.view.progress.expect });
      expect(follow.view.solved).toBe(true);
      expect(follow.outcome.delta).toBeGreaterThan(0);
    } else {
      expect(right.view.solved).toBe(true);
      expect(right.outcome.delta).toBeGreaterThan(0);
    }
    const prof = c.snapshot().chess;
    expect(prof.puzzleElo).toBeGreaterThan(750);
    expect(prof.streak).toBe(1);
    expect(prof.puzzlesSolved).toBe(1);
    expect(prof.puzzlesSeen).toBe(1);
    // a finished puzzle refuses more moves rather than drifting
    expect(c.puzzleMove({ uci: p.uci }).ok).toBe(false);
  });

  it("a mate-in-2 exists once the puzzle rating is high enough, and its proof tree is real", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    c.data.profile.puzzleElo = 1700;
    const two = c.puzzleBank(24).find((x) => x.plies === 2);
    expect(two, "no mate-in-2 mined at 1700").toBeTruthy();
    const p = c.puzzleNew({ id: two.id });
    expect(p.ask).toMatch(/Mate in 2/);
    expect(p.defenses.length).toBeGreaterThan(0);
    const step = c.puzzleMove({ uci: p.uci });
    expect(step.view.progress.opponentSan).toBeTruthy();
    // a random other move is not the mate, and must not be accepted as one
    const wrong = p.legal.find((m) => `${m.from}${m.to}` !== p.uci);
    expect(c.puzzleMove({ uci: `${wrong.from}${wrong.to}` }).ok).toBe(false);
    const done = c.puzzleMove({ uci: step.view.progress.expect });
    expect(done.view.solved).toBe(true);
    expect(done.view.progress.san.length).toBeGreaterThanOrEqual(2);
  });

  it("gives one retry, then marks it missed and turns the pattern into a question", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const p = c.puzzleNew();
    const wrong = p.legal.find((m) => `${m.from}${m.to}` !== p.uci);
    expect(wrong, "puzzle position has only one move").toBeTruthy();
    const first = c.puzzleMove({ uci: `${wrong.from}${wrong.to}` });
    expect(first.ok).toBe(false);
    expect(first.retry).toBe(true);
    expect(first.error).toMatch(/one more try/i);
    const other = p.legal.find((m) => `${m.from}${m.to}` !== p.uci && m !== wrong);
    const second = c.puzzleMove({ uci: `${other.from}${other.to}` });
    expect(second.ok).toBe(true);
    expect(second.view.failed).toBe(true);
    expect(second.view.solved).toBe(false);
    expect(second.explanation).toMatch(/The mate is in|pattern|Win material|idea/i);
    const prof = c.snapshot().chess;
    expect(prof.streak).toBe(0);
    expect(prof.puzzleElo).toBeLessThan(750);
    expect(prof.missesByMotif).toBeTruthy();
    expect(Object.keys(prof.missesByMotif)).toContain(p.motif);
    // the missed pattern comes back as words, not only as another puzzle
    expect(c.snapshot().topics.map((t) => t.name)).toContain("chess-tactics");
    const q = c.snapshot().items.find((i) => i.topic === "chess-tactics");
    expect(q, "a missed puzzle must queue a question").toBeTruthy();
    expect(q.motif).toBeTruthy();
    expect(q.options).toHaveLength(4);
    expect([0, 1, 2, 3]).toContain(q.answer);
    expect(q.options[q.answer]).toBeTruthy();
    expect(q.dueAt - NOW).toBeLessThanOrEqual(13 * 3600 * 1000); // due in about twelve hours, not next week
    expect(c.dueItems(6).map((x) => x.id)).toContain(q.id);
    // and the note quotes the question it really added
    const note = c.snapshot().notes.find((n) => n.source === "chess");
    expect(note && note.text).toBeTruthy();
    expect(note.text).toMatch(/queued|re-drill|tomorrow/i);
  });

  it("a hint is honest: it names the idea, then the puzzle is worth less", () => {
    const c = new CoachStore(tmp(), { now: () => NOW });
    const p = c.puzzleNew();
    const h = c.puzzleHint();
    expect(h.ok).toBe(true);
    expect(h.hint).toMatch(/starts on|square|piece/i);
    expect(h.square).toMatch(/^[a-h][1-8]$/);
    expect(c.puzzleView().progress.hinted).toBe(true);
    const solved = c.puzzleMove({ uci: p.uci });
    const solvedFully = p.plies === 1 ? solved.view.solved : c.puzzleMove({ uci: solved.view.progress.expect }).view.solved;
    expect(solvedFully).toBe(true);
    // a hinted solve still counts as solved, but the rating barely moves (750 -> 750..755)
    expect(c.snapshot().chess.puzzlesSolved).toBe(1);
    expect(c.snapshot().chess.puzzleElo).toBeLessThanOrEqual(755);
  });
});
