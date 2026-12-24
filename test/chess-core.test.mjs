// V5.16 Ket Chess — the move generator, the evaluator and the puzzle miner.
//
// Perft is the reason this file exists. The node counts below are published values that
// independent engines agree on (Chess Programming Wiki, "Perft Results"), so they are truth
// rather than a number I typed and hoped for. A previous "unexplained gap" here turned out to
// be a typo in the FEN — a lower-case "b" where the reference position has a WHITE bishop on
// g5 — which is exactly the kind of thing this file is meant to catch. If a row ever fails,
// bisect legalMoves with a divide-perft; do not edit the expected number.
import { describe, expect, it } from "vitest";
import path from "node:path";

const appRoot = path.join(__dirname, "..");
const chess = require(path.join(appRoot, "electron", "chess.cjs"));

const sans = (st) => chess.legalMoves(st).map((m) => chess.sanOf(st, m));
const VAL = { P: 100, N: 320, B: 335, R: 500, Q: 900, K: 0 };
/** Material, counted from the board — deliberately NOT chess.evaluate(), which is what the miner is judged against. */
const material = (st) => st.board.reduce((sum, q) => (!q ? sum : sum + (chess.isWhite(q) ? 1 : -1) * (VAL[chess.typeOf(q).toUpperCase()] || 0)), 0);

const play = (st, uci) => {
  const mv = chess.legalMoves(st).find((m) => chess.uciOf(m) === uci);
  expect(mv, `${uci} is not legal in ${chess.toFen(st)}`).toBeTruthy();
  return chess.makeMove(st, mv);
};

const PERFT = [
  ["startpos", "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", [20, 400, 8902, 197281]],
  ["kiwipete", "r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1", [48, 2039, 97862]],
  ["pos3 ep-pin", "8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", [14, 191, 2812, 43238]],
  ["pos4 promo race", "r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1", [6, 264, 9467]],
  ["pos5 underpromos", "rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8", [44, 1486, 62379]],
  ["pos6 kitchen sink", "r4rk1/1pp1qppp/p1np1n2/2b1p1B1/2B1P1b1/P1NP1N2/1PP1QPPP/R4RK1 w - - 0 10", [46, 2079, 89890, 3894594]],
];

describe("perft matches the published reference counts", () => {
  for (const [name, fen, expected] of PERFT) {
    it(`${name}: depths 1-${expected.length}`, () => {
      const st = chess.fromFen(fen);
      expect(st, `FEN rejected: ${fen}`).toBeTruthy();
      expect(expected.map((_, i) => chess.perft(st, i + 1))).toEqual(expected);
    });
  }

  it("legalMoves() agrees with perft(1) — the renderer draws from the same list", () => {
    for (const [, fen, expected] of PERFT) expect(chess.legalMoves(chess.fromFen(fen))).toHaveLength(expected[0]);
  });

  it("toFen round-trips the board, turn, castling rights and ep square", () => {
    for (const [, fen] of PERFT) {
      const [board, turn, castles, ep] = fen.split(" ");
      expect(chess.toFen(chess.fromFen(fen)).split(" ").slice(0, 4).join(" ")).toBe(`${board} ${turn} ${castles} ${ep}`);
    }
  });
});

describe("rules the puzzles depend on", () => {
  it("the opening position is level and has the 20 book moves", () => {
    const st = chess.fromFen(chess.START_FEN);
    expect(sans(st).sort()).toEqual(
      ["a3", "a4", "b3", "b4", "c3", "c4", "d3", "d4", "e3", "e4", "f3", "f4", "g3", "g4", "h3", "h4", "Na3", "Nc3", "Nf3", "Nh3"].sort(),
    );
    expect(Math.round(chess.evaluate(st))).toBe(0);
    expect(chess.status(st).over).toBe(false);
  });

  it("keeps a pinned rook on its file", () => {
    // Re2 is pinned by Qe8 against Ke1: only e-file moves may be generated.
    const off = sans(chess.fromFen("4q1k1/8/8/8/8/8/4R3/4K2R w - - 0 1")).filter((s) => /^R/.test(s) && !/^Re/.test(s));
    expect(off).toEqual(expect.arrayContaining(["Rh2", "Rh3", "Rh4", "Rh5", "Rh6", "Rh7", "Rh8+", "Rg1+", "Rf1"]));
    expect(off.some((s) => /^R[a-d]/.test(s) || /^R[fg]2/.test(s))).toBe(false); // a2/b2/c2/d2/f2/g2 are all illegal
  });

  it("castles both ways on an empty board, and refuses a square the queen covers", () => {
    const free = sans(chess.fromFen("r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1"));
    expect(free).toEqual(expect.arrayContaining(["O-O", "O-O-O"]));
    // Qa7 runs the a7-g1 diagonal: g1 is covered, so short castling is out, long is fine.
    const short = sans(chess.fromFen("4k3/q7/8/8/8/8/8/R3K2R w KQ - 0 1"));
    expect(short).not.toContain("O-O");
    expect(short).toContain("O-O-O");
    expect(short).not.toContain("Kf2"); // and the king may not step onto that diagonal either
    // in check: no castling at all
    const checked = sans(chess.fromFen("4k3/8/8/8/8/8/4q3/R3K2R w KQ - 0 1"));
    expect(checked).not.toContain("O-O");
    expect(checked).not.toContain("O-O-O");
  });

  it("takes en passant and deletes the pawn that just double-pushed", () => {
    const st = chess.fromFen("rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3");
    const mv = chess.legalMoves(st).find((m) => m.ep);
    expect(chess.uciOf(mv)).toBe("e5f6");
    expect(chess.sanOf(st, mv)).toBe("exf6");
    const after = chess.makeMove(st, mv);
    expect(chess.toFen(after).split(" ")[0]).toBe("rnbqkbnr/ppp1p1pp/5P2/3p4/8/8/PPPP1PPP/RNBQKBNR");
    expect(after.ep).toBeNull();
  });

  it("promotes to all four pieces and the queen promotes with check", () => {
    const st = chess.fromFen("4k3/P7/8/8/8/8/8/4K3 w - - 0 1");
    expect(sans(st).filter((s) => s.includes("=")).sort()).toEqual(["a8=B", "a8=N", "a8=Q+", "a8=R+"]);
    const after = play(st, "a7a8q");
    expect(after.board[chess.parseSq("a8")]).toBe("Q");
    expect(sans(after)).toEqual(expect.arrayContaining(["Kd7", "Kf7", "Ke7"])); // not stalemate: it is only check
  });

  it("sees mate, stalemate and insufficient material", () => {
    expect(chess.status(chess.fromFen("rnb1kbnr/pppp1ppp/8/4p3/6Pq/5P2/PPPPP2P/RNBQKBNR w KQkq - 1 3"))).toMatchObject({ over: true, result: "0-1", reason: "checkmate" });
    expect(chess.status(chess.fromFen("7k/5Q2/6K1/8/8/8/8/8 b - - 0 1"))).toMatchObject({ over: true, result: "1/2-1/2", reason: "stalemate" });
    expect(chess.insufficient(chess.fromFen("4k3/8/8/8/8/8/8/4K1N1 w - - 0 1"))).toBe(true);
    expect(chess.insufficient(chess.fromFen(chess.START_FEN))).toBe(false);
  });

  it("replays the opening of a Ruy Lopez and keeps SAN and FEN in step", () => {
    let st = chess.fromFen(chess.START_FEN);
    const line = [];
    for (const uci of ["e2e4", "e7e5", "g1f3", "b8c6", "f1b5", "g8f6", "e1g1", "f6e4"]) {
      const mv = chess.legalMoves(st).find((m) => chess.uciOf(m) === uci);
      expect(mv, `${uci} illegal after ${chess.toFen(st)}`).toBeTruthy();
      line.push(chess.sanOf(st, mv));
      st = chess.makeMove(st, mv);
    }
    expect(line).toEqual(["e4", "e5", "Nf3", "Nc6", "Bb5", "Nf6", "O-O", "Nxe4"]);
    expect(chess.toFen(st)).toBe("r1bqkb1r/pppp1ppp/2n5/1B2p3/4n3/5N2/PPPP1PPP/RNBQ1RK1 w kq - 0 5");
  });
});

describe("the puzzle bank only contains provable puzzles", () => {
  const bank = chess.minePuzzles({ count: 12, elo: 1500, seed: 7, maxScan: 900 });
  const themes = new Set(bank.map((p) => `${p.theme}${p.plies}`));

  it("the same seed mines the same bank (the 10-minute cache relies on this)", () => {
    const again = chess.minePuzzles({ count: 12, elo: 1500, seed: 7, maxScan: 900 });
    expect(again.map((x) => x.id)).toEqual(bank.map((x) => x.id));
  });

  it("mines mate-in-1, mate-in-2 and material wins for a 1500 player", () => {
    expect(bank.length).toBeGreaterThan(4);
    expect(themes.has("mate1")).toBe(true);
    expect(themes.has("mate2")).toBe(true);
    expect(themes.has("win1")).toBe(true);
    for (const p of bank) {
      expect(p.id && p.fen && p.san && p.uci && p.motif).toBeTruthy();
      expect(p.eloBand).toHaveLength(2);
      expect(p.eloBand[0]).toBeLessThan(p.eloBand[1]);
      expect(["w", "b"]).toContain(p.side);
      expect(chess.fromFen(p.fen).turn).toBe(p.side);
    }
  });

  it("a weaker rating gets easier puzzles: no mate-in-2 below 1000", () => {
    const easy = chess.minePuzzles({ count: 10, elo: 800, seed: 11, maxScan: 700 });
    expect(easy.length).toBeGreaterThan(0);
    expect(easy.every((p) => p.plies === 1)).toBe(true);
    expect(easy.some((p) => p.theme === "mate")).toBe(true);
  });

  it("every key move is legal, and the stored SAN matches the board", () => {
    for (const p of bank) {
      const st = chess.fromFen(p.fen);
      const mv = chess.legalMoves(st).find((m) => chess.uciOf(m) === p.uci);
      expect(mv, `${p.id}: ${p.uci} illegal in ${p.fen}`).toBeTruthy();
      expect(chess.sanOf(st, mv)).toBe(p.san);
      expect(mv.piece).toBeTruthy();
    }
  });

  it("mate-in-1s mate, mate-in-2s mate against EVERY defence, wins really win", () => {
    for (const p of bank) {
      let st = chess.fromFen(p.fen);
      st = chess.makeMove(st, chess.legalMoves(st).find((m) => chess.uciOf(m) === p.uci));
      if (p.theme === "win") {
        // Count the pieces by hand instead of trusting evaluate(): a "win material" puzzle has
        // to still be won on material after the engine's answer, and after the MEDIAN of the
        // plausible answers. (The worst answer over all 30+ replies is not asserted: the reply
        // the static eval hates can be the one a deeper search likes, and the coach always
        // plays bestMove, so that line never reaches the learner.)
        const before = material(chess.fromFen(p.fen)) * (p.side === "w" ? 1 : -1);
        const gains = chess.legalMoves(st).map((r) => material(chess.makeMove(st, r)) * (p.side === "w" ? 1 : -1) - before);
        const answer = chess.bestMove(st, { depth: 2, nodeBudget: 2500 });
        const held = answer ? material(chess.makeMove(st, answer.move)) * (p.side === "w" ? 1 : -1) - before : Math.max(...gains);
        expect(held, `${p.id} (${p.motif}) loses the gain back: ${held}cp after the answer`).toBeGreaterThanOrEqual(150);
        const sorted = [...gains].sort((a, b) => a - b);
        expect(sorted[Math.floor(sorted.length / 2)], `${p.id} (${p.motif}) is only good against one reply`).toBeGreaterThanOrEqual(150);
        continue;
      }
      if (p.plies === 1) {
        expect(chess.status(st).reason, `${p.id} is not mate after ${p.san}`).toBe("checkmate");
        continue;
      }
      // mate in 2: whatever the defender plays, one move must finish it
      const replies = chess.legalMoves(st);
      expect(replies.length).toBeGreaterThan(0);
      for (const r of replies) {
        const after = chess.makeMove(st, r);
        expect(chess.matesInOne(after).length, `${p.id}: no mate after ${chess.sanOf(st, r)}`).toBeGreaterThan(0);
      }
      // and the stored proof tree has to cover the defence the engine actually plays first
      const first = p.defenses && p.defenses[0];
      if (first) {
        const after = chess.makeMove(st, chess.legalMoves(st).find((m) => chess.uciOf(m) === first.reply));
        const mate = chess.legalMoves(after).find((m) => chess.uciOf(m) === first.mate);
        expect(mate, `${p.id}: ${first.mate} is not legal after ${first.reply}`).toBeTruthy();
        expect(chess.status(chess.makeMove(after, mate)).reason).toBe("checkmate");
      }
    }
  });

  it("matesInOne returns only real mates, and bestMove finds them first", () => {
    const st = chess.fromFen("6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1");
    expect(chess.matesInOne(st).map((m) => chess.sanOf(st, m))).toEqual(["Ra8#"]);
    for (const m of chess.matesInOne(st)) expect(chess.status(chess.makeMove(st, m)).reason).toBe("checkmate");
    expect(chess.matesInOne(chess.fromFen(chess.START_FEN))).toHaveLength(0);
    const best = chess.bestMove(st, { depth: 3 });
    expect(chess.uciOf(best.move)).toBe("a1a8");
    expect(best.matesIn).toBe(1);
  });

  it("rating maths stays inside the model", () => {
    expect(chess.expectedScore(1200, 1200)).toBeCloseTo(0.5, 6);
    expect(chess.expectedScore(2000, 1200)).toBeGreaterThan(0.95);
    expect(chess.expectedScore(800, 1600)).toBeLessThan(0.05);
    // a stronger profile means more depth and fewer blunders — that is how the opponent scales
    const strong = chess.eloProfile(2000);
    const weak = chess.eloProfile(700);
    expect(strong.depth).toBeGreaterThan(weak.depth);
    expect(strong.blunder).toBeLessThan(weak.blunder);
    expect(chess.eloProfile(99999).elo).toBeLessThanOrEqual(2800); // clamped, never absurd
    // and the mining RNG is reproducible, so a puzzle seed means the same bank next time
    const a = chess.mulberry32(1234);
    const b = chess.mulberry32(1234);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
    expect(chess.mulberry32(1234)()).toBeLessThan(1);
  });
});
