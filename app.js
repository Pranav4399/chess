import { Engine, toGame, gamesFromPgnText, analyzeGame, computeFindings, drillsFrom, playLine, quietEnd, describeLine, hangingNote, reconstructGame, summarizeGame, evalWords, CLS_LABEL, openingName } from './core.js?v=5';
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

/* ---------- rendering ---------- */
const stat = (k, v) => `<div class="stat"><span>${k}</span><b>${v}</b></div>`;

function renderFindings() {
  if (!games.length) { $('findings').innerHTML = '<div class="card">No analysed games yet. Press <b>Sync new games</b>, then <b>Analyse</b>.</div>'; return; }
  const F = computeFindings(games), fe = F.firstError, s = F.sacs;
  const months = F.months.map((m) => `<tr><td>${m.month}</td><td class="n">${m.games}</td><td class="n">${pct(m.winRate)}</td><td class="n">${m.blundersPerGame.toFixed(2)}</td><td class="n">${m.abandoned}</td></tr>`).join('');
  const openings = F.openings.filter((o) => o.n >= 8).slice(0, 12).map((o) => `<tr><td>${o.color === 'white' ? '○' : '●'} ${o.name}</td><td class="n">${o.n}</td><td class="n ${o.win < 0.4 ? 'bad' : o.win >= 0.55 ? 'good' : ''}">${pct(o.win)}</td><td class="n">${pct(o.loss)}</td></tr>`).join('');
  $('findings').innerHTML = `
  <div class="card"><h2>Overview</h2>
    ${stat('Games analysed', F.n)}${stat('Win rate (decided games)', pct(F.winRate))}
    ${stat('Median move of your first serious error in lost games', fe.medianMove ?? '–')}
  </div>
  <div class="card"><h2>1 · Where games are lost</h2>
    ${stat('Lost games with a serious error by move 10', `${fe.byPhase.opening} of ${fe.count} (${pct(fe.count ? fe.byPhase.opening / fe.count : 0)})`)}
    ${stat('…by move 6', `${fe.byMove6} of ${fe.count}`)}
    ${stat('Blunder rate per move (opening / middle / end)', `${(F.blunderRate.opening * 100).toFixed(1)}% / ${(F.blunderRate.middlegame * 100).toFixed(1)}% / ${(F.blunderRate.endgame * 100).toFixed(1)}%`)}
    ${stat('Early queen moves (≤ move 6) → serious error', `${pct(F.earlyQueen.rate)} vs ${pct(F.earlyQueen.otherRate)} for other pieces`)}
    <p class="mute">Moves that most often started a lost game: ${fe.topMoves.map(([m, n]) => `<span class="pill">${m} ×${n}</span>`).join(' ')}</p>
  </div>
  <div class="card"><h2>2 · Giving away material</h2>
    ${stat('Moves that lose ≥3 points of material from a balanced/better position', s.total)}
    ${stat('…per game / games containing one', `${s.perGame.toFixed(2)} / ${pct(s.gamesWith / F.n)}`)}
    ${stat('Engine says it was fine', `${s.ok} (${pct(s.total ? s.ok / s.total : 0)})`)}
    ${stat('Actually bad', `<span class="bad">${s.bad}</span> · games won: ${pct(s.badWinRate)}`)}
    ${stat('Typical eval before → after (pawns)', `${s.medBefore == null ? '–' : (s.medBefore / 100).toFixed(1)} → ${s.medAfter == null ? '–' : (s.medAfter / 100).toFixed(1)}`)}
    ${stat('Most often with', s.byPiece.slice(0, 3).map(([p, n]) => `${p} ${n}`).join(', '))}
  </div>
  <div class="card"><h2>3 · Openings (○ White, ● Black)</h2>
    <table><tr><th>Opening</th><th class="n">Games</th><th class="n">Win</th><th class="n">Loss</th></tr>${openings}</table></div>
  <div class="card"><h2>4 · Month by month</h2>
    <table><tr><th>Month</th><th class="n">Games</th><th class="n">Win</th><th class="n">Blunders/game</th><th class="n">Abandoned losses</th></tr>${months}</table>
    <p class="mute">Blunder = a move losing ≥3 pawns of evaluation from a still-balanced position. This is the number to watch fall.</p></div>`;
}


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
let drills = [], di = 0, shuffled = false, view = null; // view = {which, frames, i, text}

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

function frameView() {
  const f = view.frames[view.i];
  const opts = f.from ? { hl: [f.from, f.to], arrows: [{ from: f.from, to: f.to, color: view.which === 'best' ? '#2f9e5f' : '#d9472b' }] } : {};
  const total = view.frames.length - 1;
  const moves = view.frames.slice(1).map((x, k) => `<span class="${k + 1 === view.i ? 'cur' : ''}">${x.san}</span>`).join(' ');
  return `${boardHTML(f.fen, view.flip, opts)}
    <div class="row" style="justify-content:center"><button id="vstart">⏮</button><button id="vprev">◀</button>
      <span class="mute">${view.i} / ${total}</span><button id="vnext" class="primary">▶ Next move</button></div>
    <div class="line">${moves}</div>`;
}

function renderDrills() {
  if (!games.length) { $('drills').innerHTML = '<div class="card">Nothing to practise yet. Press <b>Sync new games</b> then <b>Analyse</b>.</div>'; return; }
  if (!drills.length) { drills = drillsFrom(games).slice(0, 400); di = 0; view = null; }
  const d = drills[di];
  if (!d) { $('drills').innerHTML = '<div class="card">No mistakes to practise. Nice.</div>'; return; }
  const flip = d.color === 'black';
  const side = d.color === 'white' ? 'White' : 'Black';
  const lichess = 'https://lichess.org/analysis/' + d.fen.replace(/ /g, '_');
  let body;
  if (!view) {
    body = `${boardHTML(d.fen, flip)}
      <p>You are <b>${side}</b>, and it is your move. In your real game you played <b class="bad">${d.played}</b>.</p>
      <p class="mute">Look first: which of your pieces could be taken? What is the other side aiming at?</p>
      <div class="row"><button id="vplayed" class="primary">What happened after my move?</button>
        <button id="vbest">What was better?</button></div>`;
  } else {
    const L = d.lines[view.which];
    const head = view.which === 'best'
      ? `<b class="good">Better: ${L.frames[1].san}</b> <span class="mute">(green arrow)</span>`
      : `<b class="bad">What you played: ${d.played}</b> <span class="mute">(red arrow)</span>`;
    const atEnd = view.i === L.frames.length - 1;
    body = `<p>${head}</p>${frameView()}
      ${atEnd ? `<ul class="notes">${L.notes.map((n) => `<li>${n}</li>`).join('')}</ul>
        <p class="mute">Points: pawn 1 · knight 3 · bishop 3 · rook 5 · queen 9</p>
        <div class="row"><button id="vother">${view.which === 'best' ? 'See what I played instead' : 'See the better move'}</button>
        <button id="vback">Back to the position</button></div>` : ''}`;
  }
  $('drills').innerHTML = `<div class="card">
    <div class="row" style="justify-content:space-between"><span class="mute">Mistake ${di + 1} of ${drills.length} · move ${d.mv}</span>
      <span><button id="prev">←</button> <button id="next">→</button></span></div>
    ${body}
    <div class="row" style="margin-top:8px"><a href="${lichess}" target="_blank" rel="noopener">Explore on Lichess</a>
      ${d.url.startsWith('http') ? `<a href="${d.url}" target="_blank" rel="noopener">Game on chess.com</a>` : ''}
      <a href="#" id="shuf">${shuffled ? 'Newest first' : 'Shuffle'}</a></div></div>`;

  const go = async (which) => {
    $('drills').querySelector('.card').insertAdjacentHTML('beforeend', '<p class="mute">Working it out…</p>');
    try { await buildLines(d); } catch (e) { status('Could not start Stockfish: ' + e.message); return; }
    view = { which, frames: d.lines[which].frames, i: 0, flip }; renderDrills();
  };
  const on = (id, fn) => { const el = $(id); if (el) el.onclick = (e) => { e.preventDefault(); fn(); }; };
  on('vplayed', () => go('played')); on('vbest', () => go('best'));
  on('vnext', () => { if (view.i < view.frames.length - 1) { view.i++; renderDrills(); } });
  on('vprev', () => { if (view.i > 0) { view.i--; renderDrills(); } });
  on('vstart', () => { view.i = 0; renderDrills(); });
  on('vother', () => go(view.which === 'best' ? 'played' : 'best'));
  on('vback', () => { view = null; renderDrills(); });
  on('next', () => { di = (di + 1) % drills.length; view = null; renderDrills(); });
  on('prev', () => { di = (di - 1 + drills.length) % drills.length; view = null; renderDrills(); });
  on('shuf', () => { shuffled = !shuffled; drills = drillsFrom(games).slice(0, 400); if (shuffled) drills.sort(() => Math.random() - 0.5); di = 0; view = null; renderDrills(); });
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

/* ---------- Squares (learn the board) ---------- */
let sq = { target: null, ok: 0, tries: 0, flip: false, mode: 'name' };
const EMPTY = '8/8/8/8/8/8/8/8 w - - 0 1';
const randSq = () => FILES[Math.floor(Math.random() * 8)] + (1 + Math.floor(Math.random() * 8));
function renderSquares(flash) {
  if (!sq.target) sq.target = randSq();
  const hl = flash ? [flash.sq] : [];
  $('squares').innerHTML = `<div class="card"><h2>Learn the board</h2>
    <p class="mute">Letters run a–h across, numbers 1–8 up. Tap the square asked for. The labels on the board help at first; turn them off when it gets easy.</p>
    <div class="big">${sq.target}</div>
    ${boardHTML(EMPTY, sq.flip, { hl })}
    <div class="row" style="justify-content:space-between"><span>Score: <b>${sq.ok}</b> / ${sq.tries}</span>
      <span><label><input type="checkbox" id="sqflip" ${sq.flip ? 'checked' : ''}> view as Black</label>
      <label><input type="checkbox" id="sqhide" ${$('squares').classList.contains('nolabels') ? 'checked' : ''}> hide labels</label></span></div></div>`;
  $('sqflip').onchange = (e) => { sq.flip = e.target.checked; renderSquares(); };
  $('sqhide').onchange = (e) => { $('squares').classList.toggle('nolabels', e.target.checked); };
  $('squares').querySelectorAll('.sq').forEach((el) => el.onclick = () => {
    sq.tries++;
    const right = el.dataset.sq === sq.target;
    if (right) sq.ok++;
    const was = sq.target; sq.target = randSq();
    renderSquares({ sq: right ? el.dataset.sq : was });
  });
}

function renderPlan() {
  $('plan').innerHTML = `<div class="card"><h2>Three simple habits</h2>
  <ol>
    <li><b>Before every move, ask: "can they take anything for free?"</b> Check the piece you are moving and the squares it leaves behind.</li>
    <li><b>Early on, develop and castle.</b> Bring out knights and bishops, castle, and keep your queen at home for the first 8 moves.</li>
    <li><b>When you are ahead, trade pieces.</b> Skip the sacrifices for now; most of them lose material.</li>
  </ol>
  <p class="mute">Practise: ten minutes of <b>Practice</b> a day, a few minutes of <b>Squares</b>. Sync and analyse again every week or two.</p></div>`;
}

function renderActive() {
  if (!$('review').classList.contains('hide')) renderReview();
  if (!$('drills').classList.contains('hide')) renderDrills();
}
function render() {
  const dep = pending.length ? ` · ${pending.length} waiting to analyse` : '';
  if (!running) status(`${games.length} games analysed for ${user}${dep}.`);
  $('analyse').disabled = running || !pending.length;
  renderFindings(); renderPlan();
  drills = []; view = null;
  renderActive();
}

document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  ['review', 'drills', 'squares', 'findings', 'plan'].forEach((id) => $(id).classList.toggle('hide', id !== b.dataset.tab));
  if (b.dataset.tab === 'review') renderReview();
  if (b.dataset.tab === 'drills') renderDrills();
  if (b.dataset.tab === 'squares') renderSquares();
});

load();
