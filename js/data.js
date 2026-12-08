// Free, public ESPN NBA data. No keys, no server. Everything is cached briefly
// so the app stays fast and polite to the source.

const SITE = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const WEB = 'https://site.web.api.espn.com/apis/common/v3/sports/basketball/nba';
const STANDINGS = 'https://site.api.espn.com/apis/v2/sports/basketball/nba/standings';

const mem = new Map();

export function clearCache() {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith('cache:')) localStorage.removeItem(k);
    }
  } catch {}
}
function store(key, value) {
  const raw = JSON.stringify({ t: Date.now(), v: value });
  try { localStorage.setItem('cache:' + key, raw); } catch {
    // Storage full: the cache is disposable, so drop it and try once more.
    clearCache();
    try { localStorage.setItem('cache:' + key, raw); } catch {}
  }
}
function load(key, ttl) {
  try {
    const raw = localStorage.getItem('cache:' + key);
    if (!raw) return undefined;
    const { t, v } = JSON.parse(raw);
    return Date.now() - t < ttl ? v : undefined;
  } catch { return undefined; }
}

async function getJSON(url, ttlMs = 60_000) {
  const hit = mem.get(url);
  if (hit && Date.now() - hit.t < ttlMs) return hit.p;
  const p = fetch(url).then(r => {
    if (!r.ok) throw new Error(`ESPN ${r.status}`);
    return r.json();
  });
  mem.set(url, { t: Date.now(), p });
  p.catch(() => mem.delete(url));
  return p;
}

// Keeps only the small parsed result on the device (never ESPN's full raw response).
async function cached(key, ttlMs, fn) {
  const hit = mem.get('c:' + key);
  if (hit && Date.now() - hit.t < ttlMs) return hit.p;
  const saved = load(key, ttlMs);
  if (saved !== undefined) return saved;
  const p = fn().then(v => { store(key, v); return v; });
  mem.set('c:' + key, { t: Date.now(), p });
  p.catch(() => mem.delete('c:' + key));
  return p;
}

// Trim persisted cache so localStorage never fills up.
export function pruneCache(maxAgeMs = 36 * 3600_000) {
  try {
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith('cache:')) continue;
      const { t } = JSON.parse(localStorage.getItem(k));
      if (Date.now() - t > maxAgeMs) localStorage.removeItem(k);
    }
  } catch {}
}

export const ymd = d => `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;

function team(c) {
  return {
    id: c.team.id,
    abbr: c.team.abbreviation,
    name: c.team.shortDisplayName || c.team.displayName,
    logo: c.team.logo,
    score: c.score != null ? Number(c.score) : null,
  };
}

export async function scoreboard(dateStr) {
  const j = await getJSON(`${SITE}/scoreboard?dates=${dateStr}`, 30_000);
  return (j.events || []).map(e => {
    const c = e.competitions[0];
    const home = team(c.competitors.find(x => x.homeAway === 'home'));
    const away = team(c.competitors.find(x => x.homeAway === 'away'));
    const odds = (c.odds || [])[0];
    let homeSpread = null;
    if (odds && typeof odds.spread === 'number') {
      // ESPN's spread is from the favorite's side; convert to the home side.
      const homeFav = odds.homeTeamOdds?.favorite;
      homeSpread = homeFav ? -Math.abs(odds.spread) : Math.abs(odds.spread);
      if (odds.spread === 0) homeSpread = 0;
    }
    return {
      id: e.id,
      date: e.date,
      state: e.status.type.state, // pre | in | post
      detail: e.status.type.shortDetail,
      period: e.status.period,
      clock: e.status.displayClock,
      home, away,
      total: odds && typeof odds.overUnder === 'number' ? odds.overUnder : null,
      homeSpread,
    };
  });
}

export function roster(teamId) {
  return cached(`roster:${teamId}`, 6 * 3600_000, async () => {
  const j = await getJSON(`${SITE}/teams/${teamId}/roster`, 6 * 3600_000);
  return (j.athletes || []).map(a => ({
    id: a.id,
    name: a.displayName,
    pos: a.position?.abbreviation || '',
    headshot: a.headshot?.href || '',
    teamId,
  }));
  });
}

const idFromHref = href => (href || '').match(/\/id\/(\d+)/)?.[1];

export async function injuries() {
  const j = await getJSON(`${SITE}/injuries`, 10 * 60_000);
  const map = new Map();
  for (const t of j.injuries || []) {
    for (const i of t.injuries || []) {
      const id = i.athlete?.id || idFromHref(i.athlete?.links?.[0]?.href);
      if (!id) continue;
      map.set(String(id), {
        status: i.status,
        short: i.shortComment || '',
        long: i.longComment || '',
        date: i.date,
        team: t.displayName,
        link: i.athlete?.links?.[0]?.href,
      });
    }
  }
  return map;
}

export function standings() {
  return cached('standings', 6 * 3600_000, async () => {
  const j = await getJSON(STANDINGS, 6 * 3600_000);
  const byTeam = {};
  let pf = 0, n = 0;
  for (const conf of j.children || []) {
    for (const e of conf.standings.entries) {
      const s = Object.fromEntries(e.stats.map(x => [x.name, x.value]));
      byTeam[e.team.id] = { ppg: s.avgPointsFor, papg: s.avgPointsAgainst, gp: (s.wins || 0) + (s.losses || 0) };
      if (s.avgPointsFor) { pf += s.avgPointsFor; n++; }
    }
  }
  return { byTeam, leaguePPG: n ? pf / n : 114 };
  });
}

function num(v) {
  if (v == null || v === '' || v === '--') return 0;
  return Number(String(v).split('-')[0]) || 0;
}
function attempts(v) {
  const parts = String(v || '').split('-');
  return parts.length > 1 ? Number(parts[1]) || 0 : 0;
}

// Regular-season game log, oldest first.
export function gamelog(athleteId) {
  return cached(`log:${athleteId}`, 3 * 3600_000, async () => {
  const j = await getJSON(`${WEB}/athletes/${athleteId}/gamelog`, 3 * 3600_000);
  const names = j.names || [];
  const idx = k => names.indexOf(k);
  const out = [];
  for (const st of j.seasonTypes || []) {
    if (!/regular season/i.test(st.displayName || '')) continue;
    for (const cat of st.categories || []) {
      for (const g of cat.events || []) {
        const ev = j.events?.[g.eventId];
        if (!ev) continue;
        const s = g.stats;
        const fg3 = s[idx('threePointFieldGoalsMade-threePointFieldGoalsAttempted')];
        const fg = s[idx('fieldGoalsMade-fieldGoalsAttempted')];
        const ft = s[idx('freeThrowsMade-freeThrowsAttempted')];
        out.push({
          eventId: g.eventId,
          date: ev.gameDate,
          oppId: ev.opponent?.id,
          oppAbbr: ev.opponent?.abbreviation,
          min: num(s[idx('minutes')]),
          pts: num(s[idx('points')]),
          reb: num(s[idx('totalRebounds')]),
          ast: num(s[idx('assists')]),
          stl: num(s[idx('steals')]),
          blk: num(s[idx('blocks')]),
          to: num(s[idx('turnovers')]),
          pf: num(s[idx('fouls')]),
          fg3m: num(fg3), fg3a: attempts(fg3), fgm: num(fg), fga: attempts(fg), ftm: num(ft), fta: attempts(ft),
        });
      }
    }
  }
  out.sort((a, b) => new Date(a.date) - new Date(b.date));
  // Dedupe in case ESPN repeats a game across month groupings.
  return out.filter((g, i) => i === 0 || g.eventId !== out[i - 1].eventId)
    .map(({ oppId, ...g }) => g); // keep the cached copy small
  });
}

// Dates of the team's completed games, so we can tell how many games a player missed.
export function teamGameDates(teamId) {
  return cached(`sched:${teamId}`, 3 * 3600_000, async () => {
  const j = await getJSON(`${SITE}/teams/${teamId}/schedule`, 3 * 3600_000);
  return (j.events || [])
    .filter(e => e.competitions?.[0]?.status?.type?.state === 'post')
    .map(e => e.date)
    .sort();
  });
}

const BOX_KEYS = {
  minutes: 'min', points: 'pts', rebounds: 'reb', assists: 'ast', steals: 'stl',
  blocks: 'blk', turnovers: 'to', fouls: 'pf',
};

export async function liveBox(eventId) {
  const j = await getJSON(`${SITE}/summary?event=${eventId}`, 20_000);
  const comp = j.header?.competitions?.[0];
  const players = new Map();
  for (const t of j.boxscore?.players || []) {
    for (const st of t.statistics || []) {
      const keys = st.keys || [];
      for (const a of st.athletes || []) {
        const row = { didNotPlay: !!a.didNotPlay, active: a.active };
        keys.forEach((k, i) => {
          const v = a.stats?.[i];
          if (BOX_KEYS[k]) row[BOX_KEYS[k]] = num(v);
          if (k === 'fieldGoalsMade-fieldGoalsAttempted') { row.fgm = num(v); row.fga = attempts(v); }
          if (k === 'threePointFieldGoalsMade-threePointFieldGoalsAttempted') row.fg3m = num(v);
          if (k === 'freeThrowsMade-freeThrowsAttempted') { row.ftm = num(v); row.fta = attempts(v); }
        });
        players.set(String(a.athlete.id), row);
      }
    }
  }
  return {
    state: comp?.status?.type?.state,
    detail: comp?.status?.type?.shortDetail,
    period: comp?.status?.period || 0,
    clock: comp?.status?.displayClock || '12:00',
    players,
  };
}

export async function news() {
  const j = await getJSON(`${SITE}/news?limit=50`, 10 * 60_000);
  return (j.articles || []).map(a => ({
    headline: a.headline,
    published: a.published,
    link: a.links?.web?.href,
    athleteIds: (a.categories || []).filter(c => c.type === 'athlete' && c.athleteId).map(c => String(c.athleteId)),
    text: `${a.headline || ''} ${a.description || ''}`,
  }));
}

// Sportsbook (DraftKings via ESPN) player-prop lines for a game. Free and public.
// Each two-way market comes as a pair of prices at the same line; the first is the over.
const CORE = 'https://sports.core.api.espn.com/v2/sports/basketball/leagues/nba';
const PROP_TYPES = {
  'Total Points': 'pts',
  'Total Rebounds': 'reb',
  'Total Assists': 'ast',
  'Total Points, Rebounds, and Assists': 'pra',
  'Total Points and Rebounds': 'pr',
  'Total Points and Assists': 'pa',
  'Total Assists and Rebounds': 'ra',
  'Total 3-Point Field Goals': 'fg3m',
  'Total Steals': 'stl',
  'Total Blocks': 'blk',
  'Total Turnovers': 'to',
};

export async function propLines(eventId) {
  const base = `${CORE}/events/${eventId}/competitions/${eventId}/odds/100/propBets?lang=en&region=us&limit=1000`;
  let first;
  try { first = await getJSON(base, 5 * 60_000); } catch { return []; }
  const pages = [first];
  for (let p = 2; p <= (first.pageCount || 1); p++) {
    try { pages.push(await getJSON(`${base}&page=${p}`, 5 * 60_000)); } catch {}
  }
  const groups = new Map();
  for (const it of pages.flatMap(p => p.items || [])) {
    const stat = PROP_TYPES[it.type?.name];
    const athleteId = it.athlete?.$ref?.match(/athletes\/(\d+)/)?.[1];
    const line = it.current?.target?.value;
    const american = Number(it.odds?.american?.value);
    if (!stat || !athleteId || line == null || !Number.isFinite(american)) continue;
    const k = `${athleteId}|${stat}|${line}`;
    if (!groups.has(k)) groups.set(k, { athleteId, stat, line, prices: [] });
    groups.get(k).prices.push(american);
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.prices.length !== 2) continue;
    out.push({ athleteId: g.athleteId, stat: g.stat, line: g.line, over: g.prices[0], under: g.prices[1], eventId });
  }
  return out;
}

// PrizePicks NBA board, refreshed every ~10 minutes by a GitHub Actions job and served
// next to the app (PrizePicks' feed can't be read from a web page directly).
export async function prizePicksBoard() {
  try {
    const r = await fetch(`data/prizepicks-nba.json?t=${Math.floor(Date.now() / 60_000)}`, { cache: 'no-store' });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
