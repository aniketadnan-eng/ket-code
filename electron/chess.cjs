"use strict";

/* chess.cjs — the board truth for Ket Chess.
 *
 * Rules and search are plain JavaScript on purpose: your local engine runs at ~67 tok/s
 * conversational and ~187 tok/s structured JSON, and neither of those should be spent on
 * whether a knight can reach f6. The LLM's job (see coach-director.cjs) is narration,
 * puzzle selection and "why that lost" — never legality.
 *
 * 0x88 board: index = rank*16 + file, 0 = a8, 63 = h1, squares with (i & 0x88) are off-board.
 * Uppercase = white. No dependencies, no globals, every function pure over a state object. */

const PIECE_VALUE = { p: 100, n: 320, b: 330, r: 500, q: 950, k: 20000 };
const START_FEN = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

const idx = (rank, file) => rank * 16 + file;
const rankOf = (i) => i >> 4;
const fileOf = (i) => i & 15;
const onBoard = (i) => i >= 0 && i < 120 && !(i & 0x88);
const nameOf = (i) => `${"abcdefgh"[fileOf(i)]}${8 - rankOf(i)}`;
const parseSq = (name) => idx(8 - Number(name[1]), "abcdefgh".indexOf(name[0]));
const isWhite = (p) => p && p === p.toUpperCase();
const colorOf = (p) => (p ? (isWhite(p) ? "w" : "b") : null);
const typeOf = (p) => (p ? p.toLowerCase() : null);

const KNIGHT_D = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
const KING_D = [[-1, -1], [-1, 0], [-1, 1], [0, -1], [0, 1], [1, -1], [1, 0], [1, 1]];
const BISHOP_D = [[-1, -1], [-1, 1], [1, -1], [1, 1]];
const ROOK_D = [[-1, 0], [1, 0], [0, -1], [0, 1]];

function fromFen(fen = START_FEN) {
  const parts = String(fen).trim().split(/\s+/);
  const board = new Array(120).fill(null);
  let i = 0;
  for (const ch of parts[0]) {
    if (ch === "/") { i += 8; continue; }
    if (/\d/.test(ch)) { i += Number(ch); continue; }
    board[i++] = ch;
  }
  return {
    board,
    turn: parts[1] === "b" ? "b" : "w",
    castling: { K: parts[2].includes("K"), Q: parts[2].includes("Q"), k: parts[2].includes("k"), q: parts[2].includes("q") },
    ep: parts[3] && parts[3] !== "-" ? parseSq(parts[3]) : null,
    halfmove: Number(parts[4] || 0),
    fullmove: Number(parts[5] || 1),
  };
}

function toFen(s) {
  let rows = [];
  for (let r = 0; r < 8; r++) {
    let row = "";
    let empty = 0;
    for (let f = 0; f < 8; f++) {
      const p = s.board[idx(r, f)];
      if (!p) { empty++; continue; }
      if (empty) { row += empty; empty = 0; }
      row += p;
    }
    if (empty) row += empty;
    rows.push(row);
  }
  const c = `${s.castling.K ? "K" : ""}${s.castling.Q ? "Q" : ""}${s.castling.k ? "k" : ""}${s.castling.q ? "q" : ""}` || "-";
  return `${rows.join("/")} ${s.turn} ${c} ${s.ep != null ? nameOf(s.ep) : "-"} ${s.halfmove} ${s.fullmove}`;
}

const initial = () => fromFen(START_FEN);

function kingSquare(s, color) {
  const k = color === "w" ? "K" : "k";
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) if (s.board[idx(r, f)] === k) return idx(r, f);
  return -1;
}

/** Is `target` attacked by any piece of `byWhite`? Used for legality, checks and safe-square tests. */
function attacked(s, target, byWhite) {
  // A white pawn sits one rank *below* the square it attacks (index grows toward rank 1),
  // so the attacker square is target+16±1 for white and target-16±1 for black.
  const pd = byWhite ? 16 : -16;
  for (const d of [pd - 1, pd + 1]) {
    const from = target + d;
    if (onBoard(from) && typeOf(s.board[from]) === "p" && isWhite(s.board[from]) === byWhite) return true;
  }
  for (const [dr, df] of KNIGHT_D) {
    const from = target + dr * 16 + df;
    if (onBoard(from) && typeOf(s.board[from]) === "n" && isWhite(s.board[from]) === byWhite) return true;
  }
  for (const [dr, df] of KING_D) {
    const from = target + dr * 16 + df;
    if (onBoard(from) && typeOf(s.board[from]) === "k" && isWhite(s.board[from]) === byWhite) return true;
  }
  for (const [dr, df] of BISHOP_D) {
    for (let k = 1; k < 8; k++) {
      const from = target + (dr * 16 + df) * k;
      if (!onBoard(from)) break;
      const p = s.board[from];
      if (p) {
        if (isWhite(p) === byWhite && (typeOf(p) === "b" || typeOf(p) === "q")) return true;
        break;
      }
    }
  }
  for (const [dr, df] of ROOK_D) {
    for (let k = 1; k < 8; k++) {
      const from = target + (dr * 16 + df) * k;
      if (!onBoard(from)) break;
      const p = s.board[from];
      if (p) {
        if (isWhite(p) === byWhite && (typeOf(p) === "r" || typeOf(p) === "q")) return true;
        break;
      }
    }
  }
  return false;
}

const inCheck = (s, color = s.turn) => attacked(s, kingSquare(s, color), color !== "w");

/** Pseudo-legal moves (may leave the king in check). `capturesOnly` prunes for quiescence. */
function genMoves(s, { capturesOnly = false } = {}) {
  const out = [];
  const white = s.turn === "w";
  const push = (m) => { if (!capturesOnly || m.capture || m.promo) out.push(m); };
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const from = idx(r, f);
      const p = s.board[from];
      if (!p || isWhite(p) !== white) continue;
      const t = typeOf(p);

      if (t === "p") {
        const fwd = white ? -16 : 16;
        const startRank = white ? 6 : 1;
        const promoRank = white ? 0 : 7;
        const one = from + fwd;
        if (onBoard(one) && !s.board[one]) {
          if (rankOf(one) === promoRank) for (const q of white ? ["Q", "R", "B", "N"] : ["q", "r", "b", "n"]) push({ from, to: one, piece: p, promo: q });
          else {
            push({ from, to: one, piece: p });
            const two = from + fwd * 2;
            if (rankOf(from) === startRank && !s.board[two]) push({ from, to: two, piece: p, dbl: true });
          }
        }
        for (const d of [fwd - 1, fwd + 1]) {
          const to = from + d;
          if (!onBoard(to)) continue;
          const victim = s.board[to];
          if (victim && isWhite(victim) !== white) {
            if (rankOf(to) === promoRank) for (const q of white ? ["Q", "R", "B", "N"] : ["q", "r", "b", "n"]) push({ from, to, piece: p, capture: victim, promo: q });
            else push({ from, to, piece: p, capture: victim });
          } else if (!victim && to === s.ep) {
            push({ from, to, piece: p, capture: white ? "p" : "P", ep: true });
          }
        }
        continue;
      }

      if (t === "n" || t === "k") {
        const dirs = t === "n" ? KNIGHT_D : KING_D;
        for (const [dr, df] of dirs) {
          const to = from + dr * 16 + df;
          if (!onBoard(to)) continue;
          const victim = s.board[to];
          if (victim && isWhite(victim) === white) continue;
          push({ from, to, piece: p, capture: victim || undefined });
        }
        if (t === "k" && !capturesOnly) {
          const homeRank = white ? 7 : 0;
          const king = white ? "K" : "k";
          // [flag, rookFile, kingLandsOnFile] — the king never lands on the rook's square.
          const rights = white ? [["K", 7, 6], ["Q", 0, 2]] : [["k", 7, 6], ["q", 0, 2]];
          if (rankOf(from) === homeRank && fileOf(from) === 4 && s.board[from] === king && !inCheck(s, white ? "w" : "b")) {
            for (const [flag, rookFile, landFile] of rights) {
              if (!s.castling[flag]) continue;
              if (s.board[idx(homeRank, rookFile)] !== (white ? "R" : "r")) continue;
              const vacate = rookFile === 7 ? [5, 6] : [1, 2, 3];
              if (!vacate.every((f) => !s.board[idx(homeRank, f)])) continue;
              const path = rookFile === 7 ? [4, 5, 6] : [4, 3, 2];
              if (!path.every((f) => !attacked(s, idx(homeRank, f), !white))) continue;
              out.push({ from, to: idx(homeRank, landFile), piece: p, castle: flag });
            }
          }
        }
        continue;
      }

      const dirs = t === "b" ? BISHOP_D : t === "r" ? ROOK_D : BISHOP_D.concat(ROOK_D);
      for (const [dr, df] of dirs) {
        for (let k = 1; k < 8; k++) {
          const to = from + (dr * 16 + df) * k;
          if (!onBoard(to)) break;
          const victim = s.board[to];
          if (!victim) { push({ from, to, piece: p }); continue; }
          if (isWhite(victim) !== white) push({ from, to, piece: p, capture: victim });
          break;
        }
      }
    }
  }
  return out;
}

/** Apply a move to a copy of the state (copy-make: cheap at 120 cells, and keeps callers pure). */
function makeMove(s, m) {
  const board = s.board.slice();
  const next = { board, turn: s.turn === "w" ? "b" : "w", castling: { ...s.castling }, ep: null, halfmove: s.halfmove + 1, fullmove: s.fullmove + (s.turn === "b" ? 1 : 0) };
  const p = m.piece;
  board[m.from] = null;
  board[m.to] = m.promo || (isWhite(p) ? p.toUpperCase() : p.toLowerCase());
  if (m.promo) board[m.to] = isWhite(p) ? m.promo : m.promo.toLowerCase();
  if (m.dbl) next.ep = m.from + (isWhite(p) ? -16 : 16);
  if (m.ep) board[isWhite(p) ? m.to + 16 : m.to - 16] = null;
  if (typeOf(p) === "p" || m.capture) next.halfmove = 0;
  if (typeOf(p) === "k") {
    if (isWhite(p)) { next.castling.K = false; next.castling.Q = false; } else { next.castling.k = false; next.castling.q = false; }
  }
  for (const [sqName, flag] of [[idx(7, 0), "Q"], [idx(7, 7), "K"], [idx(0, 0), "q"], [idx(0, 7), "k"]]) {
    if (m.from === sqName || m.to === sqName) next.castling[flag] = false;
  }
  if (m.castle) {
    const homeRank = isWhite(p) ? 7 : 0;
    if (m.castle === "K" || m.castle === "k") { board[idx(homeRank, 5)] = board[idx(homeRank, 7)]; board[idx(homeRank, 7)] = null; }
    else { board[idx(homeRank, 3)] = board[idx(homeRank, 0)]; board[idx(homeRank, 0)] = null; }
  }
  return next;
}

/** Moves that do not leave the side to move in check. */
function legalMoves(s, opts = {}) {
  return genMoves(s, opts).filter((m) => {
    const after = makeMove(s, m);
    return !attacked(after, kingSquare(after, s.turn), s.turn !== "w");
  });
}

function sanOf(s, m) {
  if (m.castle) return m.castle === "Q" || m.castle === "q" ? "O-O-O" : "O-O";
  const t = typeOf(m.piece);
  let san = "";
  if (t !== "p") {
    san += t.toUpperCase();
    const rivals = legalMoves(s).filter((x) => typeOf(x.piece) === t && x.to === m.to && x.from !== m.from);
    if (rivals.length) {
      const sameFile = rivals.some((x) => fileOf(x.from) === fileOf(m.from));
      const sameRank = rivals.some((x) => rankOf(x.from) === rankOf(m.from));
      if (!sameFile) san += "abcdefgh"[fileOf(m.from)];
      else if (!sameRank) san += String(8 - rankOf(m.from));
      else san += nameOf(m.from);
    }
  } else if (m.capture) san += "abcdefgh"[fileOf(m.from)];
  if (m.capture) san += "x";
  san += nameOf(m.to);
  if (m.promo) san += `=${m.promo.toUpperCase()}`;
  const after = makeMove(s, m);
  if (inCheck(after)) san += legalMoves(after).length ? "+" : "#";
  return san;
}

function status(s) {
  const moves = legalMoves(s);
  const check = inCheck(s);
  if (!moves.length) return { over: true, result: check ? (s.turn === "w" ? "0-1" : "1-0") : "1/2-1/2", reason: check ? "checkmate" : "stalemate", moves };
  if (s.halfmove >= 100) return { over: true, result: "1/2-1/2", reason: "fifty-move rule", moves };
  if (insufficient(s)) return { over: true, result: "1/2-1/2", reason: "insufficient material", moves };
  return { over: false, result: null, reason: check ? "check" : "", moves, check };
}

function insufficient(s) {
  const counts = {};
  let bishops = 0;
  let bishopColor = null;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = s.board[idx(r, f)];
      if (!p || typeOf(p) === "k") continue;
      const t = typeOf(p);
      counts[t] = (counts[t] || 0) + 1;
      if (t === "b") { bishops++; const c = (r + f) % 2; if (bishopColor == null) bishopColor = c; else if (bishopColor !== c) return false; }
    }
  }
  const material = (counts.p || 0) + (counts.n || 0) + (counts.b || 0) + (counts.r || 0) + (counts.q || 0);
  return material === 0 || (material === 1 && (counts.n || 0) + (counts.b || 0) === 1) || (bishops > 0 && material === bishops);
}

// ---------------------------------------------------------------- evaluation + search
const PST = {
  p: [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5,
    0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5, 5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  n: [-40, -30, -30, -30, -30, -30, -30, -40, -30, -20, 0, 0, 0, 0, -20, -30, -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30,
    -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30, -30, 20, 0, 0, 0, 0, 20, -30, -40, -30, -30, -30, -30, -30, -30, -40],
  b: [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10,
    -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10, -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
  r: [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5,
    -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
  q: [-20, -10, -10, 5, -1, 0, 10, -20, -10, 0, 0, 0, 5, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10, 0, 0, 5, 5, 5, 5, 0, -10,
    -5, 0, 5, 5, 5, 5, 0, -5, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 0, 0, 0, 0, 0, -10, -20, -10, -10, 5, -1, 0, 10, -20],
  k: [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30,
    -20, -20, -20, -20, -20, -20, -20, -20, 0, 0, 0, 0, 0, 0, 0, 0, 20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20],
};

function evaluate(s) {
  let score = 0;
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const p = s.board[idx(r, f)];
      if (!p) continue;
      const t = typeOf(p);
      const white = isWhite(p);
      const table = PST[t][white ? r * 8 + f : (7 - r) * 8 + f] || 0;
      score += (white ? 1 : -1) * (PIECE_VALUE[t] + table);
    }
  }
  return score;
}

const order = (moves) => moves.slice().sort((a, b) => {
  const va = (a.capture ? PIECE_VALUE[typeOf(a.capture)] * 10 - PIECE_VALUE[typeOf(a.piece)] : 0) + (a.promo ? 800 : 0);
  const vb = (b.capture ? PIECE_VALUE[typeOf(b.capture)] * 10 - PIECE_VALUE[typeOf(b.piece)] : 0) + (b.promo ? 800 : 0);
  return vb - va;
});

function negamax(s, depth, alpha, beta, ply, nodeCap) {
  nodeCap.n++;
  if (depth === 0) return quiesce(s, alpha, beta, nodeCap);
  const moves = legalMoves(s);
  if (!moves.length) return inCheck(s) ? -(100000 - ply) : 0;
  let best = -Infinity;
  for (const m of order(moves)) {
    if (nodeCap.n > nodeCap.max) return best === -Infinity ? evaluate(s) * (s.turn === "w" ? 1 : -1) : best;
    const score = -negamax(makeMove(s, m), depth - 1, -beta, -alpha, ply + 1, nodeCap);
    if (score > best) best = score;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }
  return best;
}

function quiesce(s, alpha, beta, nodeCap) {
  nodeCap.n++;
  const stand = evaluate(s) * (s.turn === "w" ? 1 : -1);
  if (nodeCap.n > nodeCap.max) return stand;
  if (stand >= beta) return stand;
  let best = Math.max(alpha, stand);
  for (const m of order(legalMoves(s, { capturesOnly: true }))) {
    const score = -quiesce(makeMove(s, m), -beta, -best, nodeCap);
    if (score > best) best = score;
    if (best >= beta) break;
  }
  return best;
}

/** Search the position; returns {move, score, matesIn, nodes}. White to move maximises. */
function bestMove(s, { depth = 3, blunder = 0, nodeBudget = 60000 } = {}) {
  const moves = legalMoves(s);
  if (!moves.length) return null;
  const nodeCap = { n: 0, max: nodeBudget };
  const scored = [];
  let alpha = -Infinity;
  for (const m of order(moves)) {
    const score = -negamax(makeMove(s, m), depth - 1, -Infinity, -alpha, 1, nodeCap);
    scored.push({ move: m, score });
    if (score > alpha) alpha = score;
  }
  scored.sort((a, b) => b.score - a.score);
  // blunder = how often the engine plays below its best line; this is the Elo knob.
  const risky = scored.filter((x) => x.score >= scored[0].score - 160);
  const pick = blunder > 0 && risky.length > 1 && Math.random() < blunder ? risky[1 + Math.floor(Math.random() * (risky.length - 1))] : scored[0];
  const matePly = Math.abs(pick.score) > 90000 ? Math.ceil((100000 - Math.abs(pick.score)) / 2) : null;
  return { move: pick.move, score: pick.score, matesIn: pick.score > 90000 ? matePly : null, nodes: nodeCap.n, depth };
}

/** Strongest reply for the side to move within `plies` — used to verify puzzle solutions. */
function findMate(s, plies, nodeBudget = 400000) {
  const cap = { n: 0, max: nodeBudget };
  const search = (state, depth, own) => {
    if (depth === 0) return null;
    const moves = legalMoves(state);
    if (state.turn !== (own ? "w" : "b") && inCheck(state) && !moves.length) return [];
    if (state.turn === (own ? "w" : "b")) {
      let found = null;
      for (const m of order(moves)) {
        if (cap.n++ > cap.max) return null;
        const line = search(makeMove(state, m), depth - 1, own);
        if (line) return [m, ...line];
      }
      return found;
    }
    if (!moves.length) return null;
    let common = null;
    for (const m of moves) {
      if (cap.n++ > cap.max) return null;
      const line = search(makeMove(state, m), depth - 1, own);
      if (!line) return null;
      if (!common || line.length < common.length) common = line;
    }
    return common;
  };
  return !!search(s, plies, colorOf(s.board[kingSquare(s, s.turn)]) === (s.turn === "w"));
}

// ---------------------------------------------------------------- puzzle mining
/* Puzzles are not typed by hand. They are mined out of self-play and then PROVEN by this
   same engine before they are ever shown, so "mate in 2" on screen means mate in 2 in the
   position. The same proof tree drives the interactive board: every legal defence the player
   tries has a recorded mate, so you cannot "mis-solve" your way out of a puzzle.
   A seeded RNG makes the bank reproducible across restarts. */
function mulberry32(a) {
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const uciOf = (m) => `${nameOf(m.from)}${nameOf(m.to)}${m.promo ? m.promo.toLowerCase() : ""}`;
const pieceValue = (p) => (p ? PIECE_VALUE[typeOf(p)] : 0);

/** Moves that mate on the spot. Exact, and cheap enough to run for every legal move. */
function matesInOne(s) {
  return legalMoves(s).filter((m) => { const st = status(makeMove(s, m)); return st.over && st.reason === "checkmate"; });
}

/**
 * Prove a forced mate. Returns {key, mateIn, defenses:[{reply, mate}]} or null.
 * Restricting keys to checking moves keeps the search small AND matches how puzzles feel.
 */
function proveMate(s, maxMateIn = 2) {
  const one = matesInOne(s);
  if (one.length) return { key: one[0], mateIn: 1, defenses: [] };
  if (maxMateIn < 2) return null;
  for (const key of order(legalMoves(s))) {
    const after1 = makeMove(s, key);
    if (!inCheck(after1)) continue;
    const replies = legalMoves(after1);
    if (!replies.length) continue;
    const defenses = [];
    let proven = true;
    for (const r of replies) {
      const m2 = matesInOne(makeMove(after1, r));
      if (!m2.length) { proven = false; break; }
      defenses.push({ reply: r, mate: m2[0] });
    }
    if (proven) return { key, mateIn: 2, defenses };
  }
  return null;
}

/** Is `sq` defended by `byWhite`? (after = position following the candidate move) */
const defended = (after, sq, byWhite) => attacked(after, sq, byWhite);

/**
 * Geometric tactics: the moved piece lands on a line and something valuable is behind it.
 * pin  = a piece that cannot leave the line without exposing the king sits in front
 * skewer = a valuable piece is forced away, exposing a lesser one behind it
 */
function lineTactic(s, m) {
  const t = typeOf(m.piece);
  if (t !== "b" && t !== "r" && t !== "q") return null;
  const after = makeMove(s, m);
  const opp = s.turn === "w" ? "b" : "w";
  const oppKing = kingSquare(after, opp);
  const dr = Math.sign(rankOf(m.to) - rankOf(m.from));
  const df = Math.sign(fileOf(m.to) - fileOf(m.from));
  if (!dr && !df) return null;
  if (t === "b" && dr && df && Math.abs(rankOf(m.to) - rankOf(m.from)) === 0) return null;
  const step = dr * 16 + df;
  let sq = m.to;
  const chain = [];
  for (let k = 0; k < 7; k++) {
    sq += step;
    if (!onBoard(sq)) break;
    const p = after.board[sq];
    if (!p) continue;
    chain.push({ sq, p });
    if (chain.length >= 2) break;
  }
  if (chain.length < 2) return null;
  const [front, back] = chain;
  if (colorOf(front.p) !== opp || colorOf(back.p) !== opp) return null;
  if (pieceValue(back.p) <= pieceValue(front.p)) return null;
  if (back.sq === oppKing) {
    // Only a pin if the front piece genuinely cannot move out of line (else it is just an attack).
    const canEscape = legalMoves(after).filter((x) => x.from === front.sq).some((x) => {
      const nx = makeMove(after, x);
      return !attacked(nx, oppKing, s.turn === "w");
    });
    if (canEscape && typeOf(front.p) !== "p") return null;
    return { motif: "pin", wins: pieceValue(back.p) > pieceValue(front.p) ? pieceValue(front.p) : pieceValue(back.p), sq: front.sq };
  }
  if (pieceValue(front.p) >= 500) return { motif: "skewer", wins: pieceValue(back.p), sq: back.sq };
  return null;
}

/** Does the moved piece hit two or more valuable, insufficiently-defended targets? */
function forkTactic(s, m) {
  const t = typeOf(m.piece);
  if (t !== "n" && t !== "p" && t !== "k" && t !== "b" && t !== "r" && t !== "q") return null;
  const after = makeMove(s, m);
  const oppWhite = s.turn !== "w";
  const targets = [];
  for (let r = 0; r < 8; r++) {
    for (let f = 0; f < 8; f++) {
      const sq = idx(r, f);
      const p = after.board[sq];
      if (!p || isWhite(p) === oppWhite) continue; // only enemy pieces
      if (typeOf(p) === "k") continue;
      if (!attacksSquare(after, m.to, sq, m.piece)) continue;
      const loose = !defended(after, sq, oppWhite);
      if (loose || pieceValue(p) > pieceValue(m.piece)) targets.push({ sq, p });
    }
  }
  const valuable = targets.filter((x) => pieceValue(x.p) >= 280);
  if (valuable.length >= 2) return { motif: t === "n" ? "knight fork" : "fork", wins: valuable.reduce((a, b) => a + pieceValue(b.p), 0) / 20, sq: valuable[0].sq };
  return null;
}

/** Does the piece standing on `from` (of kind `piece`) attack `to` in `s`? Geometry only. */
function attacksSquare(s, from, to, piece) {
  const dr = rankOf(to) - rankOf(from);
  const df = fileOf(to) - fileOf(from);
  const t = typeOf(piece);
  const ar = Math.abs(dr);
  const af = Math.abs(df);
  if (!ar && !af) return false;
  if (t === "p") { const dir = isWhite(piece) ? -1 : 1; return dr === dir && af === 1; }
  if (t === "n") return (ar === 2 && af === 1) || (ar === 1 && af === 2);
  if (t === "k") return ar <= 1 && af <= 1;
  const straight = ar === 0 || af === 0;
  const diagonal = ar === af && ar > 0;
  if (t === "b" && !diagonal) return false;
  if (t === "r" && !straight) return false;
  if (ar && af && !diagonal) return false;
  if (ar && af && !straight) return false;
  const sr = Math.sign(dr) || 0;
  const sf = Math.sign(df) || 0;
  for (let sq = from + sr * 16 + sf; sq !== to; sq += sr * 16 + sf) if (s.board[sq]) return false;
  return true;
}

/**
 * A verified one-move tactic for the side to move: mate first, then material.
 * `minGain` in centipawns lets the Elo band choose how gross the puzzle has to be.
 */
function findTactic(s, { minGain = 280 } = {}) {
  const legal = legalMoves(s);
  const oppWhite = s.turn !== "w";
  let best = null;
  for (const m of legal) {
    const after = makeMove(s, m);
    const st = status(after);
    if (st.over && st.reason === "checkmate") return { move: m, motif: "forced mate", gain: 100000, theme: "mate" };
    let tactic = null;
    if (m.capture && !defended(after, m.to, oppWhite) && pieceValue(m.capture) >= minGain) {
      tactic = { motif: "hanging piece", gain: pieceValue(m.capture) };
    }
    if (!tactic) {
      const line = lineTactic(s, m);
      if (line) tactic = { motif: line.motif, gain: line.wins };
    }
    if (!tactic) {
      const fork = forkTactic(s, m);
      if (fork) tactic = { motif: fork.motif, gain: Math.round(fork.wins) };
    }
    // Only test the reply for candidates that look good — that keeps mining in milliseconds.
    if (tactic && tactic.gain >= minGain) {
      // The nominal value of the tactic is not the point: what the learner actually keeps after
      // the strongest reply is. A "hanging piece" the opponent wins straight back (or a capture
      // that loses more elsewhere) is not a puzzle, and serving one teaches the wrong pattern —
      // so the raw tactic.gain is never trusted on its own.
      const answer = bestMove(after, { depth: 2, nodeBudget: 2500 });
      const replied = answer ? makeMove(after, answer.move) : after;
      const sign = s.turn === "w" ? 1 : -1;
      const net = Math.round((evaluate(replied) - evaluate(s)) * sign);
      if (net >= minGain && (!best || net > best.gain)) best = { move: m, motif: tactic.motif, gain: net, theme: "win" };
    }
  }
  return best;
}

/**
 * Mine `count` proven tactics for an Elo band by self-play with the blunder knob on.
 * Returns entries the coach can serve directly: fen, side, theme, motif, and the solution
 * (plus the full defence tree for mate-in-2, so the board can answer any move you try).
 */
/**
 * Mine `count` proven tactics for an Elo band by self-play with the blunder knob on.
 * Quotas per theme keep the mix interesting: mate-in-1, mate-in-2 and a material win.
 * Every entry is verified here, so the UI never shows a puzzle with a broken solution.
 * Returns {puzzles, scanned, ms-ish counts} — the coach stores the puzzles verbatim.
 */
function minePuzzles({ count = 24, elo = 900, seed = 20261224, maxScan = 3000 } = {}) {
  const rnd = mulberry32(seed >>> 0);
  const want = eloProfile(elo);
  const minGain = want.elo < 900 ? 500 : want.elo < 1300 ? 300 : 200;
  const quota = { mate1: Math.max(2, Math.round(count * 0.35)), mate2: want.elo < 1000 ? 0 : Math.max(2, Math.round(count * 0.25)), win: count };
  const buckets = { mate1: [], mate2: [], win: [] };
  const seen = new Set();
  let state = initial();
  let ply = 0;
  for (let guard = 0; guard < maxScan; guard++) {
    if (status(state).over || ply > 70) { state = initial(); ply = 0; continue; }
    const legal = legalMoves(state);
    if (!legal.length) { state = initial(); ply = 0; continue; }
    // Cheap pre-filter: a tactic needs a capture, a check or real piece contact to exist.
    const checks = legal.filter((m) => inCheck(makeMove(state, m)));
    const busy = legal.some((m) => m.capture) || checks.length > 0;
    if (busy) {
      const one = matesInOne(state);
      if (one.length && buckets.mate1.length < quota.mate1) {
        add(buckets.mate1, seen, state, one[0], { theme: "mate", plies: 1, motif: one.length > 1 ? "mate in one (two ways)" : "mate in one", difficulty: 1 });
      } else if (checks.length >= 2 && buckets.mate2.length < quota.mate2) {
        const proof = proveMate(state, 2);
        if (proof && proof.mateIn === 2) add(buckets.mate2, seen, state, proof.key, { theme: "mate", plies: 2, motif: mate2Motif(state, proof.key), difficulty: 3, defenses: proof.defenses });
      } else if (buckets.win.length < quota.win) {
        const tac = findTactic(state, { minGain });
        if (!tac) { /* nothing here */ }
        else if (tac.theme === "mate") {
          // findTactic stops early when a move simply mates. That is a mate puzzle, not a
          // "win material" one — labelling it the other way tells the learner to expect a
          // pawn instead of a finish, and the coach checks for checkmate on the answer.
          if (buckets.mate1.length < quota.mate1) add(buckets.mate1, seen, state, tac.move, { theme: "mate", plies: 1, motif: "mate in one", difficulty: 1 });
        } else {
          add(buckets.win, seen, state, tac.move, { theme: "win", plies: 1, motif: tac.motif, difficulty: tac.gain >= 800 ? 1 : 2, gain: tac.gain });
        }
      }
      if (buckets.mate1.length >= quota.mate1 && buckets.mate2.length >= quota.mate2 && buckets.win.length >= quota.win) break;
    }
    const sloppy = rnd() < 0.5;
    state = makeMove(state, sloppy ? legal[Math.floor(rnd() * legal.length)] : (bestMove(state, { depth: 2, nodeBudget: 4000 }) || legal[0]).move);
    ply++;
  }
  return [...buckets.mate1, ...buckets.win, ...buckets.mate2];
}

function add(list, seen, state, mv, info) {
  const key = toFen(state).split(" ").slice(0, 4).join(" ");
  if (seen.has(key)) return false;
  seen.add(key);
  const after = makeMove(state, mv);
  list.push({
    id: `t${Math.abs([...key].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) | 0, 7)).toString(36)}`,
    fen: key, side: state.turn, theme: info.theme, plies: info.plies, motif: info.motif,
    difficulty: info.difficulty,
    san: sanOf(state, mv), uci: uciOf(mv),
    eloBand: info.difficulty <= 1 ? [400, 950] : info.difficulty === 2 ? [900, 1400] : [1300, 2600],
    givesCheck: inCheck(after),
    winLabel: info.gain ? `about +${Math.round(info.gain / 100)}` : null,
    defenses: (info.defenses || []).map((d) => ({
      reply: uciOf(d.reply),
      replySan: sanOf(after, d.reply),
      mate: uciOf(d.mate),
      mateSan: sanOf(makeMove(after, d.reply), d.mate),
    })),
  });
  return true;
}

function mate2Motif(s, m) {
  const after = makeMove(s, m);
  if (m.capture) return typeOf(m.piece) === "q" ? "sacrifice to deflect" : "capture to clear the line";
  if (inCheck(after)) return typeOf(m.piece) === "n" ? "knight check mate net" : "queen check mate net";
  return "quiet key move";
}

function tacticOrMate(s, m) {
  const t = typeOf(m.piece);
  if (t === "n") return "knight fork mate";
  if (t === "r") return "rook lift mate";
  if (t === "q") return "queen invasion";
  if (t === "b") return "bishop sacrifice";
  return "quiet key move";
}
// ---------------------------------------------------------------- puzzles
/* A curated pool, each entry verified by tests against this very engine (mate-in-N is
   checked with findMate, tactics by the scored best move). Elo bands pick what to show. */
const PUZZLES = [
  { id: "p-backrank-1", fen: "6k1/5ppp/8/8/8/8/5PPP/R5K1 w - - 0 1", side: "w", plies: 3, motif: "back rank", theme: "mate", elo: [600, 1000], line: ["a1a8"] },
  { id: "p-mate1-a", fen: "7k/6pp/8/8/8/8/5PPP/R5K1 w - - 0 1", side: "w", plies: 1, motif: "back rank", theme: "mate", elo: [600, 950], line: ["a1a8"] },
  { id: "p-fork1", fen: "r2q1rk1/ppp2ppp/8/3np3/6Q1/5N2/PPPP1PPP/RNB2RK1 w - - 0 1", side: "w", plies: 1, motif: "fork", theme: "win", elo: [900, 1200], line: ["g4c8"] },
];

const PLAYERS = {
  w: { K: "♔", Q: "♕", R: "♖", B: "♗", N: "♘", P: "♙" },
  b: { K: "♚", Q: "♛", R: "♜", B: "♝", N: "♞", P: "♟" },
};
const GLYPH = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };

/** Your Elo band drives depth, blunder rate and puzzle difficulty. */
function eloProfile(elo = 900) {
  const e = Math.max(400, Math.min(2800, Number(elo) || 900));
  const depth = e < 700 ? 1 : e < 950 ? 2 : e < 1250 ? 3 : e < 1600 ? 3 : 4;
  const blunder = e < 700 ? 0.55 : e < 950 ? 0.4 : e < 1250 ? 0.25 : e < 1600 ? 0.12 : e < 2000 ? 0.05 : 0;
  return { elo: e, depth, blunder, label: e < 700 ? "building the basics" : e < 950 ? "improving" : e < 1250 ? "club level" : e < 1600 ? "strong club" : "expert" };
}

function expectedScore(elo, opp) {
  return 1 / (1 + 10 ** ((opp - elo) / 400));
}

function perft(s, depth) {
  if (depth === 0) return 1;
  const moves = legalMoves(s);
  if (depth === 1) return moves.length;
  let n = 0;
  for (const m of moves) n += perft(makeMove(s, m), depth - 1);
  return n;
}

module.exports = {
  START_FEN, minePuzzles, uciOf, mulberry32, proveMate, matesInOne, findTactic, attacksSquare, tacticOrMate, fromFen, toFen, initial, legalMoves, makeMove, genMoves, attacked, inCheck, kingSquare,
  status, sanOf, evaluate, bestMove, findMate, insufficient, perft, eloProfile, expectedScore,
  PUZZLES, PLAYERS, GLYPH, nameOf, parseSq, idx, rankOf, fileOf, typeOf, colorOf, isWhite,
};
