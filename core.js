// Pure logic (no DOM): engine wrapper, game analysis, findings. Works in browser and Node.
import { Chess } from './vendor/chess.js';

const VAL = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
const NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };
export const clip = (x) => Math.max(-1000, Math.min(1000, x));
const moveNo = (ply) => (ply + 1) >> 1;
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : null);

/* ---------------- Engine ---------------- */

// Returns {score (white POV, centipawns; mates = +-(10000-n)), move (uci)} or null.
export function parseInfo(line, turn) {
  if (/lowerbound|upperbound/.test(line)) return null;
  const m = / score (cp|mate) (-?\d+)/.exec(line);
  if (!m) return null;
  const v = +m[2];
  let s = m[1] === 'cp' ? v : (v > 0 ? 1 : -1) * (10000 - Math.abs(v));
  if (turn === 'b') s = -s;
  const pv = / pv (.+)$/.exec(line);
  const line_ = pv ? pv[1].trim().split(/\s+/) : [];
  return { score: s, move: line_[0] || null, pv: line_ };
}

// transport: { postMessage(str), onmessage: (str)=>void }  (a Worker wrapper in the browser, a child process in tests)
export class Engine {
  constructor(transport) {
    this.t = transport;
    this.listener = null;
    this.queue = Promise.resolve();
    transport.onmessage = (line) => this.listener && this.listener(line);
  }
  _cmd(cmd, until) {
    return new Promise((res) => {
      this.listener = (l) => { if (l.startsWith(until)) { this.listener = null; res(l); } };
      this.t.postMessage(cmd);
    });
  }
  async init() {
    await this._cmd('uci', 'uciok');
    this.t.postMessage('setoption name Hash value 32');
    await this._cmd('isready', 'readyok');
  }
  evaluate(fen, depth) {
    const turn = fen.split(' ')[1];
    const run = () => new Promise((res) => {
      let last = null;
      this.listener = (l) => {
        if (l.startsWith('info')) { const p = parseInfo(l, turn); if (p) last = p; }
        else if (l.startsWith('bestmove')) { this.listener = null; res({ score: last ? last.score : 0, best: l.split(' ')[1], pv: last ? last.pv : [] }); }
      };
      this.t.postMessage('position fen ' + fen);
      this.t.postMessage('go depth ' + depth);
    });
    this.queue = this.queue.then(run, run);
    return this.queue;
  }
}

/* ---------------- Games ---------------- */

export function materialFromFen(fen, color) { // my material minus theirs
  let s = 0;
  for (const ch of fen.split(' ')[0]) {
    const lo = ch.toLowerCase();
    if (!(lo in VAL)) continue;
    s += ((ch !== lo) === (color === 'w') ? 1 : -1) * VAL[lo];
  }
  return s;
}

function sansFromPgn(pgn) {
  const ch = new Chess();
  ch.loadPgn(pgn);
  return ch.history();
}

// chess.com JSON game -> compact game (no analysis yet). Returns null if unusable.
export function toGame(raw, user) {
  try {
    if (raw.rules && raw.rules !== 'chess') return null;
    const u = user.toLowerCase();
    const white = raw.white.username.toLowerCase() === u;
    if (!white && raw.black.username.toLowerCase() !== u) return null;
    const pgn = raw.pgn || '';
    const sans = sansFromPgn(pgn);
    const date = (/\[Date "([^"]+)"\]/.exec(pgn) || [])[1] || '';
    const eco = (/\[ECOUrl "([^"]+)"\]/.exec(pgn) || [])[1] || '';
    const result = raw.white.result === 'win' ? '1-0' : raw.black.result === 'win' ? '0-1' : '1/2-1/2';
    const loser = result === '0-1' ? raw.white.result : raw.black.result;
    return { url: raw.url, user: u, date, color: white ? 'white' : 'black', result,
             termination: result === '1/2-1/2' ? raw.white.result : loser, eco, sans };
  } catch { return null; }
}

// Split pasted PGN text into games for `user` (matched against White/Black headers).
export function gamesFromPgnText(text, user) {
  const u = user.toLowerCase();
  const chunks = text.replace(/\r/g, '').split(/\n\s*\n(?=\[Event )/).filter((c) => c.includes('[Event'));
  const out = [];
  for (const c of chunks) {
    try {
      const h = (k) => (new RegExp('\\[' + k + ' "([^"]*)"\\]').exec(c) || [])[1] || '';
      const white = h('White').toLowerCase() === u;
      if (!white && h('Black').toLowerCase() !== u) continue;
      const sans = sansFromPgn(c);
      const result = h('Result');
      out.push({ url: h('Link') || 'pgn:' + h('Date') + h('White') + h('Black') + h('UTCTime') + sans.length,
                 user: u, date: h('Date'), color: white ? 'white' : 'black', result,
                 termination: h('Termination'), eco: h('ECOUrl'), sans });
    } catch { /* skip bad game */ }
  }
  return out;
}

function uciToSan(fen, uci) {
  try {
    const c = new Chess(fen);
    return c.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }).san;
  } catch { return null; }
}

// Evaluate every position of the game and log each of the user's moves (same schema as analyze.py).
export async function analyzeGame(g, engine, depth, onProgress) {
  const me = g.color === 'white' ? 'w' : 'b';
  const c = new Chess();
  const fens = [c.fen()], over = [false], mated = [false], turn = ['w'];
  const moves = [];
  for (const san of g.sans) {
    moves.push(c.move(san));
    fens.push(c.fen()); over.push(c.isGameOver()); mated.push(c.isCheckmate()); turn.push(c.turn());
  }
  const evals = [], bests = [];
  for (let i = 0; i < fens.length; i++) {
    if (over[i]) { evals.push(mated[i] ? (turn[i] === 'b' ? 10000 : -10000) : 0); bests.push(null); }
    else { const r = await engine.evaluate(fens[i], depth); evals.push(r.score); bests.push(r.best); }
    if (onProgress) onProgress(i + 1, fens.length);
  }
  const sign = me === 'w' ? 1 : -1;
  const rec = [];
  moves.forEach((m, k) => {
    if (turn[k] !== me) return;
    const before = sign * evals[k], after = sign * evals[k + 1];
    const mat0 = materialFromFen(fens[k], me);
    rec.push({
      ply: k + 1, san: m.san, fen: fens[k], piece: NAME[m.piece], capture: !!m.captured,
      eval_before: before, eval_after: after, cp_loss: Math.max(0, before - after),
      best: bests[k] ? uciToSan(fens[k], bests[k]) : null,
      mat_change_2ply: materialFromFen(fens[Math.min(k + 2, moves.length)], me) - mat0,
      mat_change_1ply: materialFromFen(fens[k + 1], me) - mat0,
    });
  });
  const { sans, ...rest } = g;
  return { ...rest, moves: rec };
}

/* ---------------- Findings ---------------- */

const won = (g) => (g.result === '1/2-1/2' ? null : (g.result === '1-0') === (g.color === 'white'));
const month = (g) => (g.date || '').replace(/\./g, '-').slice(0, 7);
export function openingName(g) {
  const n = (g.eco || '').split('/').pop().replace(/-/g, ' ');
  return n.replace(/\s*\d+\..*$/, '').split(/\s+/).filter(Boolean).slice(0, 4).join(' ') || '?';
}
const phase = (mv) => (mv <= 10 ? 'opening' : mv <= 25 ? 'middlegame' : 'endgame');

export function prepare(games) {
  return games.map((g) => ({ ...g, moves: g.moves.map((m) => {
    const b = clip(m.eval_before), a = clip(m.eval_after);
    return { ...m, mate_after: m.eval_after <= -9000, eval_before: b, eval_after: a, cp_loss: Math.max(0, b - a) };
  }) }));
}

export function computeFindings(raw) {
  const games = prepare(raw);
  const F = { n: games.length };
  const decided = games.filter((g) => won(g) !== null);
  F.winRate = decided.length ? decided.filter(won).length / decided.length : null;

  // 1. first serious error in lost games
  const lost = games.filter((g) => won(g) === false);
  const first = [];
  for (const g of lost) {
    const m = g.moves.find((x) => x.cp_loss >= 150);
    if (m) first.push({ g, m, mv: moveNo(m.ply) });
  }
  F.lost = lost.length;
  F.firstError = {
    count: first.length,
    byPhase: { opening: 0, middlegame: 0, endgame: 0, ...Object.fromEntries(['opening', 'middlegame', 'endgame'].map((p) => [p, first.filter((f) => phase(f.mv) === p).length])) },
    byMove6: first.filter((f) => f.mv <= 6).length,
    medianMove: median(first.map((f) => f.mv)),
  };
  const tally = {};
  first.forEach((f) => { tally[f.m.san] = (tally[f.m.san] || 0) + 1; });
  F.firstError.topMoves = Object.entries(tally).sort((a, b) => b[1] - a[1]).slice(0, 8);

  // 2. blunder rate by phase
  const tot = { opening: 0, middlegame: 0, endgame: 0 }, bl = { opening: 0, middlegame: 0, endgame: 0 };
  for (const g of games) for (const m of g.moves) { const p = phase(moveNo(m.ply)); tot[p]++; if (m.cp_loss >= 300) bl[p]++; }
  F.blunderRate = Object.fromEntries(Object.keys(tot).map((p) => [p, tot[p] ? bl[p] / tot[p] : 0]));

  // 3. early queen moves
  let qn = 0, qe = 0, on = 0, oe = 0;
  for (const g of games) for (const m of g.moves) {
    if (moveNo(m.ply) > 6) continue;
    const err = m.cp_loss >= 150;
    if (m.piece === 'queen') { qn++; qe += err; } else { on++; oe += err; }
  }
  F.earlyQueen = { n: qn, rate: qn ? qe / qn : 0, otherRate: on ? oe / on : 0 };

  // 4. material-losing moves ("sacrifices")
  const s = [];
  for (const g of games) for (const m of g.moves) if (m.mat_change_2ply <= -3 && m.eval_before > -300) s.push({ g, m });
  const isOk = ({ m }) => m.eval_after >= m.eval_before - 50;
  const ok = s.filter(isOk), bad = s.filter((x) => !isOk(x));
  F.sacs = {
    total: s.length, ok: ok.length, bad: bad.length,
    perGame: games.length ? s.length / games.length : 0,
    gamesWith: new Set(s.map((x) => x.g.url)).size,
    badWinRate: bad.length ? bad.filter((x) => won(x.g)).length / bad.length : null,
    medBefore: median(bad.map((x) => x.m.eval_before)), medAfter: median(bad.map((x) => x.m.eval_after)),
    byPhase: { opening: 0, middlegame: 0, endgame: 0, ...bad.reduce((o, x) => { const p = phase(moveNo(x.m.ply)); o[p] = (o[p] || 0) + 1; return o; }, {}) },
    byPiece: Object.entries(bad.reduce((o, x) => { o[x.m.piece] = (o[x.m.piece] || 0) + 1; return o; }, {})).sort((a, b) => b[1] - a[1]),
  };

  // 5. openings
  const by = {};
  for (const g of games) { const k = g.color + '|' + openingName(g); (by[k] = by[k] || []).push(g); }
  F.openings = Object.entries(by).map(([k, gs]) => {
    const [color, name] = k.split('|');
    const dec = gs.filter((g) => won(g) !== null);
    return { color, name, n: gs.length, win: gs.filter((g) => won(g) === true).length / gs.length, loss: gs.filter((g) => won(g) === false).length / gs.length };
  }).sort((a, b) => b.n - a.n);

  // 6. by month
  const months = {};
  for (const g of games) {
    const k = month(g); if (!k) continue;
    const o = months[k] = months[k] || { games: 0, blunders: 0, abandoned: 0, wins: 0, decided: 0 };
    o.games++;
    o.blunders += g.moves.filter((m) => m.cp_loss >= 300 && Math.abs(m.eval_before) <= 800).length;
    if (won(g) === false && /abandon/i.test(g.termination)) o.abandoned++;
    if (won(g) !== null) { o.decided++; if (won(g)) o.wins++; }
  }
  F.months = Object.entries(months).sort().map(([k, o]) => ({ month: k, ...o, blundersPerGame: o.blunders / o.games, winRate: o.decided ? o.wins / o.decided : null }));
  return F;
}

// Positions where you went wrong, for the drill trainer (newest first).
export function drillsFrom(raw) {
  const games = prepare(raw);
  const seen = new Set(), out = [];
  for (const g of games) for (const m of g.moves) {
    const sac = m.mat_change_2ply <= -3 && m.eval_before > -300 && m.eval_after < m.eval_before - 50;
    const blunder = m.cp_loss >= 300 && Math.abs(m.eval_before) <= 800;
    if (!(sac || blunder) || !m.best || m.best === m.san || seen.has(m.fen)) continue;
    seen.add(m.fen);
    out.push({ fen: m.fen, color: g.color, played: m.san, best: m.best, before: m.eval_before, after: m.eval_after,
               mv: moveNo(m.ply), url: g.url, date: g.date, opening: openingName(g) });
  }
  return out.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
}

/* ---------------- Visual "what if" lines ---------------- */

const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

// Play a list of moves (SAN or UCI) from a FEN. Returns frames: [{fen, san, from, to, color, piece, captured}]
// frames[0] is the starting position. Stops quietly at the first illegal move.
export function playLine(fen, items) {
  const c = new Chess(fen);
  const frames = [{ fen: c.fen(), san: null, from: null, to: null }];
  for (const it of items) {
    let m;
    try { m = UCI.test(it) ? c.move({ from: it.slice(0, 2), to: it.slice(2, 4), promotion: it[4] }) : c.move(it); }
    catch { break; }
    frames.push({ fen: c.fen(), san: m.san, from: m.from, to: m.to, color: m.color, piece: m.piece, captured: m.captured });
  }
  return frames;
}

const pieceWord = (t) => NAME[t];
const ptsWord = (n) => (n === 1 ? '1 point' : n + ' points');

// Plain-English story of a line, from the point of view of `me` ('w'|'b').
export function describeLine(frames, me) {
  const out = [];
  for (const f of frames.slice(1)) {
    if (!f.captured) continue;
    const mine = f.color === me;
    out.push(mine
      ? `You take their ${pieceWord(f.captured)} (${f.san}), worth ${ptsWord(VAL[f.captured])}.`
      : `They take your ${pieceWord(f.captured)} (${f.san}), worth ${ptsWord(VAL[f.captured])}.`);
  }
  const diff = materialFromFen(frames[frames.length - 1].fen, me) - materialFromFen(frames[0].fen, me);
  out.push(diff > 0 ? `Result: you end up ${ptsWord(diff)} ahead in material.`
         : diff < 0 ? `Result: you end up ${ptsWord(-diff)} behind in material.`
         : 'Result: material stays even.');
  return out;
}

// After your move, which of their pieces can immediately capture the piece you just moved?
export function hangingNote(fenAfter, square) {
  try {
    const c = new Chess(fenAfter);
    const caps = c.moves({ verbose: true }).filter((m) => m.to === square && m.captured);
    if (!caps.length) return null;
    const mine = NAME[caps[0].captured];
    const by = caps.map((m) => `their ${NAME[m.piece]} on ${m.from}`);
    return `Your ${mine} on ${square} can be captured by ${by.join(' or ')}.`;
  } catch { return null; }
}

// Cut a line at the first quiet move (no capture, no check) once it has run `minPlies` moves,
// so the story never stops in the middle of an exchange.
export function quietEnd(frames, minPlies = 4) {
  for (let i = minPlies; i < frames.length; i++) {
    if (!frames[i].captured && !/[+#]/.test(frames[i].san)) return frames.slice(0, i + 1);
  }
  return frames;
}

/* ---------------- Full-game review ---------------- */

export const CLS_LABEL = { best: 'Best', good: 'Good', inaccuracy: 'Inaccuracy', mistake: 'Mistake', blunder: 'Blunder' };

// before/after are from the mover's point of view (centipawns, already clipped).
export function classifyMove(before, after, isBest) {
  const loss = Math.max(0, before - after);
  if (isBest || loss <= 15) return 'best';
  if ((before >= 600 && after >= 300) || before <= -600) return loss < 400 ? 'good' : 'inaccuracy'; // game already decided
  if (loss < 60) return 'good';
  if (loss < 150) return 'inaccuracy';
  if (loss < 300) return 'mistake';
  return 'blunder';
}

// Plain words for an evaluation seen from `me`'s side.
export function evalWords(e) {
  if (e >= 500) return 'winning';
  if (e >= 150) return 'clearly better';
  if (e >= 50) return 'slightly better';
  if (e > -50) return 'about equal';
  if (e > -150) return 'slightly worse';
  if (e > -500) return 'clearly worse';
  return 'losing';
}
export const pawnsText = (e) => (e >= 0 ? '+' : '−') + (Math.abs(e) / 100).toFixed(1);

// Rebuild the full move list (including the opponent's moves) and an evaluation for every position,
// from the per-move records saved for the user's own moves.
export function reconstructGame(g0) {
  const g = prepare([g0])[0];
  const me = g.color === 'white' ? 'w' : 'b', sign = me === 'w' ? 1 : -1;
  const byPly = new Map(g.moves.map((m) => [m.ply, m]));
  if (!g.moves.length) return { steps: [], me, g };
  const last = Math.max(...g.moves.map((m) => m.ply));
  const c = new Chess();
  const first = byPly.get(1);
  const steps = [{ ply: 0, san: null, fen: c.fen(), evalW: first ? sign * first.eval_before : 0 }];
  const key = (fen) => fen.split(' ').slice(0, 2).join(' ');
  for (let ply = 1; ply <= last; ply++) {
    const mine = (ply % 2 === 1) === (me === 'w');
    const fenBefore = c.fen();
    let mv, rec;
    if (mine) { rec = byPly.get(ply); if (!rec) break; mv = c.move(rec.san); }
    else {
      const next = byPly.get(ply + 1); if (!next) break;
      const target = key(next.fen);
      mv = null;
      for (const cand of c.moves({ verbose: true })) {
        c.move(cand.san);
        if (key(c.fen()) === target) { mv = cand; break; }
        c.undo();
      }
      if (!mv) break;
    }
    const st = { ply, san: mv.san, from: mv.from, to: mv.to, mine, color: mv.color, fenBefore, fen: c.fen(),
                 piece: NAME[mv.piece], captured: mv.captured ? NAME[mv.captured] : null };
    if (mine) {
      Object.assign(st, { meBefore: rec.eval_before, meAfter: rec.eval_after, loss: rec.cp_loss, best: rec.best,
                          isBest: rec.best === rec.san, matGain: rec.mat_change_1ply });
      st.cls = classifyMove(rec.eval_before, rec.eval_after, st.isBest);
    } else {
      const prev = byPly.get(ply - 1), next = byPly.get(ply + 1);
      st.meBefore = prev ? prev.eval_after : 0; st.meAfter = next.eval_before;
      st.loss = Math.max(0, st.meAfter - st.meBefore);            // what the opponent gave away
      st.cls = classifyMove(-st.meBefore, -st.meAfter, false);
    }
    st.evalW = sign * st.meAfter;
    steps.push(st);
  }
  return { steps, me, g };
}

export function summarizeGame(rg) {
  const mine = rg.steps.filter((s) => s.mine), theirs = rg.steps.filter((s) => s.ply && !s.mine);
  const count = (arr, k) => arr.filter((s) => s.cls === k).length;
  const worst = mine.reduce((a, s) => (!a || s.loss > a.loss ? s : a), null);
  const oppErrors = theirs.filter((s) => s.cls === 'mistake' || s.cls === 'blunder');
  // chances: opponent slipped, and your very next move did not take advantage
  const missed = oppErrors.filter((s) => { const nx = rg.steps[s.ply + 1]; return nx && nx.mine && (nx.cls === 'inaccuracy' || nx.cls === 'mistake' || nx.cls === 'blunder'); });
  return {
    blunders: count(mine, 'blunder'), mistakes: count(mine, 'mistake'), inaccuracies: count(mine, 'inaccuracy'),
    best: count(mine, 'best'), good: count(mine, 'good'), moves: mine.length,
    oppMistakes: oppErrors.length, missed: missed.length, worst: worst && worst.loss >= 60 ? worst : null,
    flagged: mine.filter((s) => ['inaccuracy', 'mistake', 'blunder'].includes(s.cls)).map((s) => s.ply),
  };
}
