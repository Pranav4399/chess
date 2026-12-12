import { Engine, toGame, gamesFromPgnText, analyzeGame, computeFindings, drillsFrom, openingName } from './core.js';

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

const GLYPH = { k:'♚', q:'♛', r:'♜', b:'♝', n:'♞', p:'♟\ufe0e' };
function boardHTML(fen, flip) {
  const rows = fen.split(' ')[0].split('/').map((r) => { const o = []; for (const c of r) { if (/\d/.test(c)) for (let i = 0; i < +c; i++) o.push(''); else o.push(c); } return o; });
  let cells = [];
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) cells.push({ r, f, p: rows[r][f] });
  if (flip) cells.reverse();
  return `<div class="board">${cells.map((c) => `<div class="sq ${(c.r + c.f) % 2 ? 'd' : 'l'}">${c.p ? `<span class="${c.p === c.p.toUpperCase() ? 'w' : 'k'}">${GLYPH[c.p.toLowerCase()]}</span>` : ''}</div>`).join('')}</div>`;
}

let drills = [], di = 0, shuffled = false;
function renderDrills() {
  if (!games.length) { $('drills').innerHTML = '<div class="card">Analyse some games first.</div>'; return; }
  if (!drills.length) { drills = drillsFrom(games).slice(0, 400); di = 0; }
  const d = drills[di];
  if (!d) { $('drills').innerHTML = '<div class="card">No mistakes to drill. Nice.</div>'; return; }
  const turn = d.color === 'white' ? 'White' : 'Black';
  $('drills').innerHTML = `<div class="card">
    <div class="row" style="justify-content:space-between"><span class="mute">Position ${di + 1} of ${drills.length} · move ${d.mv} · ${d.opening}</span>
      <button id="shuf">${shuffled ? 'Newest first' : 'Shuffle'}</button></div>
    ${boardHTML(d.fen, d.color === 'black')}
    <p><b>${turn} to move</b> (you). Before you reveal: what is the opponent threatening, and what is hanging?</p>
    <div class="row"><button id="rev" class="primary">Reveal</button><button id="prev">←</button><button id="next">→</button></div>
    <div id="ans" class="hide" style="margin-top:10px">
      <div>You played <b class="bad">${d.played}</b> (eval ${pawns(d.before)} → ${pawns(d.after)})</div>
      <div>Engine prefers <b class="good">${d.best}</b></div>
      ${d.url.startsWith('http') ? `<a href="${d.url}" target="_blank" rel="noopener">Open game on chess.com</a>` : ''}
    </div></div>`;
  $('rev').onclick = () => $('ans').classList.toggle('hide');
  $('next').onclick = () => { di = (di + 1) % drills.length; renderDrills(); };
  $('prev').onclick = () => { di = (di - 1 + drills.length) % drills.length; renderDrills(); };
  $('shuf').onclick = () => { shuffled = !shuffled; drills = drillsFrom(games).slice(0, 400); if (shuffled) drills.sort(() => Math.random() - 0.5); di = 0; renderDrills(); };
}

function renderPlan() {
  $('plan').innerHTML = `<div class="card"><h2>Three priorities</h2>
  <ol>
    <li><b>Fix a short opening plan and stop improvising.</b> Develop knights and bishops, castle early, keep the queen home until move 8+. Don't move the same piece twice early. Pick one simple setup against 1.d4 and one against 1.e4 and stick to it for the next 100 games.</li>
    <li><b>Do a 10-second check before every move.</b> What does their last move attack? Can they take anything for free after my move? Is the piece I'm moving defended?</li>
    <li><b>When ahead, simplify.</b> Trade pieces, keep your structure. No speculative sacrifices for now. Watch the "Actually bad" count in Findings fall.</li>
  </ol>
  <p class="mute">Re-sync and analyse every week or two. If priorities 1–3 work, the blunders/game column and the early-queen error rate should drop.</p></div>`;
}

function render() {
  const dep = pending.length ? ` · ${pending.length} waiting to analyse` : '';
  if (!running) status(`${games.length} games analysed for ${user}${dep}.`);
  $('analyse').disabled = running || !pending.length;
  renderFindings(); drills = []; if (!$('drills').classList.contains('hide')) renderDrills(); renderPlan();
}

document.querySelectorAll('.tabs button').forEach((b) => b.onclick = () => {
  document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('on', x === b));
  ['findings', 'drills', 'plan'].forEach((id) => $(id).classList.toggle('hide', id !== b.dataset.tab));
  if (b.dataset.tab === 'drills') renderDrills();
});

load();
