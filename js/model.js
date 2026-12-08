// The probability engine. Pure functions, no network, so it can be tested on its own.
//
// Steps for each line:
//   1. Project minutes (recent role, injuries, minutes restrictions, back-to-backs, blowout risk,
//      teammates newly ruled out).
//   2. Project per-minute production (recent form blended with season), adjusted for the game
//      environment (Vegas implied team total, or opponent defense when no odds exist).
//   3. Build a distribution around that projection from the player's own game-to-game variance.
//   4. P(More) / P(Less) against the line, lightly blended with the player's actual hit rate.

export const STATS = {
  pts: { label: 'Points', parts: { pts: 1 }, env: 0.8 },
  reb: { label: 'Rebounds', parts: { reb: 1 }, env: 0.4 },
  ast: { label: 'Assists', parts: { ast: 1 }, env: 0.5 },
  pra: { label: 'Pts+Rebs+Asts', parts: { pts: 1, reb: 1, ast: 1 }, env: 0.7 },
  pr: { label: 'Pts+Rebs', parts: { pts: 1, reb: 1 }, env: 0.7 },
  pa: { label: 'Pts+Asts', parts: { pts: 1, ast: 1 }, env: 0.75 },
  ra: { label: 'Rebs+Asts', parts: { reb: 1, ast: 1 }, env: 0.45 },
  fg3m: { label: '3-PT Made', parts: { fg3m: 1 }, env: 0.6 },
  fantasy: { label: 'Fantasy Score', parts: { pts: 1, reb: 1.2, ast: 1.5, stl: 3, blk: 3, to: -1 }, env: 0.7, continuous: true },
  bs: { label: 'Blks+Stls', parts: { blk: 1, stl: 1 }, env: 0.3 },
  stl: { label: 'Steals', parts: { stl: 1 }, env: 0.3 },
  blk: { label: 'Blocked Shots', parts: { blk: 1 }, env: 0.3 },
  to: { label: 'Turnovers', parts: { to: 1 }, env: 0.4 },
  fga: { label: 'FG Attempted', parts: { fga: 1 }, env: 0.5 },
  ftm: { label: 'Free Throws Made', parts: { ftm: 1 }, env: 0.6 },
};

// Typical standard PrizePicks per-pick break-even rates. Payouts change: these are guides.
export const BREAKEVEN = {
  flex: 0.543, // 5-6 pick Flex
  power2: 0.577, // 2-pick Power (3x)
};

export const statValue = (g, key) => {
  let v = 0;
  for (const [k, w] of Object.entries(STATS[key].parts)) v += (g[k] || 0) * w;
  return v;
};

const mean = a => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
const sd = a => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const median = a => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const h = s.length >> 1;
  return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2;
};
const DAY = 86400_000;
const daysBetween = (a, b) => Math.round((new Date(b) - new Date(a)) / DAY);

// ---- Distributions -------------------------------------------------------

function normCdf(x) {
  // Abramowitz-Stegun approximation.
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989423 * Math.exp(-x * x / 2);
  const p = d * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return x > 0 ? 1 - p : p;
}

function lgamma(z) {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let x = z, y = z, tmp = x + 5.5;
  tmp -= (x + 0.5) * Math.log(tmp);
  let ser = 1.000000000190015;
  for (const ci of c) ser += ci / ++y;
  return -tmp + Math.log(2.5066282746310005 * ser / x);
}

// P(X = k) for a count with given mean and variance (negative binomial when overdispersed).
function countPmf(k, mu, v) {
  if (mu <= 0) return k === 0 ? 1 : 0;
  if (v <= mu * 1.02) return Math.exp(k * Math.log(mu) - mu - lgamma(k + 1));
  const r = mu * mu / (v - mu);
  const p = r / (r + mu);
  return Math.exp(lgamma(k + r) - lgamma(r) - lgamma(k + 1) + r * Math.log(p) + k * Math.log(1 - p));
}

// Returns { over, under, push } probabilities for a line.
export function lineProbs(line, mu, sigma, continuous = false) {
  if (continuous) {
    const over = 1 - normCdf((line - mu) / sigma);
    return { over, under: 1 - over, push: 0 };
  }
  const integerLine = Math.abs(line - Math.round(line)) < 1e-9;
  const overFrom = Math.floor(line) + 1; // smallest count that goes over
  if (mu < 18) {
    const v = Math.max(sigma * sigma, mu);
    let below = 0;
    for (let k = 0; k < overFrom; k++) below += countPmf(k, mu, v);
    const push = integerLine ? countPmf(Math.round(line), mu, v) : 0;
    const over = Math.max(0, 1 - below);
    return { over, under: Math.max(0, below - push), push };
  }
  const over = 1 - normCdf((overFrom - 0.5 - mu) / sigma);
  const push = integerLine ? normCdf((line + 0.5 - mu) / sigma) - normCdf((line - 0.5 - mu) / sigma) : 0;
  return { over, under: Math.max(0, 1 - over - push), push };
}

// ---- News interpretation -------------------------------------------------
// Turns injury notes and headlines into our own short tags. Never reproduces the text.

const RX = {
  restriction: /minutes? (restriction|limit|cap)|limited minutes|on a minutes|ramp(ing)? up|managed minutes|monitor(ed)? minutes/i,
  returning: /\b((expected|set|cleared|slated|poised|on track) to (return|play|make)|will (return|play|be available)|back in the lineup|has been activated|returned to (action|practice))\b/i,
  rest: /\b(rest(ing|ed)?\b(?! of)|load management|maintenance day)/i,
  gtd: /game-?time decision|\bquestionable\b|day-to-day/i,
  out: /\b(ruled out|will (not play|miss)|won't play|sidelined|out for)\b/i,
  bench: /\b(move(d)? to the bench|come off the bench|bench role|out of the starting)\b/i,
  start: /\b(will start|expected to start|in the starting lineup|move(d)? into the starting|start in place of)\b/i,
};

// "re-evaluated in approximately seven to 10 days" -> "Timeline: re-check in about 1-2 weeks"
const WORDNUM = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, twelve: 12 };
export function timeline(text) {
  if (/out for the (season|year)|season-ending/i.test(text || '')) return 'Out for the season';
  const m = (text || '').match(/(?:re-?evaluated|out|sidelined|miss)[^.]*?(\w+)(?:\s*(?:to|-)\s*(\w+))?\s+(days?|weeks?|months?)/i);
  if (!m) return '';
  const n = s => WORDNUM[s?.toLowerCase()] ?? (Number(s) || null);
  const a = n(m[1]), b = n(m[2]);
  if (!a) return '';
  const unit = m[3].toLowerCase().replace(/s$/, '');
  let lo = a, hi = b || a, u = unit;
  if (unit === 'day' && hi >= 7) { lo = Math.max(1, Math.round(lo / 7)); hi = Math.max(1, Math.round(hi / 7)); u = 'week'; }
  const range = lo === hi ? `${lo}` : `${lo}-${hi}`;
  const plural = hi > 1 ? 's' : '';
  return `Timeline: about ${range} ${u}${plural}${/re-?evaluat/i.test(m[0]) ? ' until re-check' : ''}`;
}

export function interpretNotes(texts) {
  const t = texts.filter(Boolean).join(' ');
  const tags = new Set();
  if (RX.restriction.test(t)) tags.add('restriction');
  if (RX.returning.test(t)) tags.add('returning');
  if (RX.rest.test(t)) tags.add('rest');
  if (RX.gtd.test(t)) tags.add('gtd');
  if (RX.out.test(t)) tags.add('out-mention');
  if (RX.bench.test(t)) tags.add('bench');
  if (RX.start.test(t)) tags.add('start');
  return tags;
}

// ---- Projection ----------------------------------------------------------

/**
 * @param {object} p
 *  log: game log (oldest first), gameDate: ISO date of tonight's game,
 *  injury: {status, short, long} | undefined, newsTexts: string[],
 *  env: { impliedTeamPts, teamPPG, oppPAPG, leaguePPG, absSpread },
 *  without: { names, minutes, eventIds } for teammates newly ruled out. eventIds are past games
 *           (this season) where those teammates sat, used for with/without splits.
 */
export function project({ log, gameDate, injury, newsTexts = [], env = {}, without = null, teamGameDates = [] }) {
  const notes = [];
  const flags = [];
  const played = log.filter(g => g.min > 0 && Date.parse(g.date) < Date.parse(gameDate) - 3600_000);
  if (played.length < 3) {
    return { ok: false, reason: 'Not enough games played this season to project.', notes, flags };
  }

  const status = (injury?.status || '').toLowerCase();
  const tags = interpretNotes([injury?.short, injury?.long, ...newsTexts]);
  if (status === 'out') {
    return { ok: false, out: true, reason: 'Listed OUT on the injury report.', notes, flags: ['OUT'] };
  }

  // -- Minutes --
  const last15 = played.slice(-15);
  const medMin = median(last15.map(g => g.min));
  const rotation = medMin >= 18; // fringe players' short games are normal, not injury exits
  const isShort = g => rotation && g.min < medMin * 0.5; // early injury exit or garbage-time cameo
  const clean = played.filter(g => !isShort(g));
  const recent = clean.slice(-10);
  const w = recent.map((_, i) => i + 1);
  const wavg = recent.reduce((s, g, i) => s + g.min * w[i], 0) / w.reduce((s, x) => s + x, 0);
  let projMin = 0.65 * wavg + 0.35 * mean(clean.map(g => g.min));
  let minSd = Math.max(2.5, sd(recent.map(g => g.min)));
  if (!rotation) {
    flags.push('BENCH ROLE');
    notes.push(`Inconsistent bench role (median ${medMin.toFixed(0)} min). Minutes are hard to predict.`);
  }

  // Team games missed between two dates (falls back to days when the schedule is unavailable).
  const missedBetween = (a, b) => teamGameDates.length
    ? teamGameDates.filter(d => {
      const t = Date.parse(d);
      return t > Date.parse(a) + 3600_000 && t < Date.parse(b) - 3600_000;
    }).length
    : Math.floor(daysBetween(a, b) / 3);
  const lastGame = played[played.length - 1];
  const daysOff = daysBetween(lastGame.date, gameDate);
  const missedNow = missedBetween(lastGame.date, gameDate);
  let gapIdx = -1;
  for (let i = played.length - 1; i > Math.max(0, played.length - 4); i--) {
    if (missedBetween(played[i - 1].date, played[i].date) >= 3) { gapIdx = i; break; }
  }
  const seasonMin = mean(clean.map(g => g.min));
  // A real absence: missed 3+ games while normally in the rotation, or on the injury report.
  const absent = missedNow >= 3 && (rotation || injury);
  if (absent) {
    const factor = tags.has('restriction') ? 0.7 : 0.82;
    projMin = Math.min(projMin, seasonMin) * factor;
    minSd += 4;
    flags.push('RETURNING');
    notes.push(`Missed the last ${missedNow} team games. Expect reduced minutes as they ramp back up.`);
  } else if (missedNow >= 3) {
    minSd += 3;
    notes.push(`Hasn't played in the last ${missedNow} team games (likely coach's decision).`);
  } else if (gapIdx > 0 && rotation) {
    const since = played.slice(gapIdx).map(g => g.min);
    const sinceAvg = mean(since);
    if (sinceAvg < seasonMin * 0.9) {
      projMin = Math.min(seasonMin, sinceAvg * 1.08);
      minSd += 2;
      flags.push('RAMPING');
      notes.push(`Back from an absence, averaging ${sinceAvg.toFixed(1)} min in ${since.length} game(s) since (season ${seasonMin.toFixed(1)}). Projecting a gradual increase.`);
    }
  }
  if (tags.has('restriction') && !flags.includes('RETURNING')) {
    projMin = Math.min(projMin, seasonMin * 0.78);
    minSd += 2;
    flags.push('MIN LIMIT');
    notes.push('Recent reports point to a minutes limit. Projection capped.');
  }

  if (status === 'doubtful') {
    projMin *= 0.85; minSd += 5;
    flags.push('DOUBTFUL');
    notes.push('Listed doubtful. Likely to sit; if they play, minutes may be limited.');
  } else if (status === 'questionable' || status === 'day-to-day' || tags.has('gtd')) {
    projMin *= 0.96; minSd += 3;
    flags.push('GTD');
    notes.push(`Listed ${injury?.status || 'questionable'}. Check status near tip-off.`);
  }
  if (tags.has('rest')) {
    flags.push('REST RISK');
    notes.push('Rest or load management mentioned in recent reports.');
  }

  if (daysOff === 1) {
    projMin *= 0.97;
    notes.push('Second night of a back-to-back. Slight minutes trim.');
  }
  if (env.absSpread >= 10 && projMin >= 26) {
    const f = env.absSpread >= 14 ? 0.93 : 0.96;
    projMin *= f;
    notes.push(`Spread is ${env.absSpread}. Blowout risk could cut starter minutes.`);
  } else if (env.absSpread >= 10 && rotation && projMin < 22) {
    projMin *= 1.05;
    notes.push(`Spread is ${env.absSpread}. If it's a blowout, bench players usually get extra late minutes.`);
  }

  // Teammates newly ruled out: use how this player actually did in past games without them.
  let rateBoost = 1;
  let withoutGames = [];
  if (without && without.minutes >= 15) {
    const who = without.names.join(' and ');
    withoutGames = clean.filter(g => without.eventIds.has(g.eventId));
    const n = withoutGames.length;
    if (n >= 3) {
      const wMin = mean(withoutGames.map(g => g.min));
      if (!flags.some(f => ['RETURNING', 'MIN LIMIT', 'RAMPING'].includes(f))) {
        const wt = n / (n + 4); // trust the split more as the sample grows
        projMin = (1 - wt) * projMin + wt * wMin;
      }
      flags.push('TEAMMATE OUT');
      notes.push(`${who} out. In ${n} games without them this season: ${wMin.toFixed(1)} min (usual ${seasonMin.toFixed(1)}). Projection leans on those games.`);
    } else if (projMin >= 15) {
      withoutGames = [];
      // Minutes mostly go to players at the same position; shots go to players who already
      // create their own (high usage), not to spot-up role players.
      const same = without.sameMinutes || 0;
      const extra = Math.min(6, same * 0.15 + (without.minutes - same) * 0.04);
      projMin += extra;
      const r10 = clean.slice(-10);
      const m10 = r10.reduce((t, g) => t + g.min, 0) || 1;
      const usePerMin = r10.reduce((t, g) => t + (g.fga || 0) + 0.44 * (g.fta || 0) + (g.to || 0), 0) / m10;
      const creator = Math.min(1.6, Math.max(0.4, usePerMin / 0.5)); // ~0.5/min is an average starter
      rateBoost = 1 + Math.min(0.1, (without.minutes / 400) * creator);
      flags.push('TEAMMATE OUT');
      const role = creator >= 1.2 ? 'a primary scorer, so they should absorb extra shots' : creator <= 0.7 ? 'mostly a finisher, so little extra usage' : 'some extra usage';
      notes.push(`${who} out (about ${Math.round(without.minutes)} open minutes). ${n ? `Only ${n} past game${n > 1 ? 's' : ''} without them` : 'No past games without them yet'}, so using a role estimate: +${extra.toFixed(1)} min${same ? ' (same position)' : ''}; ${role}.`);
    }
  }
  projMin = Math.min(projMin, 42);

  return {
    ok: true,
    projMin, minSd, flags, notes, played, clean, env, rateBoost, withoutGames,
    daysOff, lastGame,
    sample: clean.length,
  };
}

// Environment multiplier for a stat: >1 means a better-than-usual scoring spot.
function envFactor(env, key) {
  let raw = 1;
  if (env.impliedTeamPts && env.teamPPG) raw = env.impliedTeamPts / env.teamPPG;
  else if (env.oppPAPG && env.leaguePPG) raw = env.oppPAPG / env.leaguePPG;
  raw = Math.min(1.15, Math.max(0.87, raw));
  return Math.pow(raw, STATS[key].env);
}

export function evaluate(proj, key, line) {
  const { projMin, minSd, clean, env, rateBoost } = proj;
  const rateGames = clean.filter(g => g.min >= 10);
  const recent = rateGames.slice(-10);
  const sum = (games, f) => games.reduce((s, g) => s + f(g), 0);
  const partRate = (games, part) => {
    const m = sum(games, g => g.min);
    return m ? sum(games, g => g[part] || 0) / m : 0;
  };

  // Hot or cold shooting usually fades. More shots or minutes is a real change; making a higher
  // share of the same shots mostly isn't. So recent scoring is pulled halfway back to season efficiency.
  const ts = games => {
    const att = sum(games, g => (g.fga || 0) + 0.44 * (g.fta || 0));
    return att ? sum(games, g => g.pts) / (2 * att) : 0;
  };
  const pct3 = games => {
    const a = sum(games, g => g.fg3a || 0);
    return a ? sum(games, g => g.fg3m) / a : 0;
  };
  const luck = {};
  const recentAtt = sum(recent, g => (g.fga || 0) + 0.44 * (g.fta || 0));
  if (recentAtt >= 40 && ts(recent) && ts(rateGames)) luck.pts = { f: Math.sqrt(ts(rateGames) / ts(recent)), recent: ts(recent), season: ts(rateGames) };
  if (sum(recent, g => g.fg3a || 0) >= 15 && pct3(recent) && pct3(rateGames)) luck.fg3m = { f: Math.sqrt(pct3(rateGames) / pct3(recent)), recent: pct3(recent), season: pct3(rateGames) };

  const wg = proj.withoutGames || [];
  const ww = wg.length >= 3 ? wg.length / (wg.length + 8) : 0;
  let rate = 0;
  const luckNotes = [];
  for (const [part, w] of Object.entries(STATS[key].parts)) {
    const lf = luck[part]?.f ?? 1;
    let r = 0.6 * partRate(recent, part) * lf + 0.4 * partRate(rateGames, part);
    if (ww) r = (1 - ww) * r + ww * partRate(wg, part);
    rate += w * r;
    if (Math.abs(lf - 1) >= 0.03) {
      const L = luck[part];
      const what = part === 'pts' ? 'true shooting' : '3-point shooting';
      luckNotes.push(`${lf < 1 ? 'Shooting hot' : 'Shooting cold'} lately (${what} ${(L.recent * 100).toFixed(0)}% in last 10 vs ${(L.season * 100).toFixed(0)}% season). Expecting it to move back toward normal.`);
    }
  }
  rate = Math.max(0, rate * rateBoost);
  const envF = envFactor(env, key);
  const mu = Math.max(0.05, rate * projMin * envF);

  // Variance: the player's own spread of per-minute output, scaled to tonight's minutes,
  // plus the uncertainty in minutes themselves.
  const scaled = rateGames.slice(-20).map(g => statValue(g, key) / g.min * projMin);
  const empSd = sd(scaled);
  const floorSd = Math.sqrt(mu) * (STATS[key].continuous ? 1.6 : 1.0);
  const prodSd = Math.max(floorSd, 0.6 * empSd + 0.4 * floorSd);
  const sigma = Math.sqrt(prodSd ** 2 + (rate * envF * minSd) ** 2);

  const model = lineProbs(line, mu, sigma, !!STATS[key].continuous);

  // Actual hit rate over the last 15 games, shrunk toward the model so small samples don't dominate.
  const recent15 = proj.played.slice(-15);
  const hits = recent15.filter(g => statValue(g, key) > line).length;
  const n = recent15.length;
  const prior = 4;
  const empOver = (hits + prior * model.over) / (n + prior);
  let over = 0.8 * model.over + 0.2 * empOver;
  let under = 1 - over - model.push;
  const cap = p => Math.min(0.9, Math.max(0.05, p));
  over = cap(over); under = cap(under);

  const pick = over >= under ? 'more' : 'less';
  const prob = Math.max(over, under);

  let confidence = 'Medium';
  if (proj.sample < 8 || proj.flags.some(f => ['RETURNING', 'DOUBTFUL', 'GTD', 'MIN LIMIT', 'REST RISK', 'BENCH ROLE'].includes(f))) confidence = 'Low';
  else if (proj.sample >= 15 && sigma / mu < 0.35) confidence = 'High';

  const last10 = proj.played.slice(-10).map(g => ({ v: statValue(g, key), opp: g.oppAbbr, date: g.date, min: g.min }));

  return {
    key, line, mu, sigma, rate, envF, over, under, push: model.push, pick, prob,
    hits, n, confidence, last10, luckNotes,
    edgeFlex: prob - BREAKEVEN.flex,
    edgePower: prob - BREAKEVEN.power2,
  };
}

// In-game: chance a pick still hits given current numbers and time left.
export function liveChance({ current, line, pick, rate, projMin, minPlayed, gameElapsed, fouls, continuous, vmr = 1.5 }) {
  const remainingGame = Math.max(0, 48 - gameElapsed);
  const share = projMin / 48;
  let remMin = Math.max(0, Math.min(projMin - minPlayed + 4, remainingGame * share * 1.05));
  if (fouls >= 5) remMin *= 0.6;
  else if (fouls === 4 && gameElapsed < 36) remMin *= 0.85;
  const mu = rate * remMin;
  const need = line - current; // needs strictly more than this from here
  let pOver;
  if (need < 0) pOver = 1;
  else if (mu <= 0.01) pOver = 0;
  else {
    // vmr: the pick's pregame variance-to-mean ratio (points swing more than steals, etc.)
    const sigma = Math.sqrt(mu * Math.max(1, vmr));
    pOver = lineProbs(need, mu, sigma, continuous).over;
  }
  const p = pick === 'more' ? pOver : 1 - pOver;
  return { p: Math.min(1, Math.max(0, p)), remMin, mu };
}

// ---- Market math -----------------------------------------------------------
// Sportsbook odds are the strongest public signal for player props. Standard workflow
// for pick'em: remove the book's margin ("devig"), then compare the fair probability
// with the break-even for your PrizePicks entry type.

export const americanToProb = a => (a < 0 ? -a / (-a + 100) : 100 / (a + 100));

// Power-method devig: find k so that p_over^k + p_under^k = 1. Handles uneven prices
// better than simple normalization (the multiplicative method).
export function devigPower(overAmerican, underAmerican) {
  const po = americanToProb(overAmerican), pu = americanToProb(underAmerican);
  if (!(po > 0 && pu > 0)) return null;
  if (po + pu <= 1) return po / (po + pu);
  let lo = 1, hi = 10;
  for (let i = 0; i < 60; i++) {
    const k = (lo + hi) / 2;
    if (po ** k + pu ** k > 1) lo = k; else hi = k;
  }
  return po ** ((lo + hi) / 2);
}

// Current standard PrizePicks payouts (prizepicks.com/resources/prizepicks-payouts, Oct 19 2026).
// Demons and goblins change these, so they are not used here.
export const PAYOUTS = {
  power: { 2: [3], 3: [6], 4: [10], 5: [20], 6: [37.5] },
  flex: { 2: [2, 0.5], 3: [3, 1], 4: [6, 1.5], 5: [10, 2, 0.4], 6: [25, 2, 0.4] },
};

// Expected payout multiple of an entry, given each pick's win probability.
// pays[j] = multiple for j misses (0 misses first).
export function entryEV(probs, pays) {
  let dist = [1]; // dist[k] = P(k hits so far)
  for (const p of probs) {
    const next = new Array(dist.length + 1).fill(0);
    dist.forEach((q, k) => { next[k + 1] += q * p; next[k] += q * (1 - p); });
    dist = next;
  }
  const n = probs.length;
  return pays.reduce((s, m, misses) => s + m * (dist[n - misses] || 0), 0);
}

// Per-pick win rate needed to break even for each entry type.
export const BREAKEVENS = (() => {
  const out = [];
  for (const [kind, table] of Object.entries(PAYOUTS)) {
    for (const [n, pays] of Object.entries(table)) {
      let lo = 0.3, hi = 0.9;
      for (let i = 0; i < 50; i++) {
        const p = (lo + hi) / 2;
        if (entryEV(new Array(+n).fill(p), pays) < 1) lo = p; else hi = p;
      }
      out.push({ kind, n: +n, pays, be: (lo + hi) / 2, label: `${n}-pick ${kind === 'power' ? 'Power' : 'Flex'}` });
    }
  }
  return out.sort((a, b) => a.be - b.be);
})();
export const BEST_BREAKEVEN = BREAKEVENS[0].be;

const logit = p => Math.log(p / (1 - p));
const sigmoid = x => 1 / (1 + Math.exp(-x));

// Shift the model's distribution so it agrees with the market at the book's line, then read
// the probability at a different line (when PrizePicks' number differs from the sportsbook's).
export function marketAtLine(bookLine, pOverFair, line, ev, continuous = false) {
  if (Math.abs(bookLine - line) < 1e-9) return pOverFair;
  const sig = mu => ev.sigma * Math.sqrt(Math.max(mu, 0.05) / Math.max(ev.mu, 0.05));
  let lo = 0.01, hi = Math.max(bookLine * 3 + 10, ev.mu * 3);
  for (let i = 0; i < 60; i++) {
    const m = (lo + hi) / 2;
    if (lineProbs(bookLine, m, sig(m), continuous).over < pOverFair) lo = m; else hi = m;
  }
  const muM = (lo + hi) / 2;
  return lineProbs(line, muM, sig(muM), continuous).over;
}

// Final probability: blend market and model on the log-odds scale. The market gets most of
// the weight because it already prices injuries, minutes and matchups; the model adds signal
// on fresh news (teammates out, minutes limits) the line may not fully reflect.
export const MARKET_WEIGHT = 0.7;
export const MAX_MODEL_SHIFT = 0.07;
export function blend(pMarket, pModel) {
  const clamp = p => Math.min(0.97, Math.max(0.03, p));
  // Box-score models are overconfident (especially on low counts like blocks and steals),
  // so pull the model halfway toward 50% before using it.
  const shrunk = 0.5 + (clamp(pModel) - 0.5) * 0.5;
  if (pMarket == null) return shrunk;
  const mixed = sigmoid(MARKET_WEIGHT * logit(clamp(pMarket)) + (1 - MARKET_WEIGHT) * logit(shrunk));
  // The market stays the anchor: the model can move it at most a few points either way.
  return Math.min(pMarket + MAX_MODEL_SHIFT, Math.max(pMarket - MAX_MODEL_SHIFT, mixed));
}

// Pick the entry type and picks with the best expected return.
// Picks from the same game are correlated, so at most one pick per player and two per game.
export function diversify(picks) {
  const sorted = [...picks].sort((a, b) => b.prob - a.prob);
  const chosen = [], perGame = {}, players = new Set();
  for (const p of sorted) {
    if (chosen.length >= 6) break;
    if (players.has(p.playerId) || (perGame[p.gameId] || 0) >= 2) continue;
    chosen.push(p); players.add(p.playerId); perGame[p.gameId] = (perGame[p.gameId] || 0) + 1;
  }
  return chosen;
}

export function bestEntry(picks) {
  const chosen = diversify(picks);
  let best = null;
  for (const b of BREAKEVENS) {
    if (chosen.length < b.n) continue;
    const legs = chosen.slice(0, b.n);
    const ev = entryEV(legs.map(l => l.prob), b.pays);
    if (!best || ev > best.ev) best = { ...b, legs, ev };
  }
  return best;
}
