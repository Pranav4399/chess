import { Engine, toGame, gamesFromPgnText, analyzeGame, playLine, quietEnd, describeLine, hangingNote, reconstructGame, summarizeGame, evalWords, CLS_LABEL, openingName } from './core.js?v=6';
import { Chess } from './vendor/chess.js';

const $ = (id) => document.getElementById(id);
const DEFAULT_USER = 'humb1egd';
const pct = (x) => (x == null ? '–' : Math.round(x * 100) + '%');
const pawns = (cp) => (cp >= 9000 ? 'mate' : (cp / 100).toFixed(1));

/* ---------- storage (IndexedDB) ---------- */
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('chesscoach', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('games', { keyPath: 'url' }); r.result.createObjectStore('pending', { keyPath: 'url' }); };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
const tx = async (store, mode, fn) => {
  const db = await dbp;
  return new Promise((res, rej) => { const t = db.transaction(store, mode); const out = fn(t.objectStore(store)); t.oncomplete = () => res(out.result ?? out); t.onerror = () => rej(t.error); });
};
const getAll = (s) => tx(s, 'readonly', (st) => st.getAll());
const putMany = (s, arr) => tx(s, 'readwrite', (st) => { arr.forEach((x) => st.put(x)); return {}; });
const del = (s, key) => tx(s, 'readwrite', (st) => st.delete(key));

/* ---------- state ---------- */
let user = (localStorage.getItem('user') || DEFAULT_USER).toLowerCase();
let games = [], pending = [], engine = null, running = false;
$('user').value = user;

const status = (t) => { $('status').textContent = t; };

async function load() {
  const all = await getAll('games');
  if (!all.length && user === DEFAULT_USER) {
    status('Loading your saved analysis…');
    const txt = await (await fetch('data/analysis.jsonl')).text();
    const seed = txt.trim().split('\n').map((l) => { const g = JSON.parse(l); g.user = DEFAULT_USER; return g; });
    await putMany('games', seed);
  }
  games = (await getAll('games')).filter((g) => g.user === user);
  pending = (await getAll('pending')).filter((g) => g.user === user);
  render();
}

/* ---------- sync from chess.com ---------- */
async function sync() {
  user = $('user').value.trim().toLowerCase() || DEFAULT_USER;
  localStorage.setItem('user', user);
  $('sync').disabled = true;
  try {
    status('Fetching your archive list…');
    const ar = await fetch(`https://api.chess.com/pub/player/${encodeURIComponent(user)}/games/archives`);
    if (!ar.ok) throw new Error(ar.status === 404 ? 'Username not found on chess.com' : 'chess.com returned ' + ar.status);
    const archives = (await ar.json()).archives;
    games = (await getAll('games')).filter((g) => g.user === user);
    const known = new Set(games.map((g) => g.url));
    const last = games.map((g) => g.date.replace(/\./g, '/').slice(0, 7)).sort().pop() || '';
    const months = archives.filter((u) => u.split('/').slice(-2).join('/') >= last); // only months that could hold new games
    const fresh = [];
    for (let i = 0; i < months.length; i++) {
      status(`Reading ${months[i].split('/').slice(-2).join('-')} (${i + 1}/${months.length})…`);
      const r = await fetch(months[i]);
      if (!r.ok) continue;
      for (const raw of (await r.json()).games) {
        if (known.has(raw.url)) continue;
        const g = toGame(raw, user);
        if (g && g.sans.length) fresh.push(g);
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    if (fresh.length) await putMany('pending', fresh);
    pending = (await getAll('pending')).filter((g) => g.user === user && !known.has(g.url));
    render();
    status(fresh.length ? `Found ${fresh.length} new games. Press Analyse.` : 'Already up to date.');
  } catch (e) { status('Sync failed: ' + e.message); }
  $('sync').disabled = false;
}

$('pgnbtn').onclick = async () => {
  const g = gamesFromPgnText($('pgn').value, user);
  const known = new Set(games.map((x) => x.url));
  const fresh = g.filter((x) => !known.has(x.url));
  if (fresh.length) await putMany('pending', fresh);
  pending = (await getAll('pending')).filter((x) => x.user === user && !known.has(x.url));
  $('pgn').value = '';
  status(`Queued ${fresh.length} pasted games (${g.length - fresh.length} already analysed or not yours).`);
  render();
};

/* ---------- analysis ---------- */
async function getEngine() {
  if (engine) return engine;
  status('Starting Stockfish…');
  const w = new Worker('vendor/stockfish-19-lite-single.js');
  const t = { postMessage: (s) => w.postMessage(s), onmessage: null };
  w.onmessage = (e) => t.onmessage && t.onmessage(String(e.data));
  engine = new Engine(t);
  await engine.init();
  return engine;
}

async function analyse() {
  if (running || !pending.length) return;
  running = true; stopFlag = false;
  $('analyse').disabled = true; $('stop').classList.remove('hide'); $('barwrap').classList.remove('hide');
  const limit = +$('limit').value, depth = +$('depth').value;
  const queue = [...pending].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
  try {
    const eng = await getEngine();
    const t0 = Date.now();
    for (let i = 0; i < queue.length && !stopFlag; i++) {
      const done = await analyzeGame(queue[i], eng, depth, (p, n) => {
        $('bar').style.width = (((i + p / n) / queue.length) * 100).toFixed(1) + '%';
      });
      await putMany('games', [done]); await del('pending', queue[i].url);
      games.push(done); pending = pending.filter((g) => g.url !== queue[i].url);
      const per = (Date.now() - t0) / (i + 1), left = Math.round((per * (queue.length - i - 1)) / 1000);
      status(`Analysed ${i + 1}/${queue.length} · about ${left > 90 ? Math.round(left / 60) + ' min' : left + ' s'} left`);
      if ((i + 1) % 5 === 0) render();
    }
  } catch (e) { status('Analysis failed: ' + e.message); }
  running = false; $('analyse').disabled = false; $('stop').classList.add('hide'); $('barwrap').classList.add('hide');
  if (!stopFlag) status('Done.');
  render();
}
let stopFlag = false;
$('stop').onclick = () => { stopFlag = true; status('Stopping after this game…'); };
$('analyse').onclick = analyse;
$('sync').onclick = sync;
$('user').onchange = () => { user = $('user').value.trim().toLowerCase() || DEFAULT_USER; localStorage.setItem('user', user); load(); };

/* ---------- board drawing ---------- */
const GLYPH = { k:'♚', q:'♛', r:'♜', b:'♝', n:'♞', p:'♟︎' };
const FILES = 'abcdefgh';
// opts: { hl: [squares], arrows: [{from,to,color}] }
function boardHTML(fen, flip, opts = {}) {
  const rows = fen.split(' ')[0].split('/').map((r) => { const o = []; for (const c of r) { if (/\d/.test(c)) for (let i = 0; i < +c; i++) o.push(''); else o.push(c); } return o; });
  const cells = [];
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) cells.push({ r, f, p: rows[r][f], sq: FILES[f] + (8 - r) });
  if (flip) cells.reverse();
  const hl = new Set(opts.hl || []);
  const html = cells.map((c) => {
    const piece = c.p ? `<span class="${c.p === c.p.toUpperCase() ? 'w' : 'k'}">${GLYPH[c.p.toLowerCase()]}</span>` : '';
    return `<div class="sq ${(c.r + c.f) % 2 ? 'd' : 'l'}${hl.has(c.sq) ? ' hl' : ''}" data-sq="${c.sq}">${piece}</div>`;
  }).join('');
  const rankNums = (flip ? '12345678' : '87654321').split('').map((n) => `<b>${n}</b>`).join('');
  const fileLets = (flip ? 'hgfedcba' : 'abcdefgh').split('').map((l) => `<b>${l}</b>`).join('');
  const pos = (sq) => { let c = FILES.indexOf(sq[0]), r = 8 - +sq[1]; if (flip) { c = 7 - c; r = 7 - r; } return [c + 0.5, r + 0.5]; };
  const arrows = (opts.arrows || []).map((a) => {
    const [x1, y1] = pos(a.from), [x2, y2] = pos(a.to);
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${a.color}" stroke-width=".2" stroke-linecap="round" opacity=".85" marker-end="url(#ah-${a.color.slice(1)})"/>`;
  }).join('');
  const marks = ['#2f9e5f', '#d9472b', '#e0a800'].map((c) => `<marker id="ah-${c.slice(1)}" viewBox="0 0 4 4" refX="2.6" refY="2" markerWidth="3" markerHeight="3" orient="auto"><path d="M0 0L4 2L0 4z" fill="${c}"/></marker>`).join('');
  return `<div class="bwrap"><div class="ranks">${rankNums}</div><div><div class="board">${html}<svg viewBox="0 0 8 8"><defs>${marks}</defs>${arrows}</svg></div><div class="files">${fileLets}</div></div></div>`;
}

/* ---------- Practice (your mistakes) ---------- */
async function buildLines(d) {
  if (d.lines) return d.lines;
  const eng = await getEngine();
  const me = d.color === 'white' ? 'w' : 'b';
  const best = await eng.evaluate(d.fen, 12);
  const bestFrames = quietEnd(playLine(d.fen, best.pv.slice(0, 10)));
  const c = new Chess(d.fen); const m = c.move(d.played); const after = c.fen();
  const rep = c.isGameOver() ? { pv: [] } : await eng.evaluate(after, 12);
  const playedFrames = quietEnd(playLine(d.fen, [d.played, ...rep.pv.slice(0, 9)]));
  d.lines = {
    best: { frames: bestFrames, notes: describeLine(bestFrames, me) },
    played: { frames: playedFrames, notes: [hangingNote(after, m.to), ...describeLine(playedFrames, me)].filter(Boolean) },
  };
  return d.lines;
}

/* ---------- Review (whole game, move by move) ---------- */
const CLS_COL = { best: '#2f9e5f', good: '#7bb58f', inaccuracy: '#e0a800', mistake: '#e07a1f', blunder: '#d9472b' };
const CLS_ICON = { best: '★', good: '✓', inaccuracy: '?!', mistake: '?', blunder: '??' };
const FLAG = ['inaccuracy', 'mistake', 'blunder'];
const outcome = (g) => (g.result === '1/2-1/2' ? 'Draw' : (g.result === '1-0') === (g.color === 'white') ? 'Won' : 'Lost');
const pt = (e) => (Math.abs(e) >= 1000 ? (e > 0 ? '+10 or more' : '−10 or more') : (e >= 0 ? '+' : '−') + (Math.abs(e) / 100).toFixed(1));
const rvCache = new Map();
let rv = { url: null, i: 0, variation: null, onlyLost: false };

function rvGame() {
  const list = [...games].sort((a, b) => (b.date || '').localeCompare(a.date || '')).filter((g) => !rv.onlyLost || outcome(g) === 'Lost');
  let g = list.find((x) => x.url === rv.url);
  if (!g) { g = list[0]; if (g) { rv.url = g.url; rv.i = 0; rv.variation = null; } }
  return { g, list };
}
function ebarHTML(evalW, flip) {
  const pct = 50 + (Math.max(-800, Math.min(800, evalW)) / 800) * 50;
  const lab = Math.abs(evalW) >= 1000 ? (evalW > 0 ? '+10' : '−10') : (evalW >= 0 ? '+' : '−') + (Math.abs(evalW) / 100).toFixed(1);
  return `<div class="ebarcol"><div class="ebar${flip ? ' rev' : ''}"><div class="w" style="height:${pct}%"></div></div><div class="elab">${lab}</div></div>`;
}
function graphHTML(steps, i) {
  const W = 320, H = 80, n = steps.length, x = (k) => (k / Math.max(1, n - 1)) * W;
  const y = (e) => H / 2 - (Math.max(-600, Math.min(600, e)) / 600) * (H / 2 - 3);
  const pts = steps.map((s, k) => `${x(k).toFixed(1)},${y(s.evalW).toFixed(1)}`);
  const dots = steps.map((s, k) => (s.mine && FLAG.includes(s.cls) ? `<circle cx="${x(k).toFixed(1)}" cy="${y(s.evalW).toFixed(1)}" r="3.5" fill="${CLS_COL[s.cls]}" stroke="#000" stroke-width=".6"/>` : '')).join('');
  return `<svg id="rvgraph" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:90px;cursor:pointer;border-radius:8px;display:block">
    <rect width="${W}" height="${H}" fill="#3a3a36"/><path d="M0,${H} L${pts.join(' L')} L${W},${H} Z" fill="#f4f1e6"/>
    <line x1="0" y1="${H / 2}" x2="${W}" y2="${H / 2}" stroke="#888" stroke-width=".5" stroke-dasharray="3 3"/>${dots}
    <line x1="${x(i).toFixed(1)}" y1="0" x2="${x(i).toFixed(1)}" y2="${H}" stroke="#4a90e2" stroke-width="1.5"/></svg>`;
}
function bestArrow(st) {
  try { const m = new Chess(st.fenBefore).move(st.best); return { from: m.from, to: m.to, color: '#2f9e5f' }; } catch { return null; }
}
function commentaryHTML(st, rg) {
  if (!st.ply) return `<p>This is the start of the game. Press <b>▶ Next move</b> to step through it, or <b>Next mistake</b> to jump straight to where you went wrong.</p>`;
  const no = Math.ceil(st.ply / 2), dots = st.color === 'w' ? `${no}.` : `${no}…`;
  const badge = `<span class="badge" style="background:${CLS_COL[st.cls]}">${CLS_ICON[st.cls]}</span>`;
  const after = `${evalWords(st.meAfter)} (${pt(st.meAfter)})`;
  if (st.mine) {
    if (!FLAG.includes(st.cls)) {
      return `<p>${badge} <b>${dots} ${st.san}</b> – ${st.cls === 'best' ? 'the best move' : 'a good move'}. You are ${after}.</p>` +
        (st.matGain > 0 ? `<p class="good">You won ${st.matGain} point${st.matGain > 1 ? 's' : ''} of material with this move.</p>` : '');
    }
    return `<p>${badge} <b>${dots} ${st.san}</b> is ${st.cls === 'inaccuracy' ? 'an' : 'a'} <b>${CLS_LABEL[st.cls].toLowerCase()}</b>.</p>
      <p>Before it you were ${evalWords(st.meBefore)} (${pt(st.meBefore)}). After it you are ${after}. It cost you about ${(Math.min(st.loss, 1500) / 100).toFixed(1)} pawns of advantage.</p>
      <p>A better move was <b class="good">${st.best || '–'}</b> <span class="mute">(green arrow)</span>.</p>
      <div id="why" class="why mute">Working out why…</div>`;
  }
  const nx = rg.steps[st.ply + 1];
  if (st.cls === 'mistake' || st.cls === 'blunder') {
    const took = nx && nx.mine && !FLAG.includes(nx.cls);
    return `<p>${badge} Opponent played <b>${dots} ${st.san}</b> – a <b>${CLS_LABEL[st.cls].toLowerCase()}</b>. It gave away about ${(Math.min(st.loss, 1500) / 100).toFixed(1)} pawns, so you got a chance.</p>` +
      (nx && nx.mine ? `<p class="${took ? 'good' : 'bad'}">${took ? 'You made the most of it with your next move.' : 'Your next move did not make the most of it – step forward to see.'}</p>` : '');
  }
  return `<p>Opponent played <b>${dots} ${st.san}</b>. You are ${after}.</p>`;
}
function summaryHTML(rg, S, g) {
  const pill = (k, n, label) => `<span class="pill" style="background:${CLS_COL[k]};color:#fff">${CLS_ICON[k]} ${n} ${label}</span>`;
  const w = S.worst;
  const turning = w ? `<p>Biggest turning point: <b>move ${Math.ceil(w.ply / 2)}</b>, where you played <b>${w.san}</b> and went from <b>${evalWords(w.meBefore)}</b> to <b>${evalWords(w.meAfter)}</b>. <a href="#" id="rvturn">Go there</a></p>` : '<p>No big turning point – a clean game.</p>';
  const opp = S.oppMistakes ? `<p>Your opponent slipped ${S.oppMistakes} time${S.oppMistakes > 1 ? 's' : ''}${S.missed ? `, and you missed ${S.missed} of those chances` : ''}.</p>` : '';
  return `<div class="card"><h2>${outcome(g)} as ${g.color === 'white' ? 'White' : 'Black'} · ${g.date}</h2>
    <div class="row" style="gap:6px">${pill('best', S.best, 'best')}${pill('good', S.good, 'good')}${pill('inaccuracy', S.inaccuracies, 'inaccuracies')}${pill('mistake', S.mistakes, 'mistakes')}${pill('blunder', S.blunders, 'blunders')}</div>
    ${turning}${opp}</div>`;
}

function renderReview() {
  const { g, list } = rvGame();
  if (!g) { $('review').innerHTML = '<div class="card">No games to review yet. Press <b>Sync new games</b>, then <b>Analyse</b>.</div>'; return; }
  let rg = rvCache.get(g.url); if (!rg) { rg = reconstructGame(g); rg.S = summarizeGame(rg); rvCache.set(g.url, rg); }
  const steps = rg.steps, S = rg.S, flip = g.color === 'black';
  rv.i = Math.max(0, Math.min(rv.i, steps.length - 1));
  const options = list.slice(0, 200).map((x) => `<option value="${x.url}" ${x.url === g.url ? 'selected' : ''}>${x.date} · ${x.color === 'white' ? '○' : '●'} ${outcome(x)} · ${openingName(x)}</option>`).join('');

  let boardPart, textPart;
  if (rv.variation) {
    const V = rv.variation, f = V.frames[V.k], end = V.k === V.frames.length - 1;
    const opts = f.from ? { hl: [f.from, f.to], arrows: [{ from: f.from, to: f.to, color: V.which === 'best' ? '#2f9e5f' : '#d9472b' }] } : {};
    boardPart = `<div class="rvboard">${ebarHTML(steps[rv.i].evalW, flip)}${boardHTML(f.fen, flip, opts)}</div>
      <div class="row" style="justify-content:center"><button id="vprev">◀</button><span class="mute">${V.k} / ${V.frames.length - 1}</span><button id="vnext" class="primary">▶ Next</button></div>
      <div class="line">${V.frames.slice(1).map((x, k) => `<span class="${k + 1 === V.k ? 'cur' : ''}">${x.san}</span>`).join(' ')}</div>`;
    textPart = `<div class="card"><p><b class="${V.which === 'best' ? 'good' : 'bad'}">${V.which === 'best' ? 'If you had played the better move' : 'What really happened'}</b></p>
      ${end ? `<ul class="notes">${V.notes.map((n) => `<li>${n}</li>`).join('')}</ul><p class="mute">Points: pawn 1 · knight 3 · bishop 3 · rook 5 · queen 9</p>` : '<p class="mute">Keep pressing ▶ to see how it plays out.</p>'}
      <button id="vexit">Back to the game</button></div>`;
  } else {
    const st = steps[rv.i];
    const opts = {};
    if (st.from) {
      opts.hl = [st.from, st.to];
      opts.arrows = [{ from: st.from, to: st.to, color: st.mine && FLAG.includes(st.cls) ? '#d9472b' : '#e0a800' }];
      if (st.mine && FLAG.includes(st.cls) && st.best) { const a = bestArrow(st); if (a) opts.arrows.push(a); }
    }
    const moves = steps.slice(1).map((s) => {
      const mark = FLAG.includes(s.cls) && (s.mine || s.cls !== 'inaccuracy') ? `<i style="color:${CLS_COL[s.cls]}">${CLS_ICON[s.cls]}</i>` : '';
      const num = s.color === 'w' ? `<span class="mn">${Math.ceil(s.ply / 2)}.</span>` : '';
      return `${num}<span class="mv${s.ply === rv.i ? ' cur' : ''}${s.mine ? ' mine' : ''}" data-ply="${s.ply}">${s.san}${mark}</span>`;
    }).join(' ');
    boardPart = `<div class="rvboard">${ebarHTML(st.evalW, flip)}${boardHTML(st.fen, flip, opts)}</div>
      <div class="row" style="justify-content:center"><button id="rstart">⏮</button><button id="rprev">◀</button><button id="rnext" class="primary">▶ Next move</button><button id="rend">⏭</button></div>
      <div class="row" style="justify-content:center;margin-top:6px"><button id="rprevflag">◀ Previous mistake</button><button id="rnextflag">Next mistake ▶</button></div>`;
    textPart = `<div class="card">${commentaryHTML(st, rg)}</div>
      <div class="card"><h2>Who was winning?</h2>${graphHTML(steps, rv.i)}<p class="mute">Light = White ahead, dark = Black ahead. Dots are your errors. Tap the graph to jump.</p></div>
      <div class="card"><h2>All moves</h2><div class="movelist">${moves}</div></div>`;
  }
  $('review').innerHTML = `<div class="card"><div class="row"><select id="rvgame" style="flex:1;min-width:0">${options}</select>
      <label class="mute"><input type="checkbox" id="rvlost" ${rv.onlyLost ? 'checked' : ''}> only lost games</label></div></div>
    ${rv.variation || rv.i ? '' : summaryHTML(rg, S, g)}${boardPart}${textPart}`;

  const on = (id, fn) => { const el = $(id); if (el) el.onclick = (e) => { e.preventDefault(); fn(); }; };
  const go = (i) => { rv.i = Math.max(0, Math.min(steps.length - 1, i)); rv.variation = null; renderReview(); };
  $('rvgame').onchange = (e) => { rv.url = e.target.value; rv.i = 0; rv.variation = null; renderReview(); };
  $('rvlost').onchange = (e) => { rv.onlyLost = e.target.checked; rv.url = null; renderReview(); };
  if (rv.variation) {
    const V = rv.variation;
    on('vnext', () => { if (V.k < V.frames.length - 1) { V.k++; renderReview(); } });
    on('vprev', () => { if (V.k > 0) { V.k--; renderReview(); } });
    on('vexit', () => { rv.variation = null; renderReview(); });
    return;
  }
  on('rstart', () => go(0)); on('rprev', () => go(rv.i - 1)); on('rnext', () => go(rv.i + 1)); on('rend', () => go(steps.length - 1));
  on('rnextflag', () => { const n = S.flagged.find((p) => p > rv.i); if (n) go(n); else status('No more mistakes after this point.'); });
  on('rprevflag', () => { const p = [...S.flagged].reverse().find((q) => q < rv.i); if (p) go(p); else status('No earlier mistakes.'); });
  on('rvturn', () => go(S.worst.ply));
  const gr = $('rvgraph');
  if (gr) gr.onclick = (e) => { const r = gr.getBoundingClientRect(); go(Math.round(((e.clientX - r.left) / r.width) * (steps.length - 1))); };
  document.querySelectorAll('#review .mv').forEach((el) => el.onclick = () => go(+el.dataset.ply));

  const st = steps[rv.i];
  if (st.mine && FLAG.includes(st.cls)) explainWhy(st, rg, g);
}

async function explainWhy(st, rg, g) {
  const url = g.url, i = rv.i;
  st.d = st.d || { fen: st.fenBefore, color: g.color, played: st.san };
  let L;
  try { L = await buildLines(st.d); } catch (e) { return; }
  if (rv.url !== url || rv.i !== i || rv.variation) return;
  const box = $('why'); if (!box) return;
  const li = (a) => a.map((n) => `<li>${n}</li>`).join('');
  box.className = 'why';
  box.innerHTML = `<p><b>Why it was bad</b></p><ul class="notes">${li(L.played.notes)}</ul>
    <div class="row"><button id="wplayed">▶ Watch what happened</button><button id="wbest" class="primary">▶ Watch the better move</button></div>`;
  const start = (which) => { rv.variation = { which, frames: L[which].frames, notes: L[which].notes, k: 0 }; renderReview(); };
  $('wplayed').onclick = () => start('played'); $('wbest').onclick = () => start('best');
}

document.addEventListener('keydown', (e) => {
  if ($('review').classList.contains('hide') || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  const b = e.key === 'ArrowRight' ? $(rv.variation ? 'vnext' : 'rnext') : e.key === 'ArrowLeft' ? $(rv.variation ? 'vprev' : 'rprev') : null;
  if (b) { e.preventDefault(); b.click(); }
});

/* ---------- Playbook (your patterns, step by step) ---------- */
let PB = null;
const pb = { p: null, l: null, k: 0, test: false, shown: new Set() };
const userMove = (k) => k % 2 === 1; // every line is written from White's side

async function renderPlaybook() {
  if (!PB) {
    try { PB = await (await fetch('playbook.json?v=6')).json(); }
    catch { $('playbook').innerHTML = '<div class="card">Could not load the playbook.</div>'; return; }
  }
  const el = $('playbook');
  if (pb.p === null) return renderPbHome(el);
  const P = PB[pb.p];
  if (pb.l === null) return renderPbPattern(el, P);
  return renderPbLine(el, P, P.lines[pb.l]);
}

function renderPbHome(el) {
  el.innerHTML = `<div class="card check"><h2>Before EVERY move, ask three things</h2>
    <ol class="rules"><li>What did their last move attack or threaten?</li>
    <li>Is the piece I am about to move safe on its new square?</li>
    <li>Can they take anything of mine for free after my move?</li></ol></div>
    <p class="mute" style="margin:6px 2px">Your three patterns. Tap one to learn it step by step.</p>
    ${PB.map((p, i) => `<button class="pcard" data-p="${i}"><b>${p.title}</b><span class="mute">${p.start}</span><span class="mute">${p.stats}</span></button>`).join('')}`;
  el.querySelectorAll('[data-p]').forEach((b) => { b.onclick = () => { pb.p = +b.dataset.p; pb.l = null; renderPlaybook(); window.scrollTo(0, 0); }; });
}

function renderPbPattern(el, P) {
  el.innerHTML = `<div class="row" style="margin-bottom:8px"><button id="pbhome">← All patterns</button></div>
    <div class="card"><h2>${P.title} <span class="mute">${P.start}</span></h2><p class="mute">${P.stats}</p>
      <h2 style="margin-top:14px">Rules to follow</h2><ol class="rules">${P.rules.map((r) => `<li>${r}</li>`).join('')}</ol></div>
    <div class="card"><h2>Watch it step by step</h2><p class="mute">Pick what Black plays. Green means do it. Red means avoid it.</p>
      ${P.lines.map((l, i) => `<button class="linebtn ${l.kind === 'dont' ? 'dont' : ''}" data-l="${i}"><span class="tag ${l.kind === 'dont' ? 'dont' : ''}">${l.kind === 'dont' ? "DON'T" : 'DO'}</span>${l.title}</button>`).join('')}</div>`;
  $('pbhome').onclick = () => { pb.p = null; renderPlaybook(); window.scrollTo(0, 0); };
  el.querySelectorAll('[data-l]').forEach((b) => { b.onclick = () => { pb.l = +b.dataset.l; pb.k = 0; pb.shown = new Set(); renderPlaybook(); window.scrollTo(0, 0); }; });
}

function renderPbLine(el, P, L) {
  const sans = L.moves.split(' ');
  const frames = playLine(new Chess().fen(), sans);
  const n = frames.length - 1;
  pb.k = Math.max(0, Math.min(pb.k, n));
  const k = pb.k, key = `${pb.p}-${pb.l}-${k}`;
  const hidden = pb.test && userMove(k) && !pb.shown.has(key);
  const f = hidden ? frames[k - 1] : frames[k];
  const lastUser = n % 2 === 1 ? n : n - 1;
  const opts = {};
  if (!hidden && f.from) {
    opts.hl = [f.from, f.to];
    const bad = L.kind === 'dont' && userMove(k) && k === lastUser;
    opts.arrows = [{ from: f.from, to: f.to, color: bad ? '#d9472b' : userMove(k) ? '#2f9e5f' : '#e0a800' }];
  }
  let cap;
  if (k === 0) cap = 'This is the starting position. Press <b>Next</b> to play the first move.';
  else if (hidden) cap = `<div class="ask"><b>Your move.</b> You are White. What would you play here?</div>
      <p><button id="pbshow" class="primary">Show the answer</button></p>`;
  else {
    const no = Math.ceil(k / 2), dots = userMove(k) ? `${no}.` : `${no}…`;
    cap = `<div class="who ${userMove(k) ? 'good' : 'mute'}">${userMove(k) ? 'You (White)' : 'Black'}</div>
      <p style="margin:2px 0"><b>${dots} ${frames[k].san}</b>${L.notes[k] ? ` — ${L.notes[k]}` : ''}</p>`;
  }
  const list = frames.slice(1).map((x, i) => {
    const seen = !pb.test || i + 1 < k || (i + 1 === k && !hidden);
    return `<span class="${i + 1 === k ? 'cur' : ''}">${seen ? x.san : '?'}</span>`;
  }).join(' ');
  el.innerHTML = `<div class="row" style="margin-bottom:8px"><button id="pbback">← ${P.title}</button></div>
    <div class="card"><h2><span class="tag ${L.kind === 'dont' ? 'dont' : ''}">${L.kind === 'dont' ? "DON'T" : 'DO'}</span>${L.title}</h2>
      ${boardHTML(f.fen, false, opts)}
      <div class="row" style="justify-content:center"><button id="pbstart">⏮</button><button id="pbprev">◀ Back</button><button id="pbnext" class="primary" ${k >= n ? 'disabled' : ''}>Next ▶</button></div>
      <div class="line">${list}</div>
      <div class="cap">${cap}</div>
      ${k >= n ? `<p class="mute">End of this line. ${L.kind === 'dont' ? 'Remember the check you skipped!' : 'You are set for this reply.'}</p>` : ''}
      <label class="mute"><input type="checkbox" id="pbtest" ${pb.test ? 'checked' : ''}> Test me: hide my moves so I can guess first</label></div>`;
  const on = (id, fn) => { const b = $(id); if (b) b.onclick = fn; };
  on('pbback', () => { pb.l = null; renderPlaybook(); window.scrollTo(0, 0); });
  on('pbstart', () => { pb.k = 0; renderPlaybook(); });
  on('pbprev', () => { pb.k = Math.max(0, pb.k - 1); renderPlaybook(); });
  on('pbnext', () => { pb.k = Math.min(n, pb.k + 1); renderPlaybook(); });
  on('pbshow', () => { pb.shown.add(key); renderPlaybook(); });
  $('pbtest').onchange = (e) => { pb.test = e.target.checked; renderPlaybook(); };
}

document.addEventListener('keydown', (e) => {
  if ($('playbook').classList.contains('hide') || pb.l === null || /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName)) return;
  const b = e.key === 'ArrowRight' ? $('pbnext') : e.key === 'ArrowLeft' ? $('pbprev') : null;
  if (b && !b.disabled) { e.preventDefault(); b.click(); }
});

function renderActive() {
  if (!$('playbook').classList.contains('hide')) renderPlaybook();
  if (!$('review').classList.contains('hide')) renderReview();
}
function render() {
  const dep = pending.length ? ` · ${pending.length} waiting to analyse` : '';
  if (!running) status(`${games.length} games analysed for ${user}${dep}.`);
  $('analyse').disabled = running || !pending.length;
  renderActive();
}

document.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  ['playbook', 'review'].forEach((id) => $(id).classList.toggle('hide', id !== b.dataset.tab));
  renderActive();
}; });

load();
