import * as D from './data.js';
import {
  STATS, project, evaluate, liveChance, interpretNotes, statValue, timeline,
  devigPower, marketAtLine, blend, bestEntry, diversify, entryEV, BREAKEVENS, BEST_BREAKEVEN, PAYOUTS,
} from './model.js';

const SHORT = { pts: 'PTS', reb: 'REB', ast: 'AST', pra: 'PRA', pr: 'PTS+REB', pa: 'PTS+AST', ra: 'REB+AST', fg3m: '3PM', stl: 'STL', blk: 'BLK', to: 'TO', fantasy: 'FANTASY', bs: 'BLK+STL', fga: 'FGA', ftm: 'FTM' };
const CHIPS = [['all', 'All'], ['pts', 'Points'], ['reb', 'Rebounds'], ['ast', 'Assists'], ['pra', 'PRA'], ['fg3m', '3PM'], ['pr', 'Pts+Reb'], ['pa', 'Pts+Ast'], ['ra', 'Reb+Ast']];
const MANUAL_STATS = ['pts', 'reb', 'ast', 'pra', 'fg3m', 'pr', 'pa', 'ra', 'stl', 'blk', 'to', 'fantasy'];

const S = {
  dayOffset: 0, dateStr: '',
  games: [], gameByTeam: new Map(), gameById: new Map(),
  players: [], playerById: new Map(),
  injuries: new Map(), standings: null, news: [],
  items: [], // board: one per player+stat with a sportsbook line
  proj: new Map(), // playerId -> projection
  filter: 'all', gameSel: null, query: '', showAll: false,
  sheet: null, liveTimer: null, propsAt: 0,
};

// ---------- helpers ----------
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pct = p => `${Math.round(p * 100)}%`;
const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
const fmtLine = l => (Number.isInteger(l) ? `${l}` : l.toFixed(1));
const timeOf = iso => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const americanProb = a => (a < 0 ? -a / (-a + 100) : 100 / (a + 100));

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => t.classList.remove('on'), 2200);
}
function progress(frac) {
  const p = $('#progress');
  p.classList.toggle('on', frac < 1);
  p.firstElementChild.style.width = `${Math.round(frac * 100)}%`;
}

function ring(p, side, big = false, label = '') {
  const c = side === 'less' ? 'var(--less)' : 'var(--more)';
  const size = big ? 112 : 46, r = big ? 46 : 18;
  return `<div class="ring ${big ? 'big' : ''}" style="--p:0;--c:${c}" data-p="${p.toFixed(3)}">
    <svg viewBox="0 0 ${size} ${size}"><circle class="bg" cx="${size / 2}" cy="${size / 2}" r="${r}"/><circle class="fg" cx="${size / 2}" cy="${size / 2}" r="${r}"/></svg>
    <div><b>${Math.round(p * 100)}${big ? '%' : ''}</b>${label ? `<small>${label}</small>` : ''}</div></div>`;
}
// Animate rings from 0 to their value once they're on screen.
function animateRings(root) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    root.querySelectorAll('.ring[data-p]').forEach(r => r.style.setProperty('--p', r.dataset.p));
  }));
}

// ---------- device storage ----------
const store = {
  get(k, d) { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } },
  set(k, v) {
    const raw = JSON.stringify(v);
    try { localStorage.setItem(k, raw); } catch {
      D.clearCache(); // saved picks matter more than cached stats
      try { localStorage.setItem(k, raw); } catch { toast("Couldn't save on this device"); }
    }
  },
};
const kSlip = () => `slip:${S.dateStr}`;
const kOverride = () => `pp:${S.dateStr}`;
const kRecs = () => `recs:${S.dateStr}`;
const getSlip = () => store.get(kSlip(), []);
const setSlip = v => { store.set(kSlip(), v); updateBadge(); };
const overrides = () => store.get(kOverride(), {});
// Which sides PrizePicks offers for a line. Goblin/demon (alternate) lines are More-only, and so are
// most 0.5 lines, so 0.5 defaults to More-only. The user can correct any line in its detail panel.
const kSides = () => `sides:${S.dateStr}`;
const sideRules = () => store.get(kSides(), {});
const sideKey = it => `${it.playerId}|${it.stat}|${it.line}`;
function allowedSides(it) {
  if (it.ppSides) return it.ppSides; // straight from PrizePicks
  const set = sideRules()[sideKey(it)];
  if (set) return set;
  return it.line === 0.5 ? 'more' : 'both';
}

// ---------- loading ----------
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) { const k = i++; try { out[k] = await fn(items[k], k); } catch { out[k] = null; } }
  }));
  return out;
}

async function loadSlate() {
  const d = new Date(); d.setDate(d.getDate() + S.dayOffset);
  const forced = new URLSearchParams(location.search).get('date');
  S.dateStr = /^\d{8}$/.test(forced || '') && S.dayOffset === 0 ? forced : D.ymd(d);
  S.items = []; S.proj = new Map(); S.gameSel = null; S.showAll = false;
  freedCache.clear();
  $('#games').innerHTML = '';
  $('#hero').innerHTML = '';
  $('#game-note').innerHTML = '';
  $('#list').innerHTML = '<div class="skel"></div>'.repeat(6);
  progress(0.05);
  try {
    const [games, inj, st] = await Promise.all([D.scoreboard(S.dateStr), D.injuries().catch(() => new Map()), D.standings().catch(() => null)]);
    S.games = games; S.injuries = inj; S.standings = st;
  } catch {
    progress(1);
    $('#list').innerHTML = `<div class="empty"><b>Can't reach the data</b>Check your connection and try again.</div>`;
    return;
  }
  S.gameByTeam.clear(); S.gameById.clear();
  for (const g of S.games) { S.gameByTeam.set(g.home.id, g); S.gameByTeam.set(g.away.id, g); S.gameById.set(g.id, g); }
  renderGames();
  if (!S.games.length) {
    progress(1);
    $('#list').innerHTML = `<div class="empty"><b>No games</b>There are no NBA games on this day.</div>`;
    return;
  }
  const rosters = await pool([...S.gameByTeam.keys()], 6, id => D.roster(id));
  S.players = rosters.flat().filter(Boolean);
  S.playerById = new Map(S.players.map(p => [p.id, p]));
  D.news().then(n => { S.news = n; }).catch(() => {});
  progress(0.2);
  updateBadge();
  await loadProps();
}

// PrizePicks team codes that differ from ESPN's.
const PP_TEAM = { GSW: 'GS', NOP: 'NO', NYK: 'NY', SAS: 'SA', UTA: 'UTAH', WAS: 'WSH', PHO: 'PHX' };
const PP_FRESH_MS = 3 * 3600_000;

async function loadProps() {
  const pre = S.games.filter(g => g.state === 'pre');
  const [bookLines, board] = await Promise.all([
    pool(pre, 4, g => D.propLines(g.id)).then(x => x.flat().filter(Boolean)),
    D.prizePicksBoard(),
  ]);
  S.propsAt = Date.now();
  // Every sportsbook line, by player+stat. Used to price PrizePicks lines (shifted to PrizePicks' number).
  S.book = new Map();
  for (const l of bookLines) {
    const k = `${l.athleteId}|${l.stat}`;
    if (!S.book.has(k)) S.book.set(k, []);
    S.book.get(k).push(l);
  }
  const fresh = board && board.projections?.length && Date.now() - Date.parse(board.updated) < PP_FRESH_MS;
  S.source = fresh ? 'prizepicks' : 'book';
  S.ppUpdated = board?.updated || null;
  S.items = fresh ? itemsFromPrizePicks(board.projections) : itemsFromBook(bookLines);
  S.items.forEach(computeItem);
  renderPicks();
  // Then layer in the stats model, player by player.
  const ids = [...new Set(S.items.map(i => i.playerId))];
  let done = 0, pending = false;
  await pool(ids, 6, async id => {
    try { await projectPlayer(id); } catch {}
    done++;
    progress(0.2 + 0.8 * (done / ids.length));
    S.items.filter(i => i.playerId === id).forEach(computeItem);
    if (!pending) { pending = true; setTimeout(() => { pending = false; renderPicks(true); }, 500); }
  });
  progress(1);
  renderPicks(true);
  snapshotRecs();
}

function itemsFromPrizePicks(projections) {
  const byName = new Map();
  for (const p of S.players) byName.set(`${norm(p.name)}|${teamAbbr(p.teamId)}`, p);
  const byNameOnly = new Map(S.players.map(p => [norm(p.name), p]));
  const items = [];
  for (const x of projections) {
    if (!STATS[x.stat] || x.line == null) continue;
    const team = PP_TEAM[x.team] || x.team;
    const p = byName.get(`${norm(x.player)}|${team}`) || byNameOnly.get(norm(x.player));
    if (!p) continue;
    const g = S.gameByTeam.get(p.teamId);
    if (!g || g.state !== 'pre') continue;
    items.push({
      key: `${p.id}|${x.stat}|${x.type}|${x.line}`, playerId: p.id, name: p.name, teamId: p.teamId, gameId: g.id,
      stat: x.stat, line: x.line, bookLine: x.line, pp: true, ppType: x.type, ppSides: x.sides,
    });
  }
  return items;
}

// Fallback when PrizePicks data isn't available: near-even sportsbook lines, which usually match
// PrizePicks' standard board. Lopsided lines (like 0.5 blocks at -300) aren't on it, so they're skipped.
function itemsFromBook(lines) {
  const byKey = new Map();
  for (const l of lines) {
    const p = S.playerById.get(l.athleteId);
    if (!p) continue;
    const fair = devigPower(l.over, l.under);
    if (fair == null || fair < 0.36 || fair > 0.64) continue;
    const it = { key: `${l.athleteId}|${l.stat}`, playerId: l.athleteId, name: p.name, teamId: p.teamId, gameId: l.eventId, stat: l.stat, bookLine: l.line, over: l.over, under: l.under };
    const cur = byKey.get(it.key);
    const balance = x => Math.abs(americanProb(x.over) - americanProb(x.under));
    if (!cur || balance(it) < balance(cur)) byKey.set(it.key, it);
  }
  return [...byKey.values()];
}

// ---------- analysis ----------
function envFor(teamId) {
  const g = S.gameByTeam.get(teamId);
  if (!g) return {};
  const home = g.home.id === teamId;
  const oppId = home ? g.away.id : g.home.id;
  const st = S.standings?.byTeam || {};
  const env = { teamPPG: st[teamId]?.ppg, oppPAPG: st[oppId]?.papg, leaguePPG: S.standings?.leaguePPG, absSpread: g.homeSpread != null ? Math.abs(g.homeSpread) : 0 };
  if (g.total && g.homeSpread != null) env.impliedTeamPts = g.total / 2 - (home ? g.homeSpread : -g.homeSpread) / 2;
  return env;
}
function newsFor(playerId) {
  const p = S.playerById.get(playerId);
  return S.news.filter(a => a.athleteIds.includes(playerId) || (p && norm(a.text).includes(norm(p.name)))).map(a => a.text);
}

// Teammates newly OUT (they played in one of the team's last 2 games).
const freedCache = new Map();
async function freedFor(teamId, playerId) {
  const k = `${S.dateStr}:${teamId}`;
  if (!freedCache.has(k)) {
    freedCache.set(k, (async () => {
      const g = S.gameByTeam.get(teamId);
      const teamDates = await D.teamGameDates(teamId).catch(() => []);
      const recentTeam = teamDates.filter(d => Date.parse(d) < Date.parse(g.date)).slice(-2);
      const outs = S.players.filter(p => p.teamId === teamId && (S.injuries.get(p.id)?.status || '').toLowerCase() === 'out');
      const res = await pool(outs, 4, async p => {
        const played = (await D.gamelog(p.id)).filter(x => x.min > 0);
        const last = played[played.length - 1];
        if (!last || !recentTeam.some(d => Math.abs(Date.parse(d) - Date.parse(last.date)) < 36 * 3600_000)) return null;
        const m = played.slice(-5).reduce((s, x) => s + x.min, 0) / Math.min(5, played.length);
        return m >= 15 ? { id: p.id, name: p.name, pos: p.pos, min: m, playedIds: new Set(played.map(x => x.eventId)), first: Date.parse(played[0].date) } : null;
      });
      return res.filter(Boolean);
    })());
  }
  return (await freedCache.get(k)).filter(x => x.id !== playerId);
}

async function projectPlayer(playerId) {
  if (S.proj.has(playerId)) return S.proj.get(playerId);
  const pl = S.playerById.get(playerId);
  const g = S.gameByTeam.get(pl.teamId);
  const [log, teamDates, freed] = await Promise.all([
    D.gamelog(playerId),
    D.teamGameDates(pl.teamId).catch(() => []),
    freedFor(pl.teamId, playerId).catch(() => []),
  ]);
  let without = null;
  if (freed.length) {
    // Past games (after each teammate first appeared, so trades don't count) where they sat.
    const satOut = (t, gm) => Date.parse(gm.date) > t.first && !t.playedIds.has(gm.eventId);
    let group = freed;
    let ids = log.filter(gm => group.every(t => satOut(t, gm))).map(gm => gm.eventId);
    if (ids.length < 3 && freed.length > 1) {
      group = [freed.reduce((a, b) => (b.min > a.min ? b : a))];
      ids = log.filter(gm => satOut(group[0], gm)).map(gm => gm.eventId);
    }
    const posLetter = x => (x || '').replace(/^[PS]/, '').charAt(0);
    const same = freed.filter(t => posLetter(t.pos) && posLetter(t.pos) === posLetter(pl.pos)).reduce((s, x) => s + x.min, 0);
    without = { names: group.map(t => t.name), minutes: freed.reduce((s, x) => s + x.min, 0), sameMinutes: same, eventIds: new Set(ids) };
  }
  const proj = project({
    log, gameDate: g.date, injury: S.injuries.get(playerId), newsTexts: newsFor(playerId),
    env: envFor(pl.teamId), without, teamGameDates: teamDates,
  });
  S.proj.set(playerId, proj);
  return proj;
}

// The core calculation for one pick: fair sportsbook probability + stats model, blended.
function computeItem(it) {
  if (it.pp) {
    // Price PrizePicks' exact line from the closest sportsbook line for the same player and stat.
    const book = S.book?.get(`${it.playerId}|${it.stat}`) || [];
    const near = book.reduce((a, b) => (!a || Math.abs(b.line - it.line) < Math.abs(a.line - it.line) ? b : a), null);
    if (near && Math.abs(near.line - it.line) <= Math.max(3, it.line * 0.25)) { it.bookLine = near.line; it.over = near.over; it.under = near.under; }
    else { it.bookLine = it.line; it.over = null; it.under = null; }
  }
  const line = it.manual || it.pp ? it.line : (overrides()[it.key] ?? it.bookLine);
  it.line = line;
  const proj = S.proj.get(it.playerId);
  it.out = !!proj?.out;
  const cont = !!STATS[it.stat].continuous;
  let ev = null, pModel = null;
  if (proj?.ok) {
    ev = evaluate(proj, it.stat, line);
    pModel = ev.over / Math.max(1e-9, ev.over + ev.under); // ties are voided on PrizePicks
  }
  let pMarket = null;
  if (it.over != null) {
    const fair = devigPower(it.over, it.under);
    if (Math.abs(line - it.bookLine) < 1e-9) pMarket = fair;
    else {
      const base = proj?.ok ? evaluate(proj, it.stat, it.bookLine) : { mu: it.bookLine, sigma: Math.max(1, Math.sqrt(it.bookLine) * 1.4) };
      pMarket = marketAtLine(it.bookLine, fair, line, base, cont);
    }
  }
  let pOver = null;
  if (pMarket != null && pModel != null) pOver = blend(pMarket, pModel);
  else if (pMarket != null) pOver = pMarket;
  else if (pModel != null) pOver = blend(null, pModel);
  it.pMarket = pMarket; it.pModel = pModel; it.ev = ev; it.proj = proj;
  if (pOver == null) { it.prob = null; return it; }
  it.sides = allowedSides(it);
  if (it.sides === 'more') { it.pick = 'more'; it.prob = pOver; }
  else { it.pick = pOver >= 0.5 ? 'more' : 'less'; it.prob = Math.max(pOver, 1 - pOver); }
  it.edge = it.prob - BEST_BREAKEVEN;
  return it;
}

// Save the app's top calls for games that haven't started, so the Record tab can grade them.
function snapshotRecs() {
  const recs = store.get(kRecs(), []);
  const keep = recs.filter(r => S.gameById.get(r.gameId)?.state !== 'pre');
  const fresh = S.items
    .filter(i => i.prob != null && i.edge > 0 && !i.out && i.pMarket != null && isStandard(i) && S.gameById.get(i.gameId)?.state === 'pre')
    .sort((a, b) => b.prob - a.prob).slice(0, 15)
    .map(i => ({ key: i.key, playerId: i.playerId, name: i.name, gameId: i.gameId, stat: i.stat, line: i.line, pick: i.pick, prob: i.prob }));
  store.set(kRecs(), [...keep, ...fresh.filter(f => !keep.some(k => k.key === f.key))]);
}

const isStandard = i => !i.pp || i.ppType === 'standard';
const TYPE_LABEL = { goblin: 'Goblin', demon: 'Demon' };

// ---------- picks screen ----------
const teamAbbr = id => { const g = S.gameByTeam.get(id); return g ? (g.home.id === id ? g.home.abbr : g.away.abbr) : ''; };
const oppOf = id => { const g = S.gameByTeam.get(id); return g ? (g.home.id === id ? `vs ${g.away.abbr}` : `@ ${g.home.abbr}`) : ''; };

function renderGames() {
  $('#games').innerHTML = S.games.map(g => {
    const t = g.state === 'pre' ? timeOf(g.date) : esc(g.detail);
    const score = side => (g.state === 'pre' ? '' : ` ${side.score ?? ''}`);
    return `<button class="game ${g.state === 'in' ? 'live' : ''} ${S.gameSel === g.id ? 'sel' : ''}" data-game="${g.id}">
      <div><b>${esc(g.away.abbr)}</b>${score(g.away)} <span class="muted">@</span> <b>${esc(g.home.abbr)}</b>${score(g.home)}</div>
      <div class="t">${t}</div></button>`;
  }).join('');
}
$('#games').addEventListener('click', e => {
  const b = e.target.closest('[data-game]');
  if (!b) return;
  S.gameSel = S.gameSel === b.dataset.game ? null : b.dataset.game;
  renderGames();
  renderPicks();
});

function renderChips() {
  const alt = S.source === 'prizepicks' ? `<button class="chip ${S.showAlt ? 'on' : ''}" data-alt="1">Goblins &amp; demons</button>` : '';
  $('#chips').innerHTML = CHIPS.map(([k, l]) => `<button class="chip ${S.filter === k ? 'on' : ''}" data-f="${k}">${l}</button>`).join('') + alt;
}
$('#chips').addEventListener('click', e => {
  if (e.target.closest('[data-alt]')) { S.showAlt = !S.showAlt; S.showAll = false; renderPicks(); return; }
  const b = e.target.closest('[data-f]');
  if (!b) return;
  S.filter = b.dataset.f; S.showAll = false;
  renderPicks();
});
$('#search').addEventListener('input', e => { S.query = e.target.value; S.showAll = false; renderPicks(); });

function statusWord(st) {
  const s = (st || '').toLowerCase();
  return s === 'out' ? 'Out' : s === 'doubtful' ? 'Doubtful' : s === 'questionable' ? 'Questionable' : s === 'day-to-day' ? 'Day-to-day' : st;
}

// Injury notes for the selected game, written in our own words.
function renderSource() {
  const el = $('#source-note');
  if (!S.items.length && !S.ppUpdated) { el.innerHTML = ''; return; }
  if (S.source === 'prizepicks') {
    const mins = Math.max(0, Math.round((Date.now() - Date.parse(S.ppUpdated)) / 60_000));
    el.innerHTML = `<span class="dot-live"></span>PrizePicks lines · updated ${mins < 1 ? 'just now' : `${mins} min ago`}`;
  } else {
    el.innerHTML = `PrizePicks lines unavailable right now · showing sportsbook lines`;
  }
}

function renderGameNote() {
  const g = S.gameById.get(S.gameSel);
  if (!g) { $('#game-note').innerHTML = ''; return; }
  const rows = [];
  for (const t of [g.away, g.home]) {
    for (const p of S.players.filter(x => x.teamId === t.id)) {
      const inj = S.injuries.get(p.id);
      if (!inj) continue;
      const tags = interpretNotes([inj.short]);
      const extra = timeline(inj.short) || (tags.has('restriction') ? 'Possible minutes limit' : tags.has('returning') ? 'Return expected soon' : '');
      rows.push(`<div class="inj"><span>${esc(t.abbr)} · ${esc(p.name)}</span><span><span class="${inj.status.toLowerCase() === 'out' ? 'out' : ''}">${esc(statusWord(inj.status))}</span>${extra ? ` · ${esc(extra)}` : ''}</span></div>`);
    }
  }
  const odds = g.total ? ` · Total ${g.total}${g.homeSpread != null ? `, ${g.home.abbr} ${g.homeSpread > 0 ? '+' : ''}${g.homeSpread}` : ''}` : '';
  $('#game-note').innerHTML = `<div class="note-card"><h3>${esc(g.away.abbr)} @ ${esc(g.home.abbr)}${esc(odds)}</h3>${rows.join('') || '<div class="muted">No injuries listed.</div>'}</div>`;
}

function visibleItems() {
  const q = norm(S.query);
  return S.items
    .filter(i => i.prob != null && !i.out)
    .filter(i => !i.pp || (S.showAlt ? i.ppType !== 'standard' : i.ppType === 'standard'))
    .filter(i => S.filter === 'all' || i.stat === S.filter)
    .filter(i => !S.gameSel || i.gameId === S.gameSel)
    .filter(i => !q || norm(i.name).includes(q))
    // Picks priced by a sportsbook come first; stats-only estimates are less reliable.
    .sort((a, b) => (b.pMarket != null) - (a.pMarket != null) || b.prob - a.prob);
}

function renderHero() {
  const candidates = S.items.filter(i => i.prob != null && !i.out && i.edge > 0 && i.pMarket != null && isStandard(i) && S.gameById.get(i.gameId)?.state === 'pre');
  const best = bestEntry(candidates);
  if (!best || best.ev <= 1) {
    $('#hero').innerHTML = S.items.length ? `<div class="hero"><div class="eyebrow">Best entry</div><div class="headline"><h2>Nothing clears break-even yet</h2></div><div class="muted small">No combination of tonight's picks has a positive expected return right now. Lines move during the day, so check back.</div></div>` : '';
    return;
  }
  // A lower-variance option: the best Flex entry, since Power pays nothing if one pick misses.
  let safer = null;
  if (best.kind === 'power') {
    const chosen = diversify(candidates);
    for (const b of BREAKEVENS.filter(x => x.kind === 'flex' && x.n <= chosen.length)) {
      const ev = entryEV(chosen.slice(0, b.n).map(l => l.prob), b.pays);
      if (ev > 1 && (!safer || ev > safer.ev)) safer = { ...b, ev };
    }
  }
  const sig = `${best.label}|${best.legs.map(l => l.key + l.pick).join()}|${Math.round(best.ev * 100)}`;
  if ($('#hero').dataset.sig === sig) return;
  $('#hero').dataset.sig = sig;
  $('#hero').innerHTML = `<div class="hero">
    <div class="eyebrow">Best entry tonight · estimate</div>
    <div class="headline"><h2>${esc(best.label)}</h2><div class="ev">+${Math.round((best.ev - 1) * 100)}%<small>exp. return</small></div></div>
    ${best.legs.map(l => `<div class="leg" data-key="${l.key}"><span class="side ${l.pick}">${l.pick === 'more' ? 'MORE' : 'LESS'}</span><span class="nm">${esc(l.name)} <span>${fmtLine(l.line)} ${SHORT[l.stat]}</span></span><span class="pc">${pct(l.prob)}</span></div>`).join('')}
    ${safer ? `<div class="muted small" style="margin-top:8px">Lower risk: play the top ${safer.n} as a ${esc(safer.label)} (+${Math.round((safer.ev - 1) * 100)}%). Flex still pays when one pick misses.</div>` : ''}
    <button class="cta" id="add-best" data-keys="${best.legs.map(l => l.key).join(',')}">Add all ${best.legs.length} to slip</button>
  </div>`;
}
$('#hero').addEventListener('click', e => {
  const add = e.target.closest('#add-best');
  if (add) {
    const slip = getSlip();
    let n = 0;
    for (const k of add.dataset.keys.split(',')) {
      const it = S.items.find(i => i.key === k);
      if (it && !slip.some(s => s.key === k)) { slip.push(slipEntry(it)); n++; }
    }
    setSlip(slip);
    toast(n ? `Added ${n} to your slip` : 'Already on your slip');
    return;
  }
  const leg = e.target.closest('[data-key]');
  if (leg) openPick(leg.dataset.key);
});

function rowHTML(i, idx) {
  const p = S.playerById.get(i.playerId);
  const inj = S.injuries.get(i.playerId);
  const flags = i.proj?.flags || [];
  const tag = inj ? `<span class="tag ${/doubt/i.test(inj.status) ? 'bad' : ''}">${esc(statusWord(inj.status))}</span>`
    : flags.includes('RETURNING') || flags.includes('RAMPING') ? '<span class="tag">Returning</span>'
    : flags.includes('MIN LIMIT') ? '<span class="tag">Min limit</span>'
    : flags.includes('TEAMMATE OUT') ? '<span class="tag">Teammate out</span>' : '';
  const changed = !i.pp && Math.abs(i.line - i.bookLine) > 1e-9 ? ' ✎' : '';
  const kind = (TYPE_LABEL[i.ppType] ? ` · ${TYPE_LABEL[i.ppType]}` : '') + (i.pMarket == null ? ' · Stats only' : '');
  return `<button class="row ${i.edge < 0 && isStandard(i) ? 'below' : ''}" style="--i:${Math.min(idx, 14)}" data-key="${i.key}">
    <img class="av" src="${esc(p?.headshot || '')}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
    <div class="who"><div class="nm">${esc(i.name)}${tag}</div><div class="ln"><b>${fmtLine(i.line)}${changed}</b> ${SHORT[i.stat]}${kind}${i.sides === 'more' ? ' · More only' : ''} · ${esc(teamAbbr(i.teamId))} ${esc(oppOf(i.teamId))}</div></div>
    <div class="prob"><span class="side ${i.pick}">${i.pick === 'more' ? 'MORE' : 'LESS'}</span>${ring(i.prob, i.pick)}</div>
  </button>`;
}

let lastListSig = '';
function renderPicks(quiet = false) {
  renderChips();
  renderSource();
  renderGameNote();
  renderHero();
  const list = $('#list');
  if (!S.items.length) {
    lastListSig = '';
    const noneYet = S.games.some(g => g.state === 'pre');
    list.innerHTML = noneYet
      ? `<div class="empty"><b>Lines aren't posted yet</b>Sportsbooks usually post player props on game day. You can still search a player above and price your own line.</div>`
      : `<div class="empty"><b>Tonight's games have started</b>Follow your picks in the Slip tab.</div>`;
    renderSearchExtras(list);
    return;
  }
  const items = visibleItems();
  const shown = S.showAll ? items : items.slice(0, 40);
  const sig = `${S.filter}|${S.gameSel}|${S.query}|` + shown.map(i => `${i.key}:${i.pick}:${Math.round(i.prob * 100)}:${i.line}`).join('|');
  if (quiet && sig === lastListSig) return;
  lastListSig = sig;
  list.innerHTML = shown.map(rowHTML).join('') +
    (items.length > shown.length ? `<button class="cta ghost" id="more-btn">Show all ${items.length}</button>` : '') +
    (!items.length ? `<div class="empty"><b>No matches</b>Try another stat or player.</div>` : '');
  renderSearchExtras(list);
  animateRings(list);
}

// Players matching the search with no sportsbook line can still be priced against your own line.
function renderSearchExtras(list) {
  const q = norm(S.query);
  if (q.length < 2) return;
  const onBoard = new Set(S.items.map(i => i.playerId));
  const extra = S.players.filter(p => !onBoard.has(p.id) && norm(p.name).includes(q)).slice(0, 6);
  if (!extra.length) return;
  list.insertAdjacentHTML('beforeend', `<div class="section-t">No sportsbook line</div>` + extra.map((p, i) => `
    <button class="row" style="--i:${i}" data-player="${p.id}">
      <img class="av" src="${esc(p.headshot)}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">
      <div class="who"><div class="nm">${esc(p.name)}</div><div class="ln">${esc(teamAbbr(p.teamId))} ${esc(oppOf(p.teamId))} · Enter your PrizePicks line</div></div>
      <div class="prob"><span class="muted" style="font-size:22px">›</span></div></button>`).join(''));
}

$('#list').addEventListener('click', e => {
  if (e.target.closest('#more-btn')) { S.showAll = true; renderPicks(); return; }
  const r = e.target.closest('[data-key]');
  if (r) return openPick(r.dataset.key);
  const m = e.target.closest('[data-player]');
  if (m) openManual(m.dataset.player);
});

// ---------- detail sheet ----------
function openSheet(html) {
  $('#sheet-body').innerHTML = html;
  $('#scrim').hidden = false;
  $('#sheet').scrollTop = 0;
  requestAnimationFrame(() => { $('#scrim').classList.add('on'); $('#sheet').classList.add('on'); });
  $('#sheet').setAttribute('aria-hidden', 'false');
  animateRings($('#sheet'));
}
function closeSheet() {
  $('#scrim').classList.remove('on');
  $('#sheet').classList.remove('on');
  $('#sheet').setAttribute('aria-hidden', 'true');
  setTimeout(() => { if (!$('#sheet').classList.contains('on')) $('#scrim').hidden = true; }, 320);
  S.sheet = null;
}
$('#scrim').addEventListener('click', closeSheet);
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });

// Swipe the sheet down to close it.
(() => {
  const sh = $('#sheet');
  let y0 = null, dy = 0;
  sh.addEventListener('touchstart', e => { if (sh.scrollTop <= 0) { y0 = e.touches[0].clientY; dy = 0; } }, { passive: true });
  sh.addEventListener('touchmove', e => {
    if (y0 == null) return;
    dy = Math.max(0, e.touches[0].clientY - y0);
    if (dy > 0) { sh.style.transition = 'none'; sh.style.transform = `translateY(${dy}px)`; }
  }, { passive: true });
  sh.addEventListener('touchend', () => {
    if (y0 == null) return;
    sh.style.transition = ''; sh.style.transform = '';
    if (dy > 110) closeSheet();
    y0 = null;
  });
})();

function slipEntry(i) {
  return { key: i.key, playerId: i.playerId, name: i.name, teamId: i.teamId, gameId: i.gameId, stat: i.stat, line: i.line, pick: i.pick, prob: i.prob };
}

function barsHTML(i) {
  const games = (i.proj?.played || []).slice(-10);
  if (!games.length) return '';
  const vals = games.map(g => ({ v: statValue(g, i.stat), opp: g.oppAbbr }));
  const max = Math.max(i.line * 1.35, ...vals.map(x => x.v), 1);
  const hits = vals.filter(x => x.v > i.line).length;
  return `<div class="section-t">Last ${vals.length} games · over ${fmtLine(i.line)} in ${hits}</div>
    <div class="bars">${vals.map((x, k) => `<div class="b ${x.v > i.line ? 'hit' : ''}" style="--i:${k};height:${Math.max(3, (x.v / max) * 100)}%"><span>${Math.round(x.v * 10) / 10}</span><i>${esc(x.opp || '')}</i></div>`).join('')}
    <div class="ln" style="bottom:${(i.line / max) * 100}%"></div></div>`;
}

function whyList(i) {
  const notes = [];
  if (i.pMarket != null) {
    const at = Math.abs(i.line - i.bookLine) < 1e-9 ? `at ${fmtLine(i.bookLine)}` : `at ${fmtLine(i.bookLine)}, shifted to ${i.pp ? "PrizePicks'" : 'your'} line of ${fmtLine(i.line)}`;
    notes.push(`Sportsbook price ${at}: ${pct(i.pick === 'more' ? i.pMarket : 1 - i.pMarket)} ${i.pick === 'more' ? 'More' : 'Less'} once the book's cut is removed.`);
  }
  if (i.pMarket == null && i.pp) notes.push('No sportsbook line close to this number, so this uses the stats model alone (less reliable).');
  if (i.ev) notes.push(`Stats model projects ${i.ev.mu.toFixed(1)} ${SHORT[i.stat]} in about ${i.proj.projMin.toFixed(0)} minutes.`);
  if (i.proj?.ok) notes.push(...i.proj.notes, ...(i.ev?.luckNotes || []));
  if (i.ev) {
    const e = i.ev.envF;
    notes.push(e > 1.02 ? 'Good scoring spot: the team is expected to score above its average tonight.' : e < 0.98 ? 'Tougher spot: the team is expected to score below its average tonight.' : 'Neutral scoring environment.');
  }
  if (!i.proj) notes.push('Stats model still loading.');
  else if (!i.proj.ok) notes.push(i.proj.reason);
  return notes;
}

function clearsText(prob) {
  const ok = BREAKEVENS.filter(b => prob >= b.be);
  if (!ok.length) return `Just below every break-even (${(prob * 100).toFixed(1)}% vs ${(BEST_BREAKEVEN * 100).toFixed(1)}% for the easiest, ${BREAKEVENS[0].label})`;
  if (ok.length === BREAKEVENS.length) return 'Clears every entry type';
  return `Clears ${ok.length} of ${BREAKEVENS.length} entry types, including ${ok[0].label}`;
}

const statPicker = stat => `<div class="stat-pick">${MANUAL_STATS.map(k => `<button class="chip ${k === stat ? 'on' : ''}" data-mstat="${k}">${esc(SHORT[k])}</button>`).join('')}</div>`;

function pickSheetHTML(i) {
  const p = S.playerById.get(i.playerId);
  const onSlip = getSlip().some(s => s.key === i.key);
  const g = S.gameById.get(i.gameId);
  const lineNote = i.manual ? 'Your PrizePicks line'
    : Math.abs(i.line - i.bookLine) < 1e-9 ? 'Sportsbook line · use − / + to match PrizePicks'
    : `Your line · sportsbook has ${fmtLine(i.bookLine)}`;
  return `<div class="sheet-head">
      <img class="av" src="${esc(p?.headshot || '')}" alt="" onerror="this.style.visibility='hidden'">
      <div style="flex:1;min-width:0"><h2>${esc(i.name)}</h2><div class="sub">${esc(teamAbbr(i.teamId))} ${esc(oppOf(i.teamId))}${g ? ` · ${g.state === 'pre' ? timeOf(g.date) : esc(g.detail)}` : ''}</div></div>
      <button class="icon-btn close" aria-label="Close" style="font-style:normal;font-family:inherit">✕</button>
    </div>
    ${i.manual ? statPicker(i.stat) : ''}
    ${i.prob != null ? `<div class="verdict">
      ${ring(i.prob, i.pick, true, 'to hit')}
      <div class="txt"><div class="big-side ${i.pick}">${i.pick === 'more' ? 'More' : 'Less'} ${fmtLine(i.line)}</div>
      <div style="font-weight:600">${esc(STATS[i.stat].label)}</div>
      <div class="edge">${isStandard(i) ? clearsText(i.prob) : 'Payout differs from standard'}</div></div>
    </div>` : `<div class="verdict"><div class="txt muted">Not enough data to price this line.</div></div>`}
    ${i.pp ? `<div class="pp-line"><div><b>${fmtLine(i.line)}</b> <span>${esc(STATS[i.stat].label)}</span></div><span class="pp-badge ${i.ppType}">PrizePicks ${TYPE_LABEL[i.ppType] || 'standard'} · ${i.sides === 'more' ? 'More only' : 'More or Less'}</span></div>
    ${!isStandard(i) ? `<div class="note-card" style="margin-top:10px">${i.ppType === 'goblin' ? 'Goblin lines are easier to hit and pay less than standard.' : 'Demon lines are harder to hit and pay more than standard.'} The break-evens in this app are for standard lines only, so check the payout PrizePicks shows before adding this.</div>` : ''}` : `
    <div class="stepper">
      <button data-step="-0.5" aria-label="Lower line">−</button>
      <div class="mid"><b>${fmtLine(i.line)}</b><span>${lineNote}</span></div>
      <button data-step="0.5" aria-label="Raise line">+</button>
    </div>
    <div class="sides-row"><span>On PrizePicks you can pick</span>
      <div class="seg mini"><button data-sides="both" class="${i.sides !== 'more' ? 'on' : ''}">More or Less</button><button data-sides="more" class="${i.sides === 'more' ? 'on' : ''}">More only</button></div></div>`}
    ${i.sides === 'more' && i.prob != null && i.prob < 0.5 ? `<div class="note-card" style="margin-top:10px">Only More is offered here, and the numbers lean Less (${pct(1 - i.prob)}). Skip this one.</div>` : ''}
    <div class="breakdown">
      <div><span>Sportsbook</span><b>${i.pMarket != null ? pct(i.pick === 'less' ? 1 - i.pMarket : i.pMarket) : '–'}</b></div>
      <div><span>Stats model</span><b>${i.pModel != null ? pct(i.pick === 'less' ? 1 - i.pModel : i.pModel) : '–'}</b></div>
      <div><span>Projection</span><b>${i.ev ? i.ev.mu.toFixed(1) : '–'}</b></div>
    </div>
    ${barsHTML(i)}
    <div class="section-t">Why</div>
    <ul class="why">${whyList(i).map(n => `<li>${esc(n)}</li>`).join('')}</ul>
    ${i.prob != null ? `<button class="cta ${onSlip ? 'ghost' : ''}" id="slip-toggle">${onSlip ? 'Remove from slip' : 'Add to slip'}</button>` : ''}`;
}

function openPick(key) {
  const i = S.items.find(x => x.key === key);
  if (!i) return;
  S.sheet = i;
  openSheet(pickSheetHTML(i));
}

// Price a player with no sportsbook line against the user's own PrizePicks line.
async function openManual(playerId, stat = 'pts', line = null) {
  const p = S.playerById.get(playerId);
  let proj;
  try { proj = await projectPlayer(playerId); } catch {}
  if (line == null) {
    line = proj?.ok ? Math.max(0.5, Math.floor(evaluate(proj, stat, 0.5).mu) + 0.5) : 10.5;
  }
  const item = computeItem({ key: `${playerId}|${stat}|m`, playerId, name: p.name, teamId: p.teamId, gameId: S.gameByTeam.get(p.teamId)?.id, stat, line, bookLine: line, manual: true, over: null, under: null });
  S.sheet = item;
  if ($('#sheet').classList.contains('on')) { $('#sheet-body').innerHTML = pickSheetHTML(item); animateRings($('#sheet')); }
  else openSheet(pickSheetHTML(item));
}

$('#sheet').addEventListener('click', e => {
  if (e.target.closest('.close')) return closeSheet();
  const i = S.sheet;
  if (!i) return;
  const ms = e.target.closest('[data-mstat]');
  if (ms) return openManual(i.playerId, ms.dataset.mstat);
  const step = e.target.closest('[data-step]');
  if (step) {
    const nl = Math.max(0.5, i.line + Number(step.dataset.step));
    if (i.manual) { i.line = nl; }
    else {
      const ov = overrides();
      if (Math.abs(nl - i.bookLine) < 1e-9) delete ov[i.key]; else ov[i.key] = nl;
      store.set(kOverride(), ov);
    }
    computeItem(i);
    $('#sheet-body').innerHTML = pickSheetHTML(i);
    $('#sheet').querySelectorAll('.ring[data-p]').forEach(r => r.style.setProperty('--p', r.dataset.p));
    if (!i.manual) renderPicks(true);
    return;
  }
  const sd = e.target.closest('[data-sides]');
  if (sd) {
    const rules = sideRules();
    const def = i.line === 0.5 ? 'more' : 'both';
    if (sd.dataset.sides === def) delete rules[sideKey(i)]; else rules[sideKey(i)] = sd.dataset.sides;
    store.set(kSides(), rules);
    computeItem(i);
    $('#sheet-body').innerHTML = pickSheetHTML(i);
    $('#sheet').querySelectorAll('.ring[data-p]').forEach(r => r.style.setProperty('--p', r.dataset.p));
    if (!i.manual) renderPicks(true);
    toast(sd.dataset.sides === 'more' ? 'Marked More only' : 'Marked More or Less');
    return;
  }
  if (e.target.closest('#slip-toggle')) {
    let slip = getSlip();
    if (slip.some(s => s.key === i.key)) { slip = slip.filter(s => s.key !== i.key); toast('Removed from slip'); }
    else { slip.push(slipEntry(i)); toast('Added to slip'); }
    setSlip(slip);
    closeSheet();
  }
});

$('#info-btn').addEventListener('click', () => { S.sheet = null; openSheet($('#info-tpl').innerHTML); });

// ---------- slip (live tracking) ----------
function updateBadge() {
  const n = getSlip().length;
  const b = $('#slip-count');
  b.hidden = !n;
  b.textContent = n;
}

function elapsedMinutes(period, clock) {
  const [m, s] = String(clock || '0:00').split(':').map(Number);
  const left = (m || 0) + (s || 0) / 60;
  return period <= 4 ? (period - 1) * 12 + (12 - left) : 48 + (period - 5) * 5 + (5 - left);
}

async function renderSlip() {
  clearTimeout(S.liveTimer);
  const slip = getSlip();
  const box = $('#slip');
  if (!slip.length) {
    $('#slip-summary').innerHTML = '';
    box.innerHTML = `<div class="empty"><b>Your slip is empty</b>Add picks from the Picks tab. They're tracked live here during games.</div>`;
    return;
  }
  // The best way to play exactly these picks.
  const probs = slip.map(s => s.prob || 0.5);
  let best = null;
  for (const kind of ['power', 'flex']) {
    const pays = PAYOUTS[kind][probs.length];
    if (!pays) continue;
    const ev = entryEV(probs, pays);
    if (!best || ev > best.ev) best = { kind, ev };
  }
  $('#slip-summary').innerHTML = best ? `<div class="hero"><div class="eyebrow">Your ${slip.length} picks</div>
    <div class="headline"><h2>Play as ${slip.length}-pick ${best.kind === 'power' ? 'Power' : 'Flex'}</h2>
    <div class="ev" style="color:${best.ev >= 1 ? 'var(--more)' : 'var(--less)'}">${best.ev >= 1 ? '+' : ''}${Math.round((best.ev - 1) * 100)}%<small>exp. return</small></div></div>
    <div class="muted small">Based on pregame probabilities and standard payouts.</div></div>`
    : `<div class="hero"><div class="eyebrow">Your ${slip.length} picks</div><div class="muted small">PrizePicks entries take 2 to 6 picks.</div></div>`;

  if (!box.querySelector('.slip-row')) box.innerHTML = '<div class="skel"></div>'.repeat(Math.min(slip.length, 4));
  try {
    S.games = await D.scoreboard(S.dateStr);
    S.games.forEach(g => { S.gameByTeam.set(g.home.id, g); S.gameByTeam.set(g.away.id, g); S.gameById.set(g.id, g); });
    renderGames();
  } catch {}
  const rows = await Promise.all(slip.map(async s => {
    const g = S.gameById.get(s.gameId);
    if (!g || g.state === 'pre') return { s, g, phase: 'pre' };
    try {
      const b = await D.liveBox(g.id);
      return { s, g, b, st: b.players.get(s.playerId), phase: b.state === 'post' ? 'post' : 'in' };
    } catch { return { s, g, phase: 'err' }; }
  }));
  box.innerHTML = rows.map(slipRowHTML).join('');
  animateRings(box);
  if (rows.some(r => r.phase === 'in') && $('#view-slip').classList.contains('on')) S.liveTimer = setTimeout(renderSlip, 30_000);
}

function slipRowHTML(r, idx) {
  const { s, g, st } = r;
  const p = S.playerById.get(s.playerId);
  const head = `<div class="slip-top"><img class="av" src="${esc(p?.headshot || '')}" alt="" onerror="this.style.visibility='hidden'">
    <div class="who"><div class="nm">${esc(s.name)}</div><div class="ln"><span class="side ${s.pick}">${s.pick === 'more' ? 'MORE' : 'LESS'}</span> <b>${fmtLine(s.line)}</b> ${SHORT[s.stat]}</div></div>`;
  const rm = `<button class="x" data-rm="${s.key}" aria-label="Remove">✕</button>`;
  if (r.phase === 'pre' && s.pick === 'less' && allowedSides(s) === 'more') {
    return `<div class="slip-row" style="--i:${idx}">${head}<div class="prob">${ring(s.prob || 0.5, s.pick)}${rm}</div></div>
      <div class="slip-meta" style="margin-top:8px;color:var(--warn)"><span>PrizePicks only offers More on this line. Remove it, or mark the line "More or Less" in Picks if you can pick Less.</span></div></div>`;
  }
  if (r.phase !== 'in' && r.phase !== 'post') {
    return `<div class="slip-row" style="--i:${idx}">${head}<div class="prob">${ring(s.prob || 0.5, s.pick)}${rm}</div></div>
      <div class="slip-meta" style="margin-top:8px"><span>${r.phase === 'err' ? "Couldn't load live stats" : g ? `Tips off ${timeOf(g.date)}` : ''}</span><span>pregame</span></div></div>`;
  }
  if (!st || st.didNotPlay) {
    return `<div class="slip-row" style="--i:${idx}">${head}<div class="prob"><span class="result dnp">DNP</span>${rm}</div></div>
      <div class="slip-meta" style="margin-top:8px"><span>Not playing. PrizePicks usually removes the pick and drops the entry one level.</span></div></div>`;
  }
  const cur = statValue(st, s.stat);
  const fill = Math.min(100, (cur / Math.max(s.line, 0.5)) * 100);
  let right, meta;
  if (r.phase === 'post') {
    const res = cur === s.line ? 'push' : (cur > s.line) === (s.pick === 'more') ? 'hit' : 'miss';
    right = `<span class="result ${res}">${res.toUpperCase()}</span>`;
    meta = `<span>Final · ${st.min} min</span><span>${Math.round(cur * 10) / 10} ${SHORT[s.stat]}</span>`;
  } else {
    const proj = S.proj.get(s.playerId);
    const ev = proj?.ok ? evaluate(proj, s.stat, s.line) : null;
    const lc = ev ? liveChance({
      current: cur, line: s.line, pick: s.pick, rate: ev.rate * ev.envF, projMin: proj.projMin,
      minPlayed: st.min || 0, gameElapsed: elapsedMinutes(r.b.period, r.b.clock), fouls: st.pf || 0,
      continuous: !!STATS[s.stat].continuous, vmr: (ev.sigma * ev.sigma) / ev.mu,
    }) : null;
    right = lc ? ring(lc.p, s.pick) : '';
    meta = `<span>${esc(r.b.detail)} · ${st.min || 0} min${(st.pf || 0) >= 4 ? ` · ${st.pf} fouls` : ''}</span><span><b style="color:var(--text)">${Math.round(cur * 10) / 10}</b> / ${fmtLine(s.line)}</span>`;
  }
  return `<div class="slip-row" style="--i:${idx}">${head}<div class="prob">${right}${rm}</div></div>
    <div class="meter ${cur > s.line ? 'hit' : ''}"><div style="width:${fill}%"></div></div>
    <div class="slip-meta">${meta}</div></div>`;
}
$('#slip').addEventListener('click', e => {
  const b = e.target.closest('[data-rm]');
  if (!b) return;
  setSlip(getSlip().filter(s => s.key !== b.dataset.rm));
  renderSlip();
});

// ---------- record ----------
async function settleAll() {
  const keys = [];
  try { for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (/^(slip|recs):/.test(k || '')) keys.push(k); } } catch { return; }
  for (const k of keys) {
    const list = store.get(k, []);
    const todo = list.filter(l => l.pick && !l.result && l.gameId);
    if (!todo.length) continue;
    let changed = false;
    for (const gameId of new Set(todo.map(l => l.gameId))) {
      let b; try { b = await D.liveBox(gameId); } catch { continue; }
      if (b.state !== 'post') continue;
      for (const l of todo.filter(x => x.gameId === gameId)) {
        const st = b.players.get(l.playerId);
        if (!st || st.didNotPlay || !st.min) { l.result = 'dnp'; changed = true; continue; }
        const v = statValue(st, l.stat);
        l.final = v;
        l.result = v === l.line ? 'push' : (v > l.line) === (l.pick === 'more') ? 'hit' : 'miss';
        changed = true;
      }
    }
    if (changed) store.set(k, list);
  }
}

let recordWhich = 'recs';
function renderRecord() {
  const all = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith(`${recordWhich}:`)) all.push(...store.get(k, []));
    }
  } catch {}
  const graded = all.filter(l => l.result === 'hit' || l.result === 'miss');
  const seg = `<div class="seg"><button data-w="recs" class="${recordWhich === 'recs' ? 'on' : ''}">App's top picks</button><button data-w="slip" class="${recordWhich === 'slip' ? 'on' : ''}">My slip</button></div>`;
  if (!graded.length) {
    $('#record').innerHTML = seg + `<div class="empty"><b>No graded picks yet</b>${recordWhich === 'recs' ? "Each day the app saves its top picks before tip-off and grades them after the games." : 'Picks on your slip are graded after their games end.'} Over time this shows whether the percentages hold up.</div>`;
    return;
  }
  const hr = graded.filter(l => l.result === 'hit').length / graded.length;
  const buckets = [['Under 57%', 0.5, 0.57], ['57–60%', 0.57, 0.6], ['60–65%', 0.6, 0.65], ['65%+', 0.65, 2]];
  const rows = buckets.map(([label, lo, hi]) => {
    const b = graded.filter(l => l.prob >= lo && l.prob < hi);
    if (!b.length) return '';
    const r = b.filter(l => l.result === 'hit').length / b.length;
    const exp = b.reduce((s, l) => s + l.prob, 0) / b.length;
    return `<div class="r"><span>${label}</span><span>${b.length}</span><span style="display:flex;align-items:center;gap:8px"><span class="track" style="flex:1"><div style="width:${r * 100}%"></div><i style="left:${exp * 100}%"></i></span>${pct(r)}</span></div>`;
  }).join('');
  $('#record').innerHTML = seg + `
    <div class="stats3">
      <div><span>Graded</span><b>${graded.length}</b></div>
      <div><span>Hit rate</span><b style="color:${hr >= BEST_BREAKEVEN ? 'var(--more)' : 'var(--less)'}">${pct(hr)}</b></div>
      <div><span>Needed</span><b>${pct(BEST_BREAKEVEN)}</b></div>
    </div>
    <div class="calib"><div class="r"><span>App said</span><span>Picks</span><span>Actual (marker = expected)</span></div>${rows}</div>
    <p class="muted small" style="margin-top:12px">${graded.length < 100 ? `${graded.length} picks is a small sample, and luck dominates it. Judge after a few hundred.` : 'If the actual hit rate stays near the marker, the percentages are well calibrated.'} Ties and DNPs aren't counted.</p>`;
}
$('#record').addEventListener('click', e => {
  const b = e.target.closest('[data-w]');
  if (b) { recordWhich = b.dataset.w; renderRecord(); }
});

// ---------- navigation ----------
const TITLES = { slip: 'Slip', record: 'Record' };
document.querySelectorAll('.tabs button').forEach(b => b.addEventListener('click', () => {
  const v = b.dataset.view;
  document.querySelectorAll('.tabs button').forEach(x => x.classList.toggle('on', x === b));
  document.querySelectorAll('.view').forEach(x => x.classList.toggle('on', x.id === `view-${v}`));
  $('#screen-title').textContent = v === 'picks' ? (S.dayOffset ? 'Tomorrow' : 'Tonight') : TITLES[v];
  $('#day-btn').style.visibility = v === 'picks' ? '' : 'hidden';
  window.scrollTo({ top: 0 });
  if (v === 'slip') renderSlip();
  if (v === 'record') { renderRecord(); settleAll().then(renderRecord); }
}));
$('#day-btn').addEventListener('click', () => {
  S.dayOffset = S.dayOffset ? 0 : 1;
  $('#day-label').textContent = S.dayOffset ? 'Tomorrow' : 'Today';
  $('#screen-title').textContent = S.dayOffset ? 'Tomorrow' : 'Tonight';
  loadSlate();
});
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  if ($('#view-slip').classList.contains('on')) renderSlip();
  else if (S.games.length && Date.now() - S.propsAt > 5 * 60_000) loadProps(); // lines move during the day
});

// ---------- boot ----------
try { Object.keys(localStorage).filter(k => k.startsWith('lines:')).forEach(k => localStorage.removeItem(k)); } catch {}
D.pruneCache();
renderChips();
loadSlate();
settleAll().catch(() => {});
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
