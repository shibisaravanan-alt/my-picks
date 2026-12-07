import * as D from './data.js';
import { STATS, BREAKEVEN, project, evaluate, liveChance, interpretNotes, statValue, timeline } from './model.js';

// ---------- state ----------
const S = {
  dayOffset: 0,
  dateStr: '',
  games: [],
  gameByTeam: new Map(), // teamId -> game
  players: [], // {id, name, pos, headshot, teamId}
  playerById: new Map(),
  injuries: new Map(),
  standings: null,
  news: [],
  selected: null,
  openCards: new Set(),
  liveTimer: null,
};

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = p => `${Math.round(p * 100)}%`;
const norm = s => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), 2600);
}

// ---------- saved lines (this device only) ----------
const key = () => `lines:${S.dateStr}`;
function getLines() { try { return JSON.parse(localStorage.getItem(key())) || []; } catch { return []; } }
function setLines(v) {
  const raw = JSON.stringify(v);
  try { localStorage.setItem(key(), raw); } catch {
    D.clearCache(); // saved lines matter more than cached stats
    try { localStorage.setItem(key(), raw); } catch { toast("Couldn't save on this device"); }
  }
}

// ---------- loading ----------
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch (e) { out[k] = null; } }
  }));
  return out;
}

async function loadSlate() {
  const d = new Date(); d.setDate(d.getDate() + S.dayOffset);
  // ?date=YYYYMMDD opens a past slate (handy for checking results).
  const forced = new URLSearchParams(location.search).get('date');
  S.dateStr = /^\d{8}$/.test(forced || '') && S.dayOffset === 0 ? forced : D.ymd(d);
  $('#games').innerHTML = '<div class="empty"><span class="spinner"></span></div>';
  $('#ranked').innerHTML = '';
  $('#scan').innerHTML = '';
  try {
    const [games, inj, st] = await Promise.all([D.scoreboard(S.dateStr), D.injuries().catch(() => new Map()), D.standings().catch(() => null)]);
    S.games = games; S.injuries = inj; S.standings = st;
  } catch (e) {
    $('#games').innerHTML = `<div class="empty">Couldn't reach the data source. Check your connection and pull to refresh.</div>`;
    return;
  }
  S.gameByTeam.clear();
  for (const g of S.games) { S.gameByTeam.set(g.home.id, g); S.gameByTeam.set(g.away.id, g); }
  renderGames();
  const teamIds = [...S.gameByTeam.keys()];
  const rosters = await pool(teamIds, 6, id => D.roster(id));
  S.players = rosters.flat().filter(Boolean);
  S.playerById = new Map(S.players.map(p => [p.id, p]));
  D.news().then(n => { S.news = n; renderNews(); }).catch(() => renderNews());
  renderNews();
  await renderRanked();
  renderLive();
}

function renderGames() {
  if (!S.games.length) { $('#games').innerHTML = '<div class="empty">No NBA games on this day.</div>'; return; }
  $('#games').innerHTML = S.games.map(g => {
    const live = g.state === 'in';
    const time = g.state === 'pre'
      ? new Date(g.date).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : esc(g.detail);
    const line = g.total ? ` · O/U ${g.total}` : '';
    const score = t => (g.state === 'pre' ? '' : `<span>${t.score ?? ''}</span>`);
    return `<div class="game ${live ? 'live' : ''}">
      <div class="tm"><span>${esc(g.away.abbr)}</span>${score(g.away)}</div>
      <div class="tm"><span>@ ${esc(g.home.abbr)}</span>${score(g.home)}</div>
      <div class="meta">${time}${g.state === 'pre' ? line : ''}</div>
    </div>`;
  }).join('');
}

// ---------- analysis ----------
function envFor(teamId) {
  const g = S.gameByTeam.get(teamId);
  if (!g) return {};
  const home = g.home.id === teamId;
  const oppId = home ? g.away.id : g.home.id;
  const st = S.standings?.byTeam || {};
  const env = {
    teamPPG: st[teamId]?.ppg, oppPAPG: st[oppId]?.papg, leaguePPG: S.standings?.leaguePPG,
    absSpread: g.homeSpread != null ? Math.abs(g.homeSpread) : 0,
  };
  if (g.total && g.homeSpread != null) {
    const mySpread = home ? g.homeSpread : -g.homeSpread;
    env.impliedTeamPts = g.total / 2 - mySpread / 2;
  }
  return env;
}

function newsFor(playerId) {
  const p = S.playerById.get(playerId);
  return S.news.filter(a => a.athleteIds.includes(playerId) || (p && norm(a.text).includes(norm(p.name)))).map(a => a.text);
}

// Minutes left behind by teammates who are newly OUT (they were playing until recently).
const freedCache = new Map();
async function freedMinutes(teamId, playerId) {
  const k = `${S.dateStr}:${teamId}`;
  if (!freedCache.has(k)) {
    freedCache.set(k, (async () => {
      const g = S.gameByTeam.get(teamId);
      const teamDates = await D.teamGameDates(teamId).catch(() => []);
      const recentTeam = teamDates.filter(d => Date.parse(d) < Date.parse(g.date)).slice(-2);
      const outs = S.players.filter(p => p.teamId === teamId && (S.injuries.get(p.id)?.status || '').toLowerCase() === 'out');
      const res = await pool(outs, 4, async p => {
        const log = await D.gamelog(p.id);
        const played = log.filter(x => x.min > 0);
        const last = played[played.length - 1];
        // Only count players who appeared in one of the team's last 2 games:
        // longer absences are already reflected in teammates' recent numbers.
        if (!last || !recentTeam.some(d => Math.abs(Date.parse(d) - Date.parse(last.date)) < 36 * 3600_000)) return null;
        const m = played.slice(-5).reduce((s, x) => s + x.min, 0) / Math.min(5, played.length);
        return m >= 15 ? { id: p.id, name: p.name, pos: p.pos, min: m, playedIds: new Set(played.map(x => x.eventId)), first: Date.parse(played[0].date) } : null;
      });
      return res.filter(Boolean);
    })());
  }
  const list = await freedCache.get(k);
  return list.filter(x => x.id !== playerId);
}

const projCache = new Map();
async function projectPlayer(playerId) {
  const k = `${S.dateStr}:${playerId}`;
  if (projCache.has(k)) return projCache.get(k);
  const p = (async () => {
    const pl = S.playerById.get(playerId);
    const g = S.gameByTeam.get(pl.teamId);
    const [log, teamDates, freed] = await Promise.all([
      D.gamelog(playerId),
      D.teamGameDates(pl.teamId).catch(() => []),
      freedMinutes(pl.teamId, playerId).catch(() => []),
    ]);
    let without = null;
    if (freed.length) {
      // Past games (after each teammate first appeared, so trades don't count) where they sat.
      const satOut = (t, gm) => Date.parse(gm.date) > t.first && !t.playedIds.has(gm.eventId);
      let group = freed;
      let ids = log.filter(gm => group.every(t => satOut(t, gm))).map(gm => gm.eventId);
      if (ids.length < 3 && freed.length > 1) {
        // Not enough games with all of them out: fall back to the biggest absence.
        group = [freed.reduce((a, b) => (b.min > a.min ? b : a))];
        ids = log.filter(gm => satOut(group[0], gm)).map(gm => gm.eventId);
      }
      const posLetter = x => (x || '').replace(/^[PS]/, '').charAt(0); // PG/SG -> G, SF/PF -> F
      const same = freed.filter(t => posLetter(t.pos) && posLetter(t.pos) === posLetter(pl.pos)).reduce((s, x) => s + x.min, 0);
      without = { names: group.map(t => t.name), minutes: freed.reduce((s, x) => s + x.min, 0), sameMinutes: same, eventIds: new Set(ids) };
    }
    return project({
      log, gameDate: g.date, injury: S.injuries.get(playerId), newsTexts: newsFor(playerId),
      env: envFor(pl.teamId), without, teamGameDates: teamDates,
    });
  })();
  projCache.set(k, p);
  p.catch(() => projCache.delete(k));
  return p;
}

function tier(prob) { return prob >= BREAKEVEN.power2 ? 'good' : prob >= BREAKEVEN.flex ? 'ok' : 'meh'; }
function oppOf(teamId) {
  const g = S.gameByTeam.get(teamId);
  if (!g) return '';
  return g.home.id === teamId ? `vs ${g.away.abbr}` : `@ ${g.home.abbr}`;
}
function teamAbbr(teamId) {
  const g = S.gameByTeam.get(teamId);
  if (!g) return '';
  return g.home.id === teamId ? g.home.abbr : g.away.abbr;
}

// ---------- ranked list ----------
async function analyzeLines() {
  const lines = getLines();
  return Promise.all(lines.map(async l => {
    if (!S.playerById.has(l.playerId)) return { l, err: 'Player is not on this slate.' };
    try {
      const proj = await projectPlayer(l.playerId);
      if (!proj.ok) return { l, proj, err: proj.reason };
      return { l, proj, ev: evaluate(proj, l.stat, l.line) };
    } catch (e) { return { l, err: "Couldn't load this player's stats." }; }
  }));
}

async function renderRanked() {
  const lines = getLines();
  if (!lines.length) {
    $('#ranked').innerHTML = `<div class="empty">Add the lines you see in PrizePicks above. They'll be ranked here by chance to hit.</div>`;
    return;
  }
  $('#ranked').innerHTML = '<div class="empty"><span class="spinner"></span> Crunching numbers…</div>';
  const rows = await analyzeLines();
  rows.sort((a, b) => (b.ev?.prob ?? -1) - (a.ev?.prob ?? -1));
  // Remember the app's pregame call for each line, so the record can grade it later.
  const saved = getLines();
  let changed = false;
  for (const r of rows) {
    const g = S.gameByTeam.get(r.l.teamId);
    const x = saved.find(y => y.id === r.l.id);
    if (r.ev && x && g?.state === 'pre' && !x.result) { x.pick = r.ev.pick; x.prob = r.ev.prob; changed = true; }
  }
  if (changed) setLines(saved);
  $('#ranked').innerHTML = rows.map(cardHTML).join('');
}

function flagHTML(f) {
  const bad = ['OUT', 'DOUBTFUL', 'REST RISK'].includes(f);
  return `<span class="flag ${bad ? 'bad' : ''}">${esc(f)}</span>`;
}

function barsHTML(ev) {
  const vals = ev.last10;
  const max = Math.max(ev.line * 1.4, ...vals.map(x => x.v), 1);
  const y = ev.line / max * 100;
  return `<div class="bars" aria-label="Last ${vals.length} games">
    ${vals.map(x => `<div class="b ${x.v > ev.line ? 'over' : ''}" style="height:${Math.max(2, x.v / max * 100)}%"><span>${Math.round(x.v * 10) / 10}</span><i>${esc(x.opp || '')}</i></div>`).join('')}
    <div class="ln" style="bottom:${y}%"></div>
  </div>`;
}

function cardHTML({ l, proj, ev, err }) {
  const pl = S.playerById.get(l.playerId);
  const head = `<img class="avatar" src="${esc(pl?.headshot || '')}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">`;
  const who = `<div class="name">${esc(l.playerName)}</div><div class="sub">${esc(teamAbbr(l.teamId))} ${esc(oppOf(l.teamId))} · ${esc(STATS[l.stat].label)} <b>${l.line}</b></div>`;
  if (!ev) {
    return `<div class="pick" data-id="${l.id}"><div class="pick-main">${head}<div>${who}<div class="flags">${(proj?.flags || []).map(flagHTML).join('')}</div></div><div class="prob"><span class="sub">${esc(err)}</span></div></div>
      <div class="detail"><div class="actions"><button data-act="remove">Remove</button></div></div></div>`;
  }
  const open = S.openCards.has(l.id);
  const flags = [...proj.flags.map(flagHTML), `<span class="flag conf">${ev.confidence} confidence</span>`].join('');
  const envNote = ev.envF > 1.02 ? `Good scoring spot (environment ×${ev.envF.toFixed(2)}).` : ev.envF < 0.98 ? `Tougher spot (environment ×${ev.envF.toFixed(2)}).` : 'Neutral matchup environment.';
  return `<div class="pick ${tier(ev.prob)}" data-id="${l.id}">
    <div class="pick-main">${head}<div>${who}<div class="flags">${flags}</div></div>
      <div class="prob"><div class="pct">${pct(ev.prob)}</div><span class="side ${ev.pick}">${ev.pick.toUpperCase()}</span></div>
    </div>
    <div class="detail" ${open ? '' : 'hidden'}>
      <div class="kv">
        <div><span>Projection</span><b>${ev.mu.toFixed(1)}</b></div>
        <div><span>Minutes</span><b>${proj.projMin.toFixed(1)}</b></div>
        <div><span>Last 15 over</span><b>${ev.hits}/${ev.n}</b></div>
        <div><span>More</span><b>${pct(ev.over)}</b></div>
        <div><span>Less</span><b>${pct(ev.under)}</b></div>
        <div><span>Edge vs Flex</span><b>${ev.edgeFlex >= 0 ? '+' : ''}${(ev.edgeFlex * 100).toFixed(1)}</b></div>
      </div>
      ${barsHTML(ev)}
      <ul class="notes">${[...proj.notes, ...ev.luckNotes, envNote].map(n => `<li>${esc(n)}</li>`).join('')}${ev.push > 0.02 ? `<li>Whole-number line: ${pct(ev.push)} chance of landing exactly on it.</li>` : ''}</ul>
      <div class="actions">
        <button data-act="track" class="${l.tracked ? 'tracked' : ''}">${l.tracked ? '★ Tracking live' : '☆ Track live'}</button>
        <button data-act="remove">Remove</button>
      </div>
    </div>
  </div>`;
}

$('#ranked').addEventListener('click', e => {
  const card = e.target.closest('.pick');
  if (!card) return;
  const id = card.dataset.id;
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'remove') {
    setLines(getLines().filter(l => l.id !== id));
    card.remove();
    if (!getLines().length) renderRanked();
    renderLive();
    return;
  }
  if (act === 'track') {
    const lines = getLines();
    const l = lines.find(x => x.id === id);
    l.tracked = !l.tracked; setLines(lines);
    const b = e.target.closest('button');
    b.classList.toggle('tracked', l.tracked);
    b.textContent = l.tracked ? '★ Tracking live' : '☆ Track live';
    toast(l.tracked ? 'Added to Live' : 'Removed from Live');
    renderLive();
    return;
  }
  const det = card.querySelector('.detail');
  if (!det) return;
  det.hidden = !det.hidden;
  det.hidden ? S.openCards.delete(id) : S.openCards.add(id);
});

// ---------- adding lines ----------
function fillStats() {
  $('#stat-select').innerHTML = Object.entries(STATS).map(([k, v]) => `<option value="${k}">${esc(v.label)}</option>`).join('');
}

function searchPlayers(q) {
  const n = norm(q);
  if (n.length < 2) return [];
  const parts = n.split(' ');
  return S.players
    .map(p => {
      const name = norm(p.name);
      let score = 0;
      if (name.startsWith(n)) score = 3;
      else if (name.split(' ').some(w => w.startsWith(n))) score = 2;
      else if (parts.every(w => name.includes(w))) score = 1;
      return { p, score };
    })
    .filter(x => x.score)
    .sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name))
    .slice(0, 8)
    .map(x => x.p);
}

let hl = -1;
$('#player-input').addEventListener('input', e => {
  S.selected = null;
  $('#quick-proj').hidden = true;
  const res = searchPlayers(e.target.value);
  const ul = $('#player-results');
  hl = -1;
  if (!res.length) { ul.hidden = true; return; }
  ul.innerHTML = res.map(p => {
    const inj = S.injuries.get(p.id);
    return `<li data-id="${p.id}"><span>${esc(p.name)}</span><span class="sub">${esc(teamAbbr(p.teamId))} ${esc(p.pos)}${inj ? ` · ${esc(inj.status)}` : ''}</span></li>`;
  }).join('');
  ul.hidden = false;
});
$('#player-input').addEventListener('keydown', e => {
  const items = [...$('#player-results').querySelectorAll('li')];
  if (!items.length || $('#player-results').hidden) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    hl = (hl + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items.forEach((li, i) => li.classList.toggle('hl', i === hl));
  } else if (e.key === 'Enter') {
    e.preventDefault();
    choosePlayer((items[hl] || items[0]).dataset.id);
  }
});
$('#player-results').addEventListener('click', e => {
  const li = e.target.closest('li');
  if (li) choosePlayer(li.dataset.id);
});
document.addEventListener('click', e => { if (!e.target.closest('.player-field')) $('#player-results').hidden = true; });

async function choosePlayer(id) {
  const p = S.playerById.get(id);
  S.selected = p;
  $('#player-input').value = p.name;
  $('#player-results').hidden = true;
  const qp = $('#quick-proj');
  qp.hidden = false;
  qp.innerHTML = '<span class="spinner"></span>';
  try {
    const proj = await projectPlayer(id);
    if (S.selected?.id !== id) return;
    if (!proj.ok) { qp.innerHTML = `<span class="small muted">${esc(proj.reason)}</span>`; return; }
    const show = ['pts', 'reb', 'ast', 'pra', 'fg3m', 'fantasy'];
    qp.innerHTML = `<span class="small muted" style="width:100%">Projected tonight (${proj.projMin.toFixed(0)} min). Tap one to pick that stat:</span>` +
      show.map(k => `<button class="chip" data-stat="${k}">${esc(STATS[k].label)} <b>${evaluate(proj, k, 0.5).mu.toFixed(1)}</b></button>`).join('');
  } catch { qp.innerHTML = `<span class="small muted">Couldn't load stats for this player.</span>`; }
  $('#line-input').focus();
}
$('#quick-proj').addEventListener('click', e => {
  const b = e.target.closest('[data-stat]');
  if (!b) return;
  $('#stat-select').value = b.dataset.stat;
  $('#line-input').focus();
});

function addLine(p, stat, line) {
  const lines = getLines();
  const dupe = lines.find(l => l.playerId === p.id && l.stat === stat);
  if (dupe) dupe.line = line;
  else lines.push({ id: crypto.randomUUID?.() || String(Math.random()).slice(2), playerId: p.id, playerName: p.name, teamId: p.teamId, gameId: S.gameByTeam.get(p.teamId)?.id, stat, line, tracked: false });
  setLines(lines);
}

$('#add-btn').addEventListener('click', async () => {
  const p = S.selected;
  const line = parseFloat($('#line-input').value);
  if (!p) return toast('Pick a player from the list first');
  if (!(line >= 0)) return toast('Enter the line from PrizePicks');
  addLine(p, $('#stat-select').value, line);
  $('#line-input').value = '';
  $('#player-input').value = '';
  $('#quick-proj').hidden = true;
  S.selected = null;
  await renderRanked();
  toast('Line added');
});
$('#line-input').addEventListener('keydown', e => { if (e.key === 'Enter') $('#add-btn').click(); });

// Paste parser: "Player Name 24.5 points", "Player - PRA 30.5", "Player, 3PM, 2.5"
const ALIASES = [
  ['pra', ['pts+rebs+asts', 'pts + rebs + asts', 'points rebounds assists', 'p+r+a', 'pra']],
  ['pr', ['pts+rebs', 'pts + rebs', 'points rebounds', 'p+r', 'pr']],
  ['pa', ['pts+asts', 'pts + asts', 'points assists', 'p+a', 'pa']],
  ['ra', ['rebs+asts', 'rebs + asts', 'rebounds assists', 'r+a', 'ra']],
  ['bs', ['blks+stls', 'blks + stls', 'blocks steals', 'stocks', 'b+s']],
  ['fantasy', ['fantasy score', 'fantasy', 'fpts', 'fs']],
  ['fg3m', ['3-pt made', '3pt made', '3-pointers made', '3 pointers made', 'threes', '3pm', '3s']],
  ['fga', ['fg attempted', 'field goals attempted', 'fga']],
  ['ftm', ['free throws made', 'ftm']],
  ['pts', ['points', 'pts', 'pt']],
  ['reb', ['rebounds', 'rebs', 'reb']],
  ['ast', ['assists', 'asts', 'ast']],
  ['stl', ['steals', 'stl']],
  ['blk', ['blocked shots', 'blocks', 'blk']],
  ['to', ['turnovers', 'to']],
];

function parseLine(text) {
  let t = ` ${text.toLowerCase()} `;
  let stat = null;
  outer: for (const [k, al] of ALIASES) {
    for (const a of al) {
      const re = new RegExp(`(^|[^a-z0-9])${a.replace(/[+]/g, '\\+').replace(/ /g, '\\s*')}(?=[^a-z0-9]|$)`);
      if (re.test(t)) { stat = k; t = t.replace(re, '$1 '); break outer; }
    }
  }
  if (!stat) return { err: 'no stat' };
  const num = t.match(/(\d+(?:\.\d+)?)/); // stat text is removed first, so "3PM" can't be read as the line
  if (!num) return { err: 'no line' };
  const words = norm(t.replace(num[1], ' ').replace(/\b(more|less|over|under)\b/g, ' ')).split(' ').filter(w => w.length > 1);
  if (!words.length) return { err: 'no player' };
  let best = null, bestScore = 0;
  for (const p of S.players) {
    const nameWords = norm(p.name).split(' ');
    const hits = words.filter(w => nameWords.includes(w)).length;
    // The last name must match, so "Nikola X" never lands on a different Nikola.
    const lastOk = words.includes(nameWords[nameWords.length - 1]) || words.includes(nameWords[1]);
    const score = lastOk ? hits / Math.max(words.length, nameWords.length) : 0;
    if (score > bestScore) { best = p; bestScore = score; }
  }
  return bestScore >= 0.5 ? { p: best, stat, line: parseFloat(num[1]) } : { err: 'not on slate' };
}

$('#paste-btn').addEventListener('click', async () => {
  const rows = $('#paste-input').value.split('\n').map(s => s.trim()).filter(Boolean);
  let ok = 0; const bad = [];
  for (const r of rows) {
    const x = parseLine(r);
    if (x.p) { addLine(x.p, x.stat, x.line); ok++; } else bad.push({ r, why: x.err });
  }
  const why = { 'no stat': 'no stat found', 'no line': 'no line number', 'no player': 'no player name', 'not on slate': 'player not in tonight\'s games' };
  $('#paste-msg').textContent = `Added ${ok}.` + (bad.length ? ` Skipped: ${bad.slice(0, 3).map(b => `${b.r} (${why[b.why]})`).join('; ')}${bad.length > 3 ? '…' : ''}` : '');
  $('#paste-input').value = bad.map(b => b.r).join('\n');
  if (ok) await renderRanked();
});

$('#clear-btn').addEventListener('click', () => {
  if (!getLines().length) return;
  if (!confirm("Clear all of today's lines?")) return;
  setLines([]); renderRanked(); renderLive();
});

// ---------- projections scan ----------
$('#scan-btn').addEventListener('click', async () => {
  const btn = $('#scan-btn');
  btn.disabled = true;
  const box = $('#scan');
  box.innerHTML = '<div class="progress"><div></div></div>';
  const bar = box.querySelector('.progress div');
  const cand = S.players.filter(p => (S.injuries.get(p.id)?.status || '').toLowerCase() !== 'out');
  let done = 0;
  const rows = await pool(cand, 6, async p => {
    const proj = await projectPlayer(p.id);
    bar.style.width = `${(++done / cand.length) * 100}%`;
    if (!proj.ok || proj.projMin < 16) return null;
    const m = k => evaluate(proj, k, 0.5).mu;
    return { p, proj, pts: m('pts'), reb: m('reb'), ast: m('ast'), pra: m('pra'), fg3m: m('fg3m') };
  });
  const list = rows.filter(Boolean).sort((a, b) => b.pra - a.pra);
  box.innerHTML = list.length ? `<div class="scan-wrap"><table class="scan-table">
    <thead><tr><th>Player</th><th>MIN</th><th>PTS</th><th>REB</th><th>AST</th><th>PRA</th><th>3PM</th></tr></thead>
    <tbody>${list.map(r => `<tr data-id="${r.p.id}"><td>${esc(r.p.name)} <span class="tm">${esc(teamAbbr(r.p.teamId))}${r.proj.flags.length ? ' · ' + esc(r.proj.flags[0]) : ''}</span></td>
      <td>${r.proj.projMin.toFixed(0)}</td><td>${r.pts.toFixed(1)}</td><td>${r.reb.toFixed(1)}</td><td>${r.ast.toFixed(1)}</td><td>${r.pra.toFixed(1)}</td><td>${r.fg3m.toFixed(1)}</td></tr>`).join('')}</tbody>
  </table></div>` : '<div class="empty">No projections available for this slate yet.</div>';
  btn.disabled = false; btn.textContent = 'Refresh';
});
$('#scan').addEventListener('click', e => {
  const tr = e.target.closest('tr[data-id]');
  if (!tr) return;
  window.scrollTo({ top: 0, behavior: 'smooth' });
  choosePlayer(tr.dataset.id);
});

// ---------- live tracking ----------
function elapsedMinutes(period, clock) {
  const [m, s] = String(clock || '0:00').split(':').map(Number);
  const left = (m || 0) + (s || 0) / 60;
  if (period <= 4) return (period - 1) * 12 + (12 - left);
  return 48 + (period - 5) * 5 + (5 - left);
}

// Grade every saved line whose game is final, across all saved days.
async function settleAll() {
  const keys = [];
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k?.startsWith('lines:')) keys.push(k); } } catch { return; }
  for (const k of keys) {
    let lines; try { lines = JSON.parse(localStorage.getItem(k)) || []; } catch { continue; }
    const todo = lines.filter(l => l.pick && !l.result && l.gameId);
    if (!todo.length) continue;
    let changed = false;
    for (const gameId of new Set(todo.map(l => l.gameId))) {
      let box; try { box = await D.liveBox(gameId); } catch { continue; }
      if (box.state !== 'post') continue;
      for (const l of todo.filter(x => x.gameId === gameId)) {
        const st = box.players.get(l.playerId);
        if (!st || st.didNotPlay || !st.min) { l.result = 'dnp'; changed = true; continue; }
        const v = statValue(st, l.stat);
        l.final = v;
        l.result = v === l.line ? 'push' : (v > l.line) === (l.pick === 'more') ? 'hit' : 'miss';
        changed = true;
      }
    }
    if (changed) try { localStorage.setItem(k, JSON.stringify(lines)); } catch {}
  }
}

function recordHTML() {
  const all = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith('lines:')) all.push(...(JSON.parse(localStorage.getItem(k)) || []));
    }
  } catch {}
  const graded = all.filter(l => l.result === 'hit' || l.result === 'miss');
  if (!graded.length) return `<div class="card"><h2>Your record</h2><p class="small muted">Once games finish, every line you added is graded using the side the app favored. After enough picks you'll see whether the percentages hold up.</p></div>`;
  const rate = arr => arr.length ? arr.filter(l => l.result === 'hit').length / arr.length : 0;
  const buckets = [['50-54%', 0, BREAKEVEN.flex], ['54-58%', BREAKEVEN.flex, BREAKEVEN.power2], ['58-65%', BREAKEVEN.power2, 0.65], ['65%+', 0.65, 2]];
  const rows = buckets.map(([label, lo, hi]) => {
    const b = graded.filter(l => l.prob >= lo && l.prob < hi);
    const exp = b.length ? b.reduce((s, l) => s + l.prob, 0) / b.length : 0;
    return b.length ? `<tr><td>${label}</td><td>${b.length}</td><td>${pct(rate(b))}</td><td>${pct(exp)}</td></tr>` : '';
  }).join('');
  const hr = rate(graded);
  return `<div class="card"><h2>Your record</h2>
    <div class="kv">
      <div><span>Graded</span><b>${graded.length}</b></div>
      <div><span>Hit rate</span><b class="${hr >= BREAKEVEN.flex ? 'result hit' : 'result miss'}">${pct(hr)}</b></div>
      <div><span>Flex needs</span><b>${pct(BREAKEVEN.flex)}</b></div>
    </div>
    <table class="scan-table"><thead><tr><th>App said</th><th>Picks</th><th>Hit</th><th>Expected</th></tr></thead><tbody>${rows}</tbody></table>
    <p class="small muted">${graded.length < 100 ? `Small sample: ${graded.length} picks can swing a lot by luck. Judge after a few hundred.` : 'If "Hit" stays close to "Expected", the percentages are well calibrated.'} Pushes and DNPs aren't counted.</p>
  </div>`;
}

async function renderLive() {
  settleAll().then(() => { $('#record').innerHTML = recordHTML(); }).catch(() => {});
  const tracked = getLines().filter(l => l.tracked);
  const box = $('#live');
  clearTimeout(S.liveTimer);
  if (!tracked.length) {
    box.innerHTML = '<div class="empty">Open a pick on the Board and tap “Track live” to follow it during the game.</div>';
    $('#live-updated').textContent = '';
    return;
  }
  if (!box.children.length || box.querySelector('.empty')) box.innerHTML = '<div class="empty"><span class="spinner"></span></div>';
  // Refresh game states.
  try { S.games = await D.scoreboard(S.dateStr); S.games.forEach(g => { S.gameByTeam.set(g.home.id, g); S.gameByTeam.set(g.away.id, g); }); renderGames(); } catch {}
  const rows = await Promise.all(tracked.map(async l => {
    const g = S.gameByTeam.get(l.teamId);
    let ev = null, proj = null;
    try { proj = await projectPlayer(l.playerId); if (proj.ok) ev = evaluate(proj, l.stat, l.line); } catch {}
    if (!g || g.state === 'pre') return { l, g, ev, proj, phase: 'pre' };
    try {
      const box = await D.liveBox(g.id);
      const s = box.players.get(l.playerId);
      return { l, g, ev, proj, box, s, phase: box.state === 'post' ? 'post' : 'in' };
    } catch { return { l, g, ev, proj, phase: 'err' }; }
  }));
  box.innerHTML = rows.map(liveHTML).join('');
  $('#live-updated').textContent = `Updated ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  if (rows.some(r => r.phase === 'in') && $('#view-live').classList.contains('on')) {
    S.liveTimer = setTimeout(renderLive, 30_000);
  }
}

function liveHTML(r) {
  const { l, g, ev, proj, s } = r;
  const side = ev?.pick || 'more';
  const head = `<div class="name">${esc(l.playerName)} <span class="side ${side}">${side.toUpperCase()}</span></div>
    <div class="sub">${esc(STATS[l.stat].label)} ${l.line} · ${esc(g ? `${g.away.abbr} @ ${g.home.abbr}` : '')}</div>`;
  if (r.phase === 'pre' || r.phase === 'err') {
    const when = g ? new Date(g.date).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '';
    return `<div class="pick ${ev ? tier(ev.prob) : ''}"><div class="pick-main" style="grid-template-columns:1fr auto">
      <div>${head}<div class="sub">${r.phase === 'err' ? "Couldn't load live stats" : `Tips off ${when}`}</div></div>
      <div class="prob"><div class="pct">${ev ? pct(ev.prob) : '–'}</div><span class="sub">pregame</span></div></div></div>`;
  }
  const cur = s ? statValue(s, l.stat) : 0;
  if (!s || s.didNotPlay) {
    return `<div class="pick"><div class="pick-main" style="grid-template-columns:1fr auto"><div>${head}<div class="sub">Not playing. PrizePicks usually removes or adjusts the pick.</div></div><div class="prob"><span class="result push">DNP</span></div></div></div>`;
  }
  const fill = Math.min(100, (cur / Math.max(l.line, 0.5)) * 100);
  let right, sub;
  if (r.phase === 'post') {
    const res = cur === l.line ? 'push' : (cur > l.line) === (side === 'more') ? 'hit' : 'miss';
    right = `<span class="result ${res}">${res.toUpperCase()}</span>`;
    sub = `Final: ${Math.round(cur * 10) / 10} in ${s.min} min`;
  } else {
    const lc = ev ? liveChance({
      current: cur, line: l.line, pick: side, rate: ev.rate * ev.envF, projMin: proj.projMin,
      minPlayed: s.min || 0, gameElapsed: elapsedMinutes(r.box.period, r.box.clock), fouls: s.pf || 0,
      continuous: !!STATS[l.stat].continuous, vmr: (ev.sigma * ev.sigma) / ev.mu,
    }) : null;
    right = `<div class="pct">${lc ? pct(lc.p) : '–'}</div><span class="sub">live chance</span>`;
    const foul = (s.pf || 0) >= 4 ? ` · ${s.pf} fouls` : '';
    sub = `${esc(r.box.detail)} · ${s.min || 0} min${foul}`;
  }
  return `<div class="pick ${r.phase === 'post' ? '' : ''}"><div class="pick-main" style="grid-template-columns:1fr auto">
    <div>${head}
      <div class="live-bar"><div style="width:${fill}%"></div></div>
      <div class="sub"><b>${Math.round(cur * 10) / 10}</b> of ${l.line} · ${sub}</div>
    </div><div class="prob">${right}</div></div></div>`;
}

// ---------- news ----------
const TAG_TEXT = {
  restriction: 'Possible minutes limit',
  returning: 'Return in view',
  rest: 'Rest or maintenance mentioned',
  gtd: 'Game-time decision',
  bench: 'Role change: bench',
  start: 'Role change: may start',
};
function statusText(st) {
  const s = (st || '').toLowerCase();
  if (s === 'out') return 'Out';
  if (s === 'doubtful') return 'Doubtful';
  if (s === 'questionable') return 'Questionable';
  if (s === 'day-to-day') return 'Day-to-day';
  return st || 'Listed';
}

function renderNews() {
  if (!S.players.length) { $('#news').innerHTML = '<div class="empty"><span class="spinner"></span></div>'; return; }
  const byTeam = new Map();
  for (const p of S.players) {
    const inj = S.injuries.get(p.id);
    const articles = S.news.filter(a => a.athleteIds.includes(p.id) || norm(a.text).includes(norm(p.name)));
    if (!inj && !articles.length) continue;
    const tags = interpretNotes([inj?.short, ...articles.map(a => a.text)]);
    const parts = [];
    if (inj) parts.push(statusText(inj.status));
    const tl = timeline(inj?.short);
    if (tl) parts.push(tl);
    for (const t of tags) if (TAG_TEXT[t] && !(t === 'gtd' && inj)) parts.push(TAG_TEXT[t]);
    if (!parts.length && articles.length) parts.push('In the news today');
    const impact = (inj?.status || '').toLowerCase() === 'out'
      ? 'Won\'t play. Teammates may see more minutes and shots.'
      : tags.has('restriction') ? 'Minutes may be capped. Lean cautious on More picks.'
      : (inj ? 'Status uncertain. Re-check near tip-off.' : '');
    const src = articles[0]?.link || inj?.link;
    const arr = byTeam.get(p.teamId) || [];
    arr.push({ p, parts, impact, src, out: (inj?.status || '').toLowerCase() === 'out' });
    byTeam.set(p.teamId, arr);
  }
  if (!byTeam.size) { $('#news').innerHTML = '<div class="empty">No injury or role news for this slate.</div>'; return; }
  $('#news').innerHTML = [...byTeam].map(([tid, arr]) => `<div class="news-team">${esc(teamAbbr(tid))} ${esc(oppOf(tid))}</div>` +
    arr.sort((a, b) => b.out - a.out).map(x => `<div class="news-item">
      <div class="top-line"><span>${esc(x.p.name)}</span><span class="flag ${x.out ? 'bad' : ''}">${esc(x.parts[0])}</span></div>
      ${x.parts.length > 1 ? `<div class="small muted">${esc(x.parts.slice(1).join(' · '))}</div>` : ''}
      ${x.impact ? `<div class="small">${esc(x.impact)}</div>` : ''}
      ${x.src ? `<a href="${esc(x.src)}" target="_blank" rel="noopener">Source ↗</a>` : ''}
    </div>`).join('')).join('');
}

// ---------- nav ----------
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('on', v.id === `view-${b.dataset.view}`));
  window.scrollTo(0, 0);
  if (b.dataset.view === 'live') renderLive();
}));
document.querySelectorAll('.day-toggle button').forEach(b => b.addEventListener('click', () => {
  document.querySelectorAll('.day-toggle button').forEach(x => x.classList.toggle('on', x === b));
  S.dayOffset = Number(b.dataset.day);
  projCache.clear(); freedCache.clear();
  $('#scan-btn').textContent = 'Load';
  loadSlate();
}));
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && $('#view-live').classList.contains('on')) renderLive();
});

// ---------- boot ----------
fillStats();
D.pruneCache();
loadSlate();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
