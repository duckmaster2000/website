/*
 * Clash Tanks game modes that are built from several matches: Ranked, challenge runs, Duel,
 * tournaments and clan war (added 2026-10-24).
 *
 * Pure rules (no DOM, no network, no wallet), shared by the browser and the tests, like events.js.
 * Every match these modes play is an ordinary engine match on an event config from events.js
 * (usually the hidden 'standard' event = normal battle rules). This file only keeps the progress
 * around those matches:
 *
 *   Ranked      a rating ladder separate from the Trophy Road (Elo, divisions, monthly seasons,
 *               loss protection after a promotion, match history). Opponents are bots, labelled.
 *   Runs        challenge runs: Classic, Grand, Mega Draft, Win-Streak Gauntlet, Victory Run,
 *               20-Win, Mirror Deck and Deck Builder's Gauntlet. Win/loss limits, checkpoints, lives.
 *   Duel        best of three against one opponent with three decks that share no card.
 *   Tournament  a local single-elimination bracket of bots (weekly "global" config or your own).
 *   Clan war    an offline clan of bots, weekly war race against simulated rival clans, war decks,
 *               war battles, war duels, boat battles and training battles.
 *
 * Everything that can pay out is idempotent by match id (MP.settled) or by a claim key.
 * Nothing here pretends to be online: bots are bots and simulated numbers say so in the UI.
 */
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const sim = isNode ? require('./clash-sim') : root && root.ClashSim;
  const events = isNode ? require('./events') : root && root.ClashEvents;
  const api = factory(sim, events);
  if (isNode) module.exports = api;
  if (root) root.ClashModes = api;
})(typeof window !== 'undefined' ? window : null, function (Sim, Events) {
  'use strict';

  const VERSION = 1;
  const SETTLED_KEEP = 120;
  const HISTORY_KEEP = 30;
  const DAY_MS = Events.DAY_MS;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const n0 = (v, hi) => clamp(Math.floor(Number(v) || 0), 0, hi || 1e9);
  const rng = Events.rng;
  const dayOf = Events.dayOf;
  const weekOf = Events.weekOf;
  function hash(str) { let h = 2166136261; for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  function shuffle(list, rand) { const a = list.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
  function seasonOf(now) { const d = new Date(now); return d.getUTCFullYear() * 12 + d.getUTCMonth(); }
  function seasonName(season) { const y = Math.floor(season / 12); const m = season % 12; return `${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'][m]} ${y}`; }
  function seasonEndsAt(now) { const d = new Date(now); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }

  const BASE = Sim.CARD_LIBRARY.filter((c) => c.variant === 0 && !c.token).map((c) => c.id);
  const BOT_NAMES = ['Rivet', 'Sprocket', 'Nova', 'Gauge', 'Piston', 'Ember', 'Cobalt', 'Torque', 'Flint', 'Vector', 'Quill', 'Onyx', 'Juniper', 'Bolt', 'Marrow', 'Kestrel', 'Tundra', 'Saffron', 'Gizmo', 'Halcyon'];
  const botName = (rand) => `${BOT_NAMES[Math.floor(rand() * BOT_NAMES.length)]}-${10 + Math.floor(rand() * 90)}`;

  // ─── Decks ───────────────────────────────────────────────────────────────

  /** Several decks that must not share a card (Duel: 3, clan war: 4). Returns { ok, problems }. */
  function validateDeckSet(decks, count) {
    const problems = [];
    const list = Array.isArray(decks) ? decks : [];
    if (list.length !== count) problems.push(`Needs ${count} decks.`);
    const seen = new Map();
    list.forEach((d, i) => {
      const v = Events.validateDeck('standard', d);
      if (!v.ok) problems.push(`Deck ${i + 1}: ${v.problems.join(' ')}`);
      (Array.isArray(d) ? d : []).forEach((id) => {
        const c = Sim.CARD_MAP[id];
        if (!c) return;
        if (seen.has(c.slug) && seen.get(c.slug) !== i) problems.push(`${c.name} is in deck ${seen.get(c.slug) + 1} and deck ${i + 1}.`);
        else seen.set(c.slug, i);
      });
    });
    return { ok: problems.length === 0, problems: [...new Set(problems)] };
  }

  /** Build `count` decks with no shared card family from `owned` ids (falls back to every card). */
  function autoDeckSet(owned, count, seed) {
    const rand = rng(seed || 1);
    const ok = (id) => Sim.CARD_MAP[id] && !Sim.CARD_MAP[id].token;
    let pool = shuffle([...new Set((Array.isArray(owned) ? owned : []).filter(ok))], rand);
    if (pool.length < count * Sim.MAX_DECK + 4) pool = pool.concat(shuffle(BASE.filter((id) => !pool.includes(id)), rand));
    const usedSlug = new Set();
    const decks = [];
    for (let i = 0; i < count; i++) {
      const have = [];
      while (have.length < Sim.MAX_DECK) {
        const left = pool.filter((id) => !usedSlug.has(Sim.CARD_MAP[id].slug));
        if (!left.length) break;
        let best = left[0];
        let bs = -1e9;
        left.forEach((id) => { const s = Events.draftScore(id, have) + rand() * 0.5; if (s > bs) { bs = s; best = id; } });
        have.push(best);
        usedSlug.add(Sim.CARD_MAP[best].slug);
      }
      decks.push(have);
    }
    return decks;
  }

  // ─── Progress ────────────────────────────────────────────────────────────

  function freshRanked(now) {
    return { season: seasonOf(now || 0), rating: RANKED.start, peak: RANKED.start, games: 0, wins: 0, losses: 0, draws: 0, streak: 0, bestStreak: 0, protect: 0, history: [], seasons: [], daily: { day: -1, wins: 0 }, life: { games: 0, wins: 0 } };
  }
  function freshProgress(now) {
    return {
      v: VERSION,
      settled: [],
      pending: null,
      ranked: freshRanked(now),
      duoRanked: freshRanked(now),   // 2v2 League: its own team ladder (never the 1v1 rating)
      runs: {},
      duel: null,
      duelRecord: { series: 0, won: 0 },
      tourney: { active: null, history: [], globalWeeks: {}, presets: [], made: 0 },
      clan: null,
      customPresets: [],
      merge: { played: 0, firsts: 0, top2: 0, bestPlace: 0, places: {}, daily: { day: -1, n: 0 } },
      siege: { played: 0, wins: 0, losses: 0, draws: 0, best: { easy: 0, normal: 0, hard: 0 }, daily: { day: -1, n: 0 } },
      spotlight: { week: -1, wins: 0, claimed: {} },
      history: [],
      stats: {},
    };
  }

  function cleanIds(list, max) {
    return (Array.isArray(list) ? list : []).filter((id) => typeof id === 'string' && Sim.CARD_MAP[id] && !Sim.CARD_MAP[id].token).slice(0, max || Sim.MAX_DECK);
  }
  const cleanStr = (s, max) => (typeof s === 'string' ? s.replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max) : '');

  /** Clean a saved modes progress object: unknown modes dropped, numbers clamped. Never throws. */
  function normalizeProgress(raw, now) {
    const P = freshProgress(now);
    const r = raw && typeof raw === 'object' ? raw : {};
    P.settled = (Array.isArray(r.settled) ? r.settled : []).filter((x) => typeof x === 'string').slice(-SETTLED_KEEP);
    if (r.pending && typeof r.pending === 'object' && typeof r.pending.matchId === 'string' && r.pending.meta && typeof r.pending.meta === 'object') {
      P.pending = { matchId: r.pending.matchId, meta: { ...r.pending.meta }, engaged: !!r.pending.engaged };
    }
    ['ranked', 'duoRanked'].forEach((key) => cleanLadder(P[key], r[key]));
    function cleanLadder(R, rk) {
      if (!rk || typeof rk !== 'object') return;
      R.season = Math.floor(Number(rk.season)) || R.season;
      R.rating = clamp(Math.round(Number(rk.rating) || RANKED.start), 0, 4000);
      R.peak = clamp(Math.round(Number(rk.peak) || R.rating), R.rating, 4000);
      ['games', 'wins', 'losses', 'draws', 'streak', 'bestStreak'].forEach((k) => { R[k] = n0(rk[k]); });
      R.protect = n0(rk.protect, RANKED.protect);
      R.history = (Array.isArray(rk.history) ? rk.history : []).slice(-HISTORY_KEEP).filter((h) => h && typeof h === 'object').map((h) => ({ at: n0(h.at), result: ['win', 'loss', 'draw'].includes(h.result) ? h.result : 'loss', delta: Math.round(Number(h.delta) || 0), rating: n0(h.rating, 4000), opp: cleanStr(h.opp, 40), oppRating: n0(h.oppRating, 4000), prot: !!h.prot }));
      R.seasons = (Array.isArray(rk.seasons) ? rk.seasons : []).slice(-24).filter((s) => s && typeof s === 'object').map((s) => ({ season: n0(s.season), peak: n0(s.peak, 4000), final: n0(s.final, 4000), division: DIV_MAP[s.division] ? s.division : 'bronze', games: n0(s.games), claimed: !!s.claimed }));
      if (rk.daily && typeof rk.daily === 'object') R.daily = { day: Math.floor(Number(rk.daily.day)) || -1, wins: n0(rk.daily.wins, 99) };
      if (rk.life && typeof rk.life === 'object') R.life = { games: n0(rk.life.games), wins: n0(rk.life.wins) };
    }
    if (r.runs && typeof r.runs === 'object') {
      Object.keys(r.runs).forEach((id) => {
        const def = RUN_MAP[id];
        const s = r.runs[id];
        if (!def || !s || typeof s !== 'object') return;
        const st = freshRun();
        ['wins', 'losses', 'step', 'cp', 'bestCp', 'best', 'completions', 'runs', 'week', 'inst'].forEach((k) => { st[k] = n0(s[k]); });
        st.lives = n0(s.lives, def.lives || def.maxLosses || 9);
        st.active = !!s.active;
        if (s.claimed && typeof s.claimed === 'object') Object.keys(s.claimed).slice(0, 80).forEach((k) => { if (s.claimed[k]) st.claimed[k] = 1; });
        st.deck = cleanIds(s.deck);
        st.offers = cleanIds(s.offers, 3);
        st.swaps = n0(s.swaps, 9);
        P.runs[id] = st;
      });
    }
    if (r.duel && typeof r.duel === 'object' && r.duel.active) {
      const d = r.duel;
      const decks = (Array.isArray(d.decks) ? d.decks : []).map((x) => cleanIds(x));
      const aiDecks = (Array.isArray(d.aiDecks) ? d.aiDecks : []).map((x) => cleanIds(x));
      if (decks.length >= 3 && aiDecks.length >= 3) {
        P.duel = {
          active: true, id: cleanStr(d.id, 40) || 'duel', kind: d.kind === 'war' ? 'war' : 'duel', ai: ['easy', 'normal', 'hard', 'insane'].includes(d.ai) ? d.ai : 'hard',
          decks, aiDecks, warIdx: (Array.isArray(d.warIdx) ? d.warIdx : []).map((x) => n0(x, 3)).slice(0, 4),
          opp: cleanStr(d.opp, 24) || 'Bot', wins: n0(d.wins, 2), losses: n0(d.losses, 2),
          games: (Array.isArray(d.games) ? d.games : []).slice(0, 5).map((g) => ({ mine: n0(g.mine, 3), theirs: n0(g.theirs, 3), result: ['win', 'loss', 'draw'].includes(g.result) ? g.result : 'loss' })),
        };
      }
    }
    if (r.duelRecord && typeof r.duelRecord === 'object') P.duelRecord = { series: n0(r.duelRecord.series), won: n0(r.duelRecord.won) };
    const t = r.tourney && typeof r.tourney === 'object' ? r.tourney : {};
    P.tourney.history = (Array.isArray(t.history) ? t.history : []).slice(-20).filter((h) => h && typeof h === 'object').map((h) => ({ id: cleanStr(h.id, 30), name: cleanStr(h.name, 40), place: n0(h.place, 64), size: n0(h.size, 64), at: n0(h.at), global: !!h.global }));
    if (t.globalWeeks && typeof t.globalWeeks === 'object') Object.keys(t.globalWeeks).slice(-20).forEach((w) => { P.tourney.globalWeeks[w] = n0(t.globalWeeks[w], 64); });
    P.tourney.presets = (Array.isArray(t.presets) ? t.presets : []).slice(0, 6).map(cleanTourneyCfg);
    P.tourney.made = n0(t.made);
    if (t.active && typeof t.active === 'object') P.tourney.active = cleanBracket(t.active);
    if (r.clan && typeof r.clan === 'object' && r.clan.name) P.clan = cleanClan(r.clan);
    if (r.merge && typeof r.merge === 'object') {
      const m = r.merge;
      P.merge = { played: n0(m.played), firsts: n0(m.firsts), top2: n0(m.top2), bestPlace: n0(m.bestPlace, 8), places: {}, daily: { day: Math.floor(Number(m.daily && m.daily.day)) || -1, n: n0(m.daily && m.daily.n, 99) } };
      if (m.places && typeof m.places === 'object') Object.keys(m.places).forEach((k) => { if (/^[1-8]$/.test(k)) P.merge.places[k] = n0(m.places[k]); });
    }
    if (r.siege && typeof r.siege === 'object') {
      const q = r.siege;
      P.siege = { played: n0(q.played), wins: n0(q.wins), losses: n0(q.losses), draws: n0(q.draws), best: { easy: n0(q.best && q.best.easy), normal: n0(q.best && q.best.normal), hard: n0(q.best && q.best.hard) }, daily: { day: Math.floor(Number(q.daily && q.daily.day)) || -1, n: n0(q.daily && q.daily.n, 99) } };
    }
    if (r.spotlight && typeof r.spotlight === 'object') {
      P.spotlight = { week: Math.floor(Number(r.spotlight.week)) || -1, wins: n0(r.spotlight.wins, 999), claimed: {} };
      if (r.spotlight.claimed && typeof r.spotlight.claimed === 'object') Object.keys(r.spotlight.claimed).slice(0, 10).forEach((k) => { if (r.spotlight.claimed[k]) P.spotlight.claimed[k] = 1; });
    }
    P.customPresets = (Array.isArray(r.customPresets) ? r.customPresets : []).slice(0, 8).filter((x) => x && typeof x === 'object').map((x) => ({ name: cleanStr(x.name, 24) || 'Preset', rules: Events.cleanCustom(x.rules) }));
    P.history = (Array.isArray(r.history) ? r.history : []).slice(-HISTORY_KEEP).filter((h) => h && typeof h === 'object').map((h) => ({ at: n0(h.at), mode: cleanStr(h.mode, 30), result: ['win', 'loss', 'draw'].includes(h.result) ? h.result : 'loss', text: cleanStr(h.text, 90) }));
    if (r.stats && typeof r.stats === 'object') {
      Object.keys(r.stats).slice(0, 60).forEach((k) => {
        const s = r.stats[k];
        if (s && typeof s === 'object') P.stats[cleanStr(k, 30)] = { played: n0(s.played), wins: n0(s.wins), losses: n0(s.losses), best: n0(s.best) };
      });
    }
    return P;
  }

  function stat(P, key) { return P.stats[key] || (P.stats[key] = { played: 0, wins: 0, losses: 0, best: 0 }); }
  function logHistory(P, at, mode, result, text) {
    P.history.push({ at, mode, result, text: String(text).slice(0, 90) });
    if (P.history.length > HISTORY_KEEP) P.history.splice(0, P.history.length - HISTORY_KEEP);
  }
  function markSettled(P, matchId) {
    if (!matchId || P.settled.includes(matchId)) return false;
    P.settled.push(matchId);
    if (P.settled.length > SETTLED_KEEP) P.settled.splice(0, P.settled.length - SETTLED_KEEP);
    if (P.pending && P.pending.matchId === matchId) P.pending = null;
    return true;
  }

  // ─── Ranked ──────────────────────────────────────────────────────────────

  const RANKED = { start: 1000, k: 32, level: 11, protect: 1, winGold: 50, dailyPaidWins: 10, floor: 0 };
  const DIVISIONS = [
    { id: 'bronze', name: 'Bronze', icon: '🥉', min: 0, gold: 100 },
    { id: 'silver', name: 'Silver', icon: '🥈', min: 1100, gold: 200 },
    { id: 'gold', name: 'Gold', icon: '🥇', min: 1250, gold: 350, chest: true },
    { id: 'platinum', name: 'Platinum', icon: '💠', min: 1400, gold: 500, chest: true },
    { id: 'diamond', name: 'Diamond', icon: '💎', min: 1550, gold: 700, chest: true },
    { id: 'master', name: 'Master', icon: '🔮', min: 1700, gold: 900, chest: true, wild: 1 },
    { id: 'champion', name: 'Champion', icon: '👑', min: 1850, gold: 1200, chest: true, wild: 2 },
  ];
  const DIV_MAP = Object.fromEntries(DIVISIONS.map((d) => [d.id, d]));

  /** Division and sub-tier for a rating: { div, index, sub: 'III'|'II'|'I'|'', name, floor, next } */
  function rankOf(rating) {
    let i = 0;
    DIVISIONS.forEach((d, k) => { if (rating >= d.min) i = k; });
    const div = DIVISIONS[i];
    const next = DIVISIONS[i + 1] || null;
    let sub = '';
    if (next) {
      // Bronze's sub-tiers cover its top 150 points (a new player starts at 1000: Bronze II)
      const lower = i === 0 ? next.min - 150 : div.min;
      const span = (next.min - lower) / 3;
      const k = clamp(Math.floor((rating - lower) / span), 0, 2);
      sub = ['III', 'II', 'I'][k];
    }
    return { div, index: i, sub, name: sub ? `${div.name} ${sub}` : div.name, floor: div.min, next: next ? next.min : null };
  }

  const ladderOf = (P, ladder) => (ladder === 'duo' ? P.duoRanked : P.ranked);
  /** A ladder's record for this season (a new month archives the old season and soft-resets). ladder: 'solo' (default) | 'duo'. */
  function rankedState(P, now, ladder) {
    const R = ladderOf(P, ladder);
    const cur = seasonOf(now);
    if (R.season !== cur) {
      if (R.games > 0) R.seasons.push({ season: R.season, peak: R.peak, final: R.rating, division: rankOf(R.peak).div.id, games: R.games, claimed: false });
      if (R.seasons.length > 24) R.seasons.splice(0, R.seasons.length - 24);
      R.season = cur;
      R.rating = Math.round(RANKED.start + Math.max(0, R.rating - RANKED.start) / 2);
      R.peak = R.rating;
      R.games = 0; R.wins = 0; R.losses = 0; R.draws = 0; R.streak = 0; R.protect = 0;
    }
    return R;
  }

  /** A bot opponent near your rating. Difficulty follows its rating; it is always labelled a bot. */
  function rankedOpponent(P, seed, now, ladder) {
    const R = rankedState(P, now, ladder);
    const rand = rng(seed);
    const rating = clamp(R.rating + Math.round((rand() - 0.5) * 140), 600, 2600);
    const ai = rating < 1150 ? 'normal' : rating < 1500 ? 'hard' : 'insane';
    const out = { name: `${botName(rand)} (bot)`, rating, ai, deckSeed: Math.floor(rand() * 2147483647) };
    if (ladder === 'duo') {
      // A team: the listed rating is the team's average; your partner is a bot near your rating
      const names = [];
      while (names.length < 3) { const n = botName(rand); if (!names.some((x) => x.split('-')[0] === n.split('-')[0])) names.push(n); }
      out.name = `${names[0]} & ${names[1]} (bots)`;
      out.partner = `${names[2]} (bot)`;
      out.partnerSeed = Math.floor(rand() * 2147483647);
      out.foe2Seed = Math.floor(rand() * 2147483647);
    }
    return out;
  }

  function settleRanked(P, r, now) {
    const out = { applied: false, rewards: [], ladder: r.ladder === 'duo' ? 'duo' : 'solo' };
    const R = rankedState(P, now, r.ladder);
    const before = R.rating;
    const rankBefore = rankOf(before);
    const score = r.result === 'win' ? 1 : r.result === 'draw' ? 0.5 : 0;
    const opp = clamp(Number(r.oppRating) || before, 0, 4000);
    const expect = 1 / (1 + Math.pow(10, (opp - before) / 400));
    let delta = Math.round(RANKED.k * (score - expect));
    if (score === 1) delta = Math.max(delta, 6);
    if (score === 0) delta = Math.min(delta, -6);
    let after = Math.max(RANKED.floor, before + delta);
    let prot = false;
    // Loss protection: right after a promotion, the first loss can't drop you out of the division
    if (score === 0 && R.protect > 0 && rankOf(after).index < rankBefore.index) { after = rankBefore.floor; prot = true; R.protect -= 1; }
    R.rating = after;
    R.peak = Math.max(R.peak, after);
    R.games += 1; R.life.games += 1;
    if (score === 1) { R.wins += 1; R.life.wins += 1; R.streak += 1; R.bestStreak = Math.max(R.bestStreak, R.streak); }
    else { R.streak = 0; if (score === 0) R.losses += 1; else R.draws += 1; }
    const rankAfter = rankOf(after);
    if (rankAfter.index > rankBefore.index) { R.protect = RANKED.protect; out.promoted = rankAfter.div; }
    if (rankAfter.index < rankBefore.index) out.demoted = rankAfter.div;
    R.history.push({ at: now, result: r.result, delta: after - before, rating: after, opp: cleanStr(r.oppName || '', 40), oppRating: Math.round(opp), prot });
    if (R.history.length > HISTORY_KEEP) R.history.splice(0, R.history.length - HISTORY_KEEP);
    const day = dayOf(now);
    if (R.daily.day !== day) R.daily = { day, wins: 0 };
    if (score === 1 && !r.abandoned) {
      if (R.daily.wins < RANKED.dailyPaidWins) { R.daily.wins += 1; out.rewards.push({ kind: 'gold', amount: RANKED.winGold, label: `${out.ladder === 'duo' ? '2v2 League' : 'Ranked'} win (${R.daily.wins}/${RANKED.dailyPaidWins} today)` }); }
      else out.rewards.push({ kind: 'note', label: 'Daily ranked gold limit reached. Rating still counts.' });
    }
    Object.assign(out, { applied: true, before, after, delta: after - before, protected: prot, rank: rankAfter, rankBefore });
    return out;
  }

  /** Claim an archived season's reward (once per season). */
  function claimSeason(P, season, ladder) {
    const s = ladderOf(P, ladder).seasons.find((x) => x.season === season);
    if (!s || s.claimed) return { ok: false, rewards: [] };
    s.claimed = true;
    const d = DIV_MAP[s.division] || DIVISIONS[0];
    const rewards = [{ kind: 'gold', amount: d.gold, label: `${ladder === 'duo' ? '2v2 League ' : ''}${seasonName(s.season)} season: ${d.name}` }];
    if (d.chest) rewards.push({ kind: 'chest', amount: 1, label: `${d.name} season chest` });
    if (d.wild) rewards.push({ kind: 'wild', amount: d.wild, label: `${d.name} Wild Shards` });
    return { ok: true, rewards };
  }

  // ─── Challenge runs ──────────────────────────────────────────────────────
  //
  // kind 'tally': win `winsTarget` games before `maxLosses` losses.
  // kind 'path':  climb `steps`; each step can have its own event and AI. A loss costs a life and
  //               (onLoss 'checkpoint') drops you back to your last checkpoint. Victory Run keeps the
  //               best checkpoint for the week, so a new run starts there.
  // claim 'week': each reward pays once per week. claim 'run': once per run (runs with an entry fee).

  const ramp = (list) => (i) => list[Math.min(list.length - 1, i)];
  const RUNS = [
    {
      id: 'classic', name: 'Classic Challenge', icon: '🎖️', kind: 'tally', event: 'standard', winsTarget: 12, maxLosses: 3, level: 11, claim: 'week',
      tagline: '12 wins before 3 losses. Standard rules, level 11.',
      desc: 'The original challenge: standard battle rules with every card and tower at level 11, so your collection level doesn\'t matter. Win 12 before you lose 3. The AI gets sharper as you win (Normal, then Hard from 4 wins, Insane from 8). Rewards for each win are paid once per week.',
      ai: (w) => (w < 4 ? 'normal' : w < 8 ? 'hard' : 'insane'),
      perWin: [20, 25, 30, 35, 40, 50, 60, 70, 80, 100, 120], final: { gold: 600, chest: true },
    },
    {
      id: 'grand', name: 'Grand Challenge', icon: '🏅', kind: 'tally', event: 'standard', winsTarget: 12, maxLosses: 3, level: 11, claim: 'run', entry: 400,
      unlock: { run: 'classic', best: 6, text: 'Reach 6 wins in one Classic Challenge run.' },
      tagline: 'The hard one: Hard and Insane AI only. 400 gold to enter.',
      desc: 'Same format as the Classic Challenge, against Hard AI from the first match and Insane from 4 wins. It costs 400 gold to enter and pays much more, per run: three wins earn the entry back, twelve earn 2,000 gold, a chest and Wild Shards.',
      ai: (w) => (w < 4 ? 'hard' : 'insane'),
      perWin: [0, 60, 340, 120, 140, 160, 180, 200, 220, 250, 300], final: { gold: 2000, chest: true, wild: 3 },
    },
    {
      id: 'megarun', name: 'Mega Draft Challenge', icon: '🗃️', kind: 'tally', event: 'megadraft', draft: 'mega', winsTarget: 9, maxLosses: 3, claim: 'week',
      tagline: 'A fresh Mega Draft before every match. 9 wins before 3 losses.',
      desc: 'Every match starts with a new Mega Draft (a new 24-card pool each time: nothing carries over between matches). Win 9 before you lose 3. AI: Normal, Hard from 3 wins, Insane from 6.',
      ai: (w) => (w < 3 ? 'normal' : w < 6 ? 'hard' : 'insane'),
      perWin: [30, 40, 50, 60, 70, 90, 110, 130], final: { gold: 800, chest: true, wild: 1 },
    },
    {
      id: 'streak', name: 'Win-Streak Gauntlet', icon: '⛓️', kind: 'path', lives: 3, onLoss: 'checkpoint', checkpoints: [3, 6, 9], claim: 'week',
      steps: [
        { event: 'standard', ai: 'easy' }, { event: 'standard', ai: 'normal' }, { event: 'double', ai: 'normal' },
        { event: 'standard', ai: 'hard' }, { event: 'rage', ai: 'hard' }, { event: 'suddendeath', ai: 'hard' },
        { event: 'standard', ai: 'insane' }, { event: 'triple', ai: 'insane' }, { event: 'towerrush', ai: 'insane' }, { event: 'standard', ai: 'insane' },
      ],
      tagline: '10 steps, each harder. A loss sends you back to your last checkpoint.',
      desc: 'Ten battles in a row, getting harder: Easy to Insane AI, with Double Elixir, Rage, Sudden Death, Triple Elixir and Tower Rush on the way. Checkpoints after steps 3, 6 and 9. A loss costs one of 3 lives and sends you back to your last checkpoint; out of lives ends the run. It rewards consistency, not grinding: each step pays once per week.',
      perStep: [20, 30, 40, 50, 60, 80, 100, 120, 150], final: { gold: 700, chest: true },
    },
    {
      id: 'victory', name: 'Victory Run', icon: '🛤️', kind: 'path', lives: 3, onLoss: 'life', checkpoints: [5, 10], restoreLife: true, keepCheckpoint: true, claim: 'week',
      steps: Array.from({ length: 15 }, (_, i) => ({ event: i % 5 === 4 ? 'suddendeath' : 'standard', ai: i < 4 ? 'normal' : i < 10 ? 'hard' : 'insane' })),
      tagline: 'A 15-step reward path. 3 lives; checkpoints keep your place.',
      desc: 'Each win moves you one step along a 15-step reward path. A loss costs one of 3 lives (the step you are on stays). Reaching a checkpoint (steps 5 and 10) gives a life back, up to 3, and is kept for the rest of the week: if you run out of lives, your next run this week starts from your best checkpoint. Every 5th step is a Sudden Death match. Each step pays once per week. No purchase is ever needed.',
      perStep: [25, 30, 35, 40, 150, 50, 55, 60, 65, 250, 75, 80, 90, 100], final: { gold: 900, chest: true, wild: 2 },
    },
    {
      id: 'twenty', name: '20-Win Challenge', icon: '🏆', kind: 'tally', event: 'standard', winsTarget: 20, maxLosses: 3, level: 11, claim: 'week',
      unlock: { run: 'classic', best: 8, text: 'Reach 8 wins in one Classic Challenge run.' },
      tagline: 'Twenty wins before three losses. Elite.',
      desc: 'Standard rules at level 11. Win 20 matches before you lose 3. AI: Normal for 5 wins, Hard until 12, then Insane. Milestones at 5, 10 and 15 wins; finishing earns the unique 20-Win badge. The rules never change against you: it is hard because 20 is a lot of wins.',
      ai: (w) => (w < 5 ? 'normal' : w < 12 ? 'hard' : 'insane'),
      milestones: { 5: 200, 10: 400, 15: 700 }, final: { gold: 1500, chest: true, wild: 3, badge: 'twenty' },
    },
    {
      id: 'mirrorrun', name: 'Mirror Deck Challenge', icon: '🪞', kind: 'tally', event: 'mirror', winsTarget: 6, maxLosses: 2, claim: 'week',
      tagline: 'Same random deck as your opponent, every match. 6 wins before 2 losses.',
      desc: 'Every match is a Mirror Match: you and the AI get the same random deck at the same level, with the same Evolution if it has one. No collection advantage either way: execution decides it. 6 wins before 2 losses; Hard AI throughout.',
      ai: () => 'hard',
      perWin: [40, 60, 80, 100, 130], final: { gold: 600, chest: true },
    },
    {
      id: 'builder', name: 'Deck Builder\'s Gauntlet', icon: '🧰', kind: 'path', lives: 2, onLoss: 'life', claim: 'week', runDeck: true, level: 11,
      steps: [
        { event: 'standard', ai: 'normal', rule: 'cheap' }, { event: 'standard', ai: 'normal', rule: 'spells' }, { event: 'standard', ai: 'hard', rule: 'nobuild' },
        { event: 'standard', ai: 'hard', rule: 'swarm' }, { event: 'standard', ai: 'hard', rule: 'air' }, { event: 'standard', ai: 'insane', rule: 'heavy' },
      ],
      tagline: 'Six battles, six deck rules. Your run deck changes as you go.',
      desc: 'The run gets its own deck (a copy of your active deck: your saved decks are never touched). Before each battle a new deck rule applies; if your run deck breaks it, you swap cards in from three offers that help until it fits. You also get one free swap per round. Both sides play at level 11, and the AI follows the same rule. 2 lives.',
      perStep: [40, 60, 80, 100, 130], final: { gold: 800, chest: true, wild: 1 },
    },
  ];
  const RUN_MAP = Object.fromEntries(RUNS.map((d) => [d.id, d]));

  // Deck Builder's Gauntlet rules (checked on card definitions only)
  const isTroop = (c) => !c.spell && !c.building;
  const BUILDER_RULES = {
    cheap: { text: 'Average cost 3.5 or less', check: (cs) => cs.reduce((s, c) => s + c.cost, 0) / cs.length <= 3.5, helps: (c) => c.cost <= 3 },
    spells: { text: 'At least 3 spells', check: (cs) => cs.filter((c) => c.spell).length >= 3, helps: (c) => c.spell && !c.friendly },
    nobuild: { text: 'No buildings', check: (cs) => !cs.some((c) => c.building), helps: (c) => isTroop(c) },
    swarm: { text: 'At least 3 swarm cards', check: (cs) => cs.filter((c) => isTroop(c) && c.swarmCount > 1).length >= 3, helps: (c) => isTroop(c) && c.swarmCount > 1 },
    air: { text: 'At least 3 troops that hit air', check: (cs) => cs.filter((c) => isTroop(c) && (c.targets === 'any' || c.targets === 'air')).length >= 3, helps: (c) => isTroop(c) && (c.targets === 'any' || c.targets === 'air') },
    heavy: { text: 'At least 2 cards costing 6 or more', check: (cs) => cs.filter((c) => c.cost >= 6).length >= 2, helps: (c) => c.cost >= 6 },
  };
  function builderCheck(ids, ruleId) {
    const cards = ids.map((id) => Sim.CARD_MAP[id]).filter(Boolean);
    const base = Events.validateDeck('standard', ids);
    const rule = BUILDER_RULES[ruleId];
    const ok = base.ok && (!rule || rule.check(cards));
    return { ok, problems: base.problems.concat(rule && cards.length && !rule.check(cards) ? [`Breaks the rule: ${rule.text}.`] : []) };
  }
  /** A legal deck for a builder rule, built greedily (the AI's deck, and a fallback). */
  function builderDeck(ruleId, seed) {
    const rand = rng(seed);
    const rule = BUILDER_RULES[ruleId];
    let deck = Sim.buildAiDeck(Sim.MAX_ARENA, rand);
    for (let i = 0; i < 12 && !builderCheck(deck, ruleId).ok; i++) deck = swapToward(deck, ruleId, rand);
    if (!builderCheck(deck, ruleId).ok) {
      // Last resort: build from helpers first
      const helpers = shuffle(BASE.filter((id) => rule.helps(Sim.CARD_MAP[id])), rand);
      deck = Events.loanerDeck('standard', seed);
      for (let i = 0; i < 8 && !builderCheck(deck, ruleId).ok; i++) {
        const out = deck.find((id) => !rule.helps(Sim.CARD_MAP[id]) && !Sim.CARD_MAP[id].winCondition) || deck[deck.length - 1];
        const inn = helpers.find((id) => !deck.includes(id) && !deck.some((d) => Sim.CARD_MAP[d].slug === Sim.CARD_MAP[id].slug));
        if (!inn) break;
        deck = deck.map((id) => (id === out ? inn : id));
      }
    }
    return deck;
  }
  function swapToward(deck, ruleId, rand) {
    const rule = BUILDER_RULES[ruleId];
    const out = shuffle(deck.filter((id) => !rule.helps(Sim.CARD_MAP[id]) && !Sim.CARD_MAP[id].winCondition), rand)[0] || deck[Math.floor(rand() * deck.length)];
    const slugs = new Set(deck.map((id) => Sim.CARD_MAP[id].slug));
    const inn = shuffle(BASE.filter((id) => rule.helps(Sim.CARD_MAP[id]) && !slugs.has(Sim.CARD_MAP[id].slug)), rand)[0];
    return inn ? deck.map((id) => (id === out ? inn : id)) : deck;
  }
  /** Three offers for the run deck: cards that move it toward the current rule (or any good card). */
  function builderOffers(deck, ruleId, seed) {
    const rand = rng(seed);
    const rule = BUILDER_RULES[ruleId];
    const slugs = new Set(deck.map((id) => Sim.CARD_MAP[id] && Sim.CARD_MAP[id].slug));
    const fits = BASE.filter((id) => !slugs.has(Sim.CARD_MAP[id].slug));
    const good = rule ? fits.filter((id) => rule.helps(Sim.CARD_MAP[id])) : fits;
    const pick = shuffle(good.length >= 3 ? good : fits, rand).slice(0, 3);
    return pick;
  }

  function freshRun() { return { active: false, wins: 0, losses: 0, lives: 0, step: 0, cp: 0, bestCp: 0, best: 0, completions: 0, runs: 0, week: 0, inst: 0, claimed: {}, deck: [], offers: [], swaps: 0 }; }
  function runState(P, id, now) {
    const def = RUN_MAP[id];
    if (!def) return null;
    let s = P.runs[id];
    if (!s) s = P.runs[id] = freshRun();
    const week = weekOf(now);
    if (s.week !== week && !s.active) { s.week = week; if (def.claim === 'week') s.claimed = {}; s.bestCp = 0; }
    return s;
  }
  function runUnlocked(P, id) {
    const def = RUN_MAP[id];
    if (!def) return false;
    if (!def.unlock) return true;
    const s = P.runs[def.unlock.run];
    return !!s && s.best >= def.unlock.best;
  }

  /** Start a run (no-op if one is active). Returns { ok, reason, cost } — the page takes `cost` gold. */
  function startRun(P, id, now, opts) {
    const def = RUN_MAP[id];
    const s = runState(P, id, now);
    if (!def || !s) return { ok: false, reason: 'Unknown challenge.' };
    if (s.active) return { ok: true, cost: 0, state: s };
    if (!runUnlocked(P, id)) return { ok: false, reason: def.unlock.text };
    const gold = opts && opts.gold != null ? Number(opts.gold) : Infinity;
    if (def.entry && gold < def.entry) return { ok: false, reason: `Needs ${def.entry} gold to enter.` };
    s.active = true;
    s.wins = 0; s.losses = 0; s.runs += 1; s.inst += 1;
    s.lives = def.lives || def.maxLosses;
    s.step = def.keepCheckpoint ? s.bestCp : 0;
    s.cp = s.step;
    if (def.claim === 'run') s.claimed = {};
    if (def.runDeck) {
      const own = cleanIds(opts && opts.deck);
      s.deck = Events.validateDeck('standard', own).ok ? own : Events.loanerDeck('standard', hash(`${id}-${now}`));
      s.swaps = 1;
      s.offers = builderOffers(s.deck, def.steps[0].rule, hash(`${id}-${s.inst}-0`));
    }
    return { ok: true, cost: def.entry || 0, state: s };
  }

  /** What the next match of an active run is. */
  function runNext(P, id) {
    const def = RUN_MAP[id];
    const s = P.runs[id];
    if (!def || !s || !s.active) return null;
    if (def.kind === 'tally') return { event: def.event, ai: def.ai(s.wins), level: def.level || 0, draft: def.draft || null, label: `Win ${s.wins + 1} of ${def.winsTarget}` };
    const step = def.steps[Math.min(s.step, def.steps.length - 1)];
    return { event: step.event, ai: step.ai, level: def.level || 0, rule: step.rule || null, label: `Step ${s.step + 1} of ${def.steps.length}` };
  }

  /** Deck Builder's Gauntlet: swap one run-deck card for one of the current offers. */
  function builderSwap(P, id, outId, inId, now) {
    const def = RUN_MAP[id];
    const s = P.runs[id];
    if (!def || !def.runDeck || !s || !s.active) return { ok: false, reason: 'No run.' };
    const rule = def.steps[s.step] && def.steps[s.step].rule;
    const valid = builderCheck(s.deck, rule).ok;
    if (valid && s.swaps <= 0) return { ok: false, reason: 'No free swaps left this round.' };
    if (!s.offers.includes(inId) || !s.deck.includes(outId)) return { ok: false, reason: 'Not an offered card.' };
    s.deck = s.deck.map((x) => (x === outId ? inId : x));
    if (valid) s.swaps -= 1;
    s.offers = builderOffers(s.deck, rule, hash(`${id}-${s.inst}-${s.step}-${s.deck.join()}-${now || 0}`));
    return { ok: true, check: builderCheck(s.deck, rule) };
  }

  function runReward(def, s, key, gold, label, out, extra) {
    if (s.claimed[key]) return;
    s.claimed[key] = 1;
    if (gold) out.rewards.push({ kind: 'gold', amount: gold, label });
    if (extra) {
      if (extra.chest) out.rewards.push({ kind: 'chest', amount: 1, label: `${def.name} chest` });
      if (extra.wild) out.rewards.push({ kind: 'wild', amount: extra.wild, label: `${def.name} Wild Shards` });
      if (extra.badge) out.rewards.push({ kind: 'modeBadge', id: extra.badge, label: `Badge: ${def.name}` });
    }
  }

  function settleRun(P, r, now) {
    const def = RUN_MAP[r.runId];
    const s = P.runs[r.runId];
    const out = { applied: true, rewards: [], info: null };
    if (!def || !s || !s.active) { out.info = { stale: true }; return out; }
    const win = r.result === 'win';
    const draw = r.result === 'draw';
    const info = { id: def.id, result: r.result, done: false, failed: false, before: { wins: s.wins, step: s.step } };
    const rk = (k) => (def.claim === 'run' ? `${s.inst}:${k}` : k);
    if (draw) { info.note = 'A draw doesn\'t count: play this match again.'; }
    else if (def.kind === 'tally') {
      if (win) {
        s.wins += 1;
        s.best = Math.max(s.best, s.wins);
        if (def.perWin && s.wins < def.winsTarget) runReward(def, s, rk(`w${s.wins}`), def.perWin[s.wins - 1] || 0, `${def.name}: win ${s.wins}`, out);
        if (def.milestones && def.milestones[s.wins]) runReward(def, s, rk(`m${s.wins}`), def.milestones[s.wins], `${def.name}: ${s.wins} wins`, out);
        if (s.wins >= def.winsTarget) {
          s.active = false; s.completions += 1; info.done = true;
          runReward(def, s, rk('final'), def.final.gold, `${def.name} complete!`, out, def.final);
        }
      } else {
        s.losses += 1;
        s.lives = Math.max(0, (def.maxLosses) - s.losses);
        if (s.losses >= def.maxLosses) { s.active = false; info.failed = true; }
      }
    } else {
      if (win) {
        s.step += 1;
        s.best = Math.max(s.best, s.step);
        if (def.checkpoints && def.checkpoints.includes(s.step)) {
          s.cp = s.step;
          info.checkpoint = s.step;
          if (def.keepCheckpoint) s.bestCp = Math.max(s.bestCp, s.step);
          if (def.restoreLife && s.lives < def.lives) { s.lives += 1; info.lifeBack = true; }
        }
        if (s.step < def.steps.length) runReward(def, s, rk(`s${s.step}`), (def.perStep && def.perStep[s.step - 1]) || 0, `${def.name}: step ${s.step}`, out);
        if (s.step >= def.steps.length) {
          s.active = false; s.completions += 1; info.done = true;
          runReward(def, s, rk('final'), def.final.gold, `${def.name} complete!`, out, def.final);
        } else if (def.runDeck) {
          s.swaps = 1;
          s.offers = builderOffers(s.deck, def.steps[s.step].rule, hash(`${def.id}-${s.inst}-${s.step}`));
        }
      } else {
        s.losses += 1;
        s.lives = Math.max(0, s.lives - 1);
        if (def.onLoss === 'checkpoint' && s.step > s.cp) { info.fellBack = s.step - s.cp; s.step = s.cp; }
        if (s.lives <= 0) { s.active = false; info.failed = true; }
      }
    }
    info.state = { wins: s.wins, losses: s.losses, lives: s.lives, step: s.step, active: s.active };
    out.info = info;
    return out;
  }

  function abandonRun(P, id) {
    const s = P.runs[id];
    if (!s || !s.active) return false;
    s.active = false;
    return true;
  }

  // ─── Duel (best of three) ────────────────────────────────────────────────

  const DUEL = { games: 3, need: 2, level: 11, win: { gold: 300, chest: true }, loss: { gold: 60 } };

  function startDuel(P, opts, now) {
    if (P.duel && P.duel.active) return { ok: false, reason: 'Finish or give up your current Duel first.' };
    const kind = opts && opts.kind === 'war' ? 'war' : 'duel';
    const decks = (opts && opts.decks || []).map((d) => cleanIds(d));
    const check = validateDeckSet(decks, 3);
    if (!check.ok) return { ok: false, reason: check.problems.join(' ') };
    const seed = hash(`duel-${now}-${decks.flat().join()}`);
    const rand = rng(seed);
    P.duel = {
      active: true, id: `duel-${now.toString(36)}-${seed.toString(36)}`, kind, ai: ['easy', 'normal', 'hard', 'insane'].includes(opts.ai) ? opts.ai : 'hard',
      decks, aiDecks: autoDeckSet(BASE, 3, seed + 1), warIdx: kind === 'war' ? (opts.warIdx || []).slice(0, 3) : [],
      opp: `${botName(rand)} (bot)`, wins: 0, losses: 0, games: [],
    };
    return { ok: true, duel: P.duel };
  }
  const usedBy = (D, who) => D.games.filter((g) => g.result !== 'draw').map((g) => g[who]);
  /** The bot's deck for the next game: an unused one, chosen from the duel id (not from your pick). */
  function duelAiDeck(D) {
    const left = [0, 1, 2].filter((i) => !usedBy(D, 'theirs').includes(i));
    const draws = D.games.filter((g) => g.result === 'draw');
    if (draws.length && left.includes(draws[draws.length - 1].theirs) && D.games[D.games.length - 1].result === 'draw') return D.games[D.games.length - 1].theirs;
    return left[hash(`${D.id}-${D.games.length}`) % left.length];
  }
  function duelDecksLeft(D) { return [0, 1, 2].filter((i) => !usedBy(D, 'mine').includes(i)); }

  function settleDuel(P, r, now) {
    const D = P.duel;
    const out = { applied: true, rewards: [], info: null };
    if (!D || !D.active) { out.info = { stale: true }; return out; }
    const mine = n0(r.deck, 2);
    const theirs = duelAiDeck(D);
    D.games.push({ mine, theirs, result: r.result });
    if (r.result === 'win') D.wins += 1;
    else if (r.result === 'loss') D.losses += 1;
    const info = { game: D.games.length, result: r.result, wins: D.wins, losses: D.losses, done: false, won: false, kind: D.kind };
    if (r.result === 'draw') info.note = 'Draw: replay this game with the same decks.';
    if (D.wins >= DUEL.need || D.losses >= DUEL.need) {
      D.active = false;
      info.done = true;
      info.won = D.wins >= DUEL.need;
      P.duelRecord.series += 1;
      if (info.won) P.duelRecord.won += 1;
      if (D.kind === 'duel') {
        const rw = info.won ? DUEL.win : DUEL.loss;
        out.rewards.push({ kind: 'gold', amount: rw.gold, label: info.won ? 'Duel won' : 'Duel played' });
        if (rw.chest) out.rewards.push({ kind: 'chest', amount: 1, label: 'Duel chest' });
      }
    }
    out.info = info;
    // Clan War Duel: every game counts for war medals (decks marked used for the day)
    if (D.kind === 'war' && P.clan) {
      const medals = r.result === 'win' ? CLAN.medals.duelWin : r.result === 'loss' ? CLAN.medals.duelLoss : 0;
      const wi = D.warIdx[mine];
      out.war = addMedals(P, medals, now, wi != null ? [wi] : []);
    }
    return out;
  }
  function abandonDuel(P, now) {
    const D = P.duel;
    if (!D || !D.active) return null;
    D.active = false;
    D.losses = DUEL.need;
    P.duelRecord.series += 1;
    return { done: true, won: false };
  }

  // ─── Tournaments (local brackets of bots) ────────────────────────────────

  const TOURNEY_EVENTS = ['standard', 'double', 'triple', 'rage', 'suddendeath', 'towerrush', 'rampup', 'mirror'];
  const PLACE_GOLD = { 1: 1200, 2: 600, 3: 300, 5: 150, 9: 60 };
  function cleanTourneyCfg(raw) {
    const r = raw && typeof raw === 'object' ? raw : {};
    return {
      name: cleanStr(r.name, 30) || 'My Tournament',
      event: TOURNEY_EVENTS.includes(r.event) ? r.event : 'standard',
      size: [4, 8, 16].includes(Number(r.size)) ? Number(r.size) : 8,
      level: [0, 9, 11, 14, 16].includes(Number(r.level)) ? Number(r.level) : 11,
      ai: ['easy', 'normal', 'hard', 'insane'].includes(r.ai) ? r.ai : 'normal',
    };
  }
  /** This week's "global" tournament config (the same for everyone; the bracket is local bots). */
  function globalTourney(now) {
    const w = weekOf(now);
    return { name: `Weekly Open #${w % 1000}`, event: TOURNEY_EVENTS[w % TOURNEY_EVENTS.length], size: 8, level: 11, ai: 'hard', week: w };
  }
  function cleanBracket(t) {
    const cfg = cleanTourneyCfg(t.cfg);
    const entrants = (Array.isArray(t.entrants) ? t.entrants : []).slice(0, 16).map((e) => ({ name: cleanStr(e && e.name, 24) || 'Bot', bot: !(e && e.bot === false), rating: n0(e && e.rating, 3000) }));
    if (entrants.length !== cfg.size) return null;
    const rounds = (Array.isArray(t.rounds) ? t.rounds : []).slice(0, 4).map((rd) => (Array.isArray(rd) ? rd : []).map((m) => ({ a: n0(m.a, 15), b: n0(m.b, 15), w: m.w == null ? null : n0(m.w, 15), sim: !!m.sim })));
    return { id: cleanStr(t.id, 30), cfg, global: !!t.global, week: n0(t.week), entrants, rounds, out: !!t.out, done: !!t.done, place: n0(t.place, 64), claimed: !!t.claimed };
  }
  function startTourney(P, cfgIn, now, opts) {
    if (P.tourney.active && !P.tourney.active.done) return { ok: false, reason: 'Finish or leave your current tournament first.' };
    const global = !!(opts && opts.global);
    const cfg = global ? globalTourney(now) : cleanTourneyCfg(cfgIn);
    if (global && P.tourney.globalWeeks[cfg.week] != null) return { ok: false, reason: 'You already played this week\'s Weekly Open.' };
    P.tourney.made += 1;
    const id = global ? `g${cfg.week}` : `p${P.tourney.made}`;
    const rand = rng(hash(`${id}-${now}`));
    const base = { easy: 900, normal: 1050, hard: 1250, insane: 1450 }[cfg.ai] || 1100;
    const entrants = [{ name: 'You', bot: false, rating: 0 }];
    while (entrants.length < cfg.size) entrants.push({ name: `${botName(rand)} (bot)`, bot: true, rating: Math.round(base + (rand() - 0.5) * 260) });
    const seeded = [entrants[0]].concat(shuffle(entrants.slice(1), rand));
    const first = [];
    for (let i = 0; i < seeded.length; i += 2) first.push({ a: i, b: i + 1, w: null, sim: false });
    P.tourney.active = { id, cfg, global, week: cfg.week || 0, entrants: seeded, rounds: [first], out: false, done: false, place: 0, claimed: false };
    if (global) P.tourney.globalWeeks[cfg.week] = 0; // entered (one attempt per week)
    return { ok: true, t: P.tourney.active };
  }
  const roundName = (size, r) => { const left = size >> r; return left === 2 ? 'Final' : left === 4 ? 'Semi-final' : left === 8 ? 'Quarter-final' : `Round of ${left}`; };
  /** Your current match: { opp, oppIdx, round, ai } or null. */
  function tourneyNext(P) {
    const T = P.tourney.active;
    if (!T || T.done || T.out) return null;
    const rd = T.rounds[T.rounds.length - 1];
    const m = rd.find((x) => (x.a === 0 || x.b === 0) && x.w == null);
    if (!m) return null;
    const oppIdx = m.a === 0 ? m.b : m.a;
    const opp = T.entrants[oppIdx];
    const ai = opp.rating < 1000 ? 'easy' : opp.rating < 1150 ? 'normal' : opp.rating < 1350 ? 'hard' : 'insane';
    return { opp, oppIdx, round: T.rounds.length - 1, roundName: roundName(T.cfg.size, T.rounds.length - 1), ai: T.cfg.ai === 'insane' ? 'insane' : ai };
  }
  // Bot vs bot: resolved from the ratings with a seeded roll (shown as "auto-resolved" in the bracket)
  function resolveBots(T) {
    const rd = T.rounds[T.rounds.length - 1];
    rd.forEach((m, i) => {
      if (m.w != null || m.a === 0 || m.b === 0) return;
      const ra = T.entrants[m.a].rating;
      const rb = T.entrants[m.b].rating;
      const pa = 1 / (1 + Math.pow(10, (rb - ra) / 400));
      m.w = rng(hash(`${T.id}-${T.rounds.length}-${i}`))() < pa ? m.a : m.b;
      m.sim = true;
    });
  }
  function advance(T) {
    const rd = T.rounds[T.rounds.length - 1];
    if (rd.some((m) => m.w == null)) return;
    if (rd.length === 1) { T.done = true; return; }
    const next = [];
    for (let i = 0; i < rd.length; i += 2) next.push({ a: rd[i].w, b: rd[i + 1].w, w: null, sim: false });
    T.rounds.push(next);
  }
  function placeFor(T) {
    // Placement: 1 for the champion; otherwise by the round you went out in (2, 3-4, 5-8, 9-16)
    const total = Math.log2(T.cfg.size);
    let reached = 0;
    T.rounds.forEach((rd, i) => { if (rd.some((m) => m.a === 0 || m.b === 0)) reached = i; });
    const last = T.rounds[reached].find((m) => m.a === 0 || m.b === 0);
    if (reached === total - 1 && last.w === 0) return 1;
    return (T.cfg.size >> (reached + 1)) + 1;
  }
  function settleTourney(P, r, now) {
    const T = P.tourney.active;
    const out = { applied: true, rewards: [], info: null };
    if (!T || T.done || T.out) { out.info = { stale: true }; return out; }
    const nx = tourneyNext(P);
    if (!nx) { out.info = { stale: true }; return out; }
    if (r.result === 'draw') { out.info = { note: 'Draw: the match is replayed.', round: nx.roundName }; return out; }
    const rd = T.rounds[T.rounds.length - 1];
    const m = rd.find((x) => (x.a === 0 || x.b === 0) && x.w == null);
    m.w = r.result === 'win' ? 0 : nx.oppIdx;
    resolveBots(T);
    advance(T);
    if (r.result !== 'win') {
      T.out = true;
      // Play the rest of the bracket out so the champion is known
      while (!T.done) { resolveBots(T); advance(T); }
    }
    const info = { round: nx.roundName, result: r.result, opp: nx.opp.name };
    if (T.out || T.done) {
      T.done = true;
      T.place = placeFor(T);
      info.place = T.place;
      info.finished = true;
      P.tourney.history.push({ id: T.id, name: T.cfg.name, place: T.place, size: T.cfg.size, at: now, global: T.global });
      if (P.tourney.history.length > 20) P.tourney.history.shift();
      if (T.global) {
        P.tourney.globalWeeks[T.week] = T.place;
        if (!T.claimed) {
          T.claimed = true;
          const gold = PLACE_GOLD[T.place] || 0;
          if (gold) out.rewards.push({ kind: 'gold', amount: gold, label: `${T.cfg.name}: place ${T.place}` });
          if (T.place === 1) out.rewards.push({ kind: 'chest', amount: 1, label: 'Tournament champion chest' });
        }
      }
    } else resolveBots(T);
    out.info = info;
    return out;
  }
  function leaveTourney(P, now) {
    const T = P.tourney.active;
    if (!T || T.done) { P.tourney.active = null; return null; }
    // Leaving = losing your current match
    const res = settleTourney(P, { result: 'loss' }, now);
    P.tourney.active = null;
    return res;
  }
  function saveTourneyPreset(P, cfg) {
    const c = cleanTourneyCfg(cfg);
    P.tourney.presets = P.tourney.presets.filter((p) => p.name !== c.name).concat([c]).slice(-6);
    return c;
  }

  // ─── Clan war (offline: bot clanmates, simulated rival clans) ────────────

  const CLAN = {
    badges: ['🛡️', '🐺', '🦅', '🐉', '⚙️', '🔥', '🌙', '⚓'],
    medals: { battleWin: 200, battleLoss: 100, duelWin: 250, duelLoss: 100, boatTower: 120, boatKing: 200 },
    decksPerDay: 4,
    placeGold: [800, 500, 350, 250, 150],
    members: 4,
    rivals: 4,
  };
  const CLAN_WORDS = ['Iron', 'Ember', 'Storm', 'Frost', 'Gear', 'Night', 'Tide', 'Stone', 'Copper', 'Thunder'];
  const CLAN_NOUNS = ['Wolves', 'Legion', 'Crew', 'Guard', 'Pact', 'Order', 'Raiders', 'Circle', 'Fleet', 'Hammers'];
  function cleanClan(c) {
    const out = {
      name: cleanStr(c.name, 24) || 'My Clan', badge: CLAN.badges.includes(c.badge) ? c.badge : CLAN.badges[0], created: n0(c.created), seed: n0(c.seed) || 1,
      warDecks: (Array.isArray(c.warDecks) ? c.warDecks : []).slice(0, 4).map((d) => cleanIds(d)),
      war: { week: n0(c.war && c.war.week), medals: n0(c.war && c.war.medals), battles: n0(c.war && c.war.battles), day: Math.floor(Number(c.war && c.war.day)) || -1, used: [], boats: {} },
      history: (Array.isArray(c.history) ? c.history : []).slice(-12).map((h) => ({ week: n0(h.week), place: n0(h.place, 9), clanMedals: n0(h.clanMedals), you: n0(h.you), eligible: !!h.eligible, claimed: !!h.claimed })),
      training: n0(c.training),
    };
    if (c.war && Array.isArray(c.war.used)) out.war.used = c.war.used.map((x) => n0(x, 3)).filter((x, i, a) => a.indexOf(x) === i).slice(0, 4);
    if (c.war && c.war.boats && typeof c.war.boats === 'object') Object.keys(c.war.boats).slice(0, 8).forEach((k) => { out.war.boats[cleanStr(k, 20)] = n0(c.war.boats[k], 9); });
    while (out.warDecks.length < 4) out.warDecks.push([]);
    return out;
  }
  function createClan(P, name, badge, now) {
    const clean = cleanStr(name, 24);
    if (clean.length < 3) return { ok: false, reason: 'A clan name needs at least 3 characters.' };
    P.clan = cleanClan({ name: clean, badge, created: now, seed: hash(`${clean}-${now}`) || 1 });
    P.clan.war.week = weekOf(now);
    return { ok: true, clan: P.clan };
  }
  function clanMembers(C) {
    const rand = rng(C.seed);
    return Array.from({ length: CLAN.members }, () => ({ name: `${botName(rand)} (bot)`, pace: 260 + Math.floor(rand() * 340) }));
  }
  function rivalClans(C, week) {
    const rand = rng(hash(`rivals-${C.seed}-${week}`));
    return Array.from({ length: CLAN.rivals }, (_, i) => ({
      id: `r${i}`,
      name: `${CLAN_WORDS[Math.floor(rand() * CLAN_WORDS.length)]} ${CLAN_NOUNS[Math.floor(rand() * CLAN_NOUNS.length)]}`,
      badge: CLAN.badges[Math.floor(rand() * CLAN.badges.length)],
      pace: 1100 + Math.floor(rand() * 900), // simulated medals per war day
      seed: Math.floor(rand() * 2147483647),
    }));
  }
  // Simulated medals: a seeded amount per elapsed war day (both bots and rivals; labelled simulated)
  function simMedals(seed, week, pace, daysDone) {
    let total = 0;
    for (let d = 0; d < daysDone; d++) total += Math.round(pace * (0.6 + 0.8 * rng(hash(`${seed}-${week}-${d}`))()));
    return total;
  }
  function warDaysDone(now) {
    const w = weekOf(now);
    const start = Events.weekStart(w);
    return clamp(Math.floor((now - start) / DAY_MS) + 1, 1, 7); // today counts as in progress (a full day's pace)
  }
  /** The war week (archives the last week, with your eligibility, when a new one starts). */
  function warState(P, now) {
    const C = P.clan;
    if (!C) return null;
    const week = weekOf(now);
    if (C.war.week !== week) {
      if (C.war.week) {
        const st = standings(C, C.war.week, 7);
        const mine = st.find((x) => x.mine);
        C.history.push({ week: C.war.week, place: st.indexOf(mine) + 1, clanMedals: mine.medals, you: C.war.medals, eligible: C.war.battles > 0, claimed: false });
        if (C.history.length > 12) C.history.shift();
      }
      C.war = { week, medals: 0, battles: 0, day: dayOf(now), used: [], boats: {} };
    }
    const day = dayOf(now);
    if (C.war.day !== day) { C.war.day = day; C.war.used = []; C.war.boats = {}; }
    return C.war;
  }
  function standings(C, week, days, mineMedals) {
    const members = clanMembers(C);
    const botTotal = members.reduce((s, m, i) => s + simMedals(C.seed + i, week, m.pace, days), 0);
    const you = mineMedals != null ? mineMedals : (C.war.week === week ? C.war.medals : 0);
    const list = rivalClans(C, week).map((r) => ({ id: r.id, name: r.name, badge: r.badge, medals: simMedals(r.seed, week, r.pace, days), mine: false }));
    list.push({ id: 'mine', name: C.name, badge: C.badge, medals: you + botTotal, you, bots: botTotal, mine: true });
    return list.sort((a, b) => b.medals - a.medals);
  }
  function clanView(P, now) {
    const C = P.clan;
    if (!C) return null;
    const war = warState(P, now);
    const days = warDaysDone(now);
    const members = clanMembers(C).map((m, i) => ({ ...m, medals: simMedals(C.seed + i, war.week, m.pace, days) }));
    return { clan: C, war, members, standings: standings(C, war.week, days), decksLeft: [0, 1, 2, 3].filter((i) => !war.used.includes(i)), day: days };
  }
  function addMedals(P, medals, now, decksUsed) {
    const war = warState(P, now);
    war.medals += medals;
    war.battles += 1;
    (decksUsed || []).forEach((i) => { if (!war.used.includes(i)) war.used.push(i); });
    return { medals, total: war.medals };
  }
  function setWarDecks(P, decks) {
    if (!P.clan) return { ok: false, reason: 'No clan.' };
    const clean = (Array.isArray(decks) ? decks : []).map((d) => cleanIds(d));
    const v = validateDeckSet(clean, 4);
    if (!v.ok) return { ok: false, reason: v.problems.join(' ') };
    P.clan.warDecks = clean;
    return { ok: true };
  }
  function warDecksReady(P) { return !!P.clan && validateDeckSet(P.clan.warDecks, 4).ok; }
  /** A rival's boat for this war week: a fixed defensive layout (towers + permanent buildings). */
  const BOAT_DEFS = ['boltturret', 'infernospire', 'flaktower', 'mortarbunker', 'teslapit', 'boltturret'];
  function boatLayout(P, rivalId, now) {
    const C = P.clan;
    const week = weekOf(now);
    const rand = rng(hash(`boat-${C ? C.seed : 1}-${rivalId}-${week}`));
    const spots = shuffle([[4, 9.6], [14, 9.6], [9, 7.4], [6.5, 11.2], [11.5, 11.2], [9, 10.4]], rand);
    const n = 3 + Math.floor(rand() * 3);
    return spots.slice(0, n).map(([x, y]) => ({ card: BOAT_DEFS[Math.floor(rand() * BOAT_DEFS.length)], x, y }));
  }

  /**
   * Apply a clan match. kind: 'battle' (one war deck), 'boat' (one war deck, medals per tower),
   * 'training' (no medals). Returns { applied, info, rewards }.
   */
  function settleClan(P, r, now) {
    const out = { applied: true, rewards: [], info: null };
    if (!P.clan) { out.info = { stale: true }; return out; }
    const war = warState(P, now);
    if (r.kind === 'training') { P.clan.training += 1; out.info = { kind: 'training', note: 'Training battle: no medals, no war standing.' }; return out; }
    let medals = 0;
    if (r.kind === 'battle') medals = r.result === 'win' ? CLAN.medals.battleWin : CLAN.medals.battleLoss;
    if (r.kind === 'boat') {
      const towers = n0(r.towersDestroyed, 3);
      medals = towers * CLAN.medals.boatTower + (r.result === 'win' ? CLAN.medals.boatKing : 0);
      war.boats[r.rival] = Math.max(war.boats[r.rival] || 0, towers);
    }
    if (r.abandoned) medals = 0;
    const res = addMedals(P, medals, now, r.deck != null ? [n0(r.deck, 3)] : []);
    out.info = { kind: r.kind, medals, total: res.total };
    return out;
  }
  function claimWar(P, week) {
    const C = P.clan;
    const h = C && C.history.find((x) => x.week === week);
    if (!h || h.claimed) return { ok: false, rewards: [] };
    h.claimed = true;
    if (!h.eligible) return { ok: true, rewards: [{ kind: 'note', label: 'You didn\'t battle in that war, so there is no reward (the rules say at least one war battle).' }] };
    const gold = CLAN.placeGold[h.place - 1] || 0;
    const rewards = [{ kind: 'gold', amount: gold, label: `Clan war week ${h.week % 1000}: place ${h.place}` }];
    if (h.place === 1) rewards.push({ kind: 'chest', amount: 1, label: 'War winners\' chest' });
    return { ok: true, rewards };
  }

  // ─── Merge Tactics and Siege Chess results ───────────────────────────────
  // Both have their own simulations (shared/merge-tactics.js, shared/siege-chess.js); only the
  // result is recorded here. Rewards: a few paid games a day; leaving mid-game counts once.
  const MERGE = { gold: { 1: 250, 2: 120, 3: 60 }, played: 25, dailyPaid: 5 };
  const SIEGE = { win: { easy: 60, normal: 120, hard: 200 }, draw: 30, dailyPaid: 5 };
  function paidToday(box, now, cap) {
    const day = dayOf(now);
    if (box.daily.day !== day) box.daily = { day, n: 0 };
    if (box.daily.n >= cap) return false;
    box.daily.n += 1;
    return true;
  }
  function settleMerge(P, r, now) {
    const M = P.merge;
    const size = clamp(Math.floor(Number(r.size) || 4), 2, 8);
    const place = r.abandoned ? size : clamp(Math.floor(Number(r.place) || size), 1, size);
    const out = { applied: true, rewards: [], info: { place, size } };
    M.played += 1;
    M.places[place] = (M.places[place] || 0) + 1;
    if (place === 1) M.firsts += 1;
    if (place <= 2) M.top2 += 1;
    if (!M.bestPlace || place < M.bestPlace) M.bestPlace = place;
    if (!r.abandoned && paidToday(M, now, MERGE.dailyPaid)) {
      // Rewards scale with lobby size: 1st/2nd/3rd in a 4-player game; smaller lobbies pay less
      const scale = size / 4;
      const gold = Math.round((MERGE.gold[place] || MERGE.played) * Math.min(1.5, scale));
      out.rewards.push({ kind: 'gold', amount: gold, label: `Merge Tactics: place ${place} of ${size}` });
      if (place === 1 && size >= 4) out.rewards.push({ kind: 'chest', amount: 1, label: 'Merge Tactics win chest' });
    } else if (!r.abandoned) out.rewards.push({ kind: 'note', label: `Daily Merge Tactics rewards used (${MERGE.dailyPaid} games). Records still count.` });
    return out;
  }
  function settleSiege(P, r, now) {
    const Q = P.siege;
    const diff = ['easy', 'normal', 'hard'].includes(r.difficulty) ? r.difficulty : 'normal';
    const out = { applied: true, rewards: [], info: { result: r.result, difficulty: diff, turns: n0(r.turns, 99) } };
    Q.played += 1;
    if (r.result === 'win') { Q.wins += 1; const t = n0(r.turns, 99); if (!Q.best[diff] || t < Q.best[diff]) Q.best[diff] = t; }
    else if (r.result === 'draw') Q.draws += 1;
    else Q.losses += 1;
    if (!r.abandoned && r.result !== 'loss' && paidToday(Q, now, SIEGE.dailyPaid)) {
      out.rewards.push({ kind: 'gold', amount: r.result === 'win' ? SIEGE.win[diff] : SIEGE.draw, label: `Siege Chess ${r.result === 'win' ? 'win' : 'draw'} (${diff})` });
    }
    return out;
  }

  // ─── Weekly Spotlight event ──────────────────────────────────────────────
  // One library mode is the week's event, with its own win milestones. It is the same mode with
  // the same rules (the permanent entry stays playable); only the milestone track is extra.
  const SPOTLIGHT = [
    { event: 'double', name: 'Double-Elixir Event' },
    { event: 'tripledraft', name: 'Draft Event: Triple Draft' },
    { event: 'backline', name: 'Special Arena Event: Back-Line Arena' },
    { event: 'rage', name: 'Rage Event' },
    { event: 'megadraft', name: 'Draft Event: Mega Draft' },
    { event: 'touchdown', name: 'Touchdown Event' },
    { event: 'rampup', name: 'Ramp-Up Event' },
    { event: 'capture', name: 'Capture the Point Event' },
    { event: 'triple', name: 'Triple-Elixir Event' },
    { event: 'heist', name: 'Heist Event' },
    { event: 'classic', name: 'Classic Decks Event' },
    { event: 'treasure', name: 'Treasure Hunt Event' },
  ];
  const SPOT_MILESTONES = [{ wins: 2, gold: 150 }, { wins: 5, gold: 300, chest: true }, { wins: 8, gold: 400, wild: 2 }];
  function spotlight(now) {
    const w = weekOf(now);
    const s = SPOTLIGHT[((w % SPOTLIGHT.length) + SPOTLIGHT.length) % SPOTLIGHT.length];
    return { ...s, week: w, endsAt: Events.weekStart(w + 1), milestones: SPOT_MILESTONES };
  }
  function spotlightState(P, now) {
    const sp = spotlight(now);
    if (P.spotlight.week !== sp.week) P.spotlight = { week: sp.week, wins: 0, claimed: {} };
    return P.spotlight;
  }
  /** A won event match: counts for the Spotlight if it is this week's mode (once per match id). */
  function spotlightWin(P, matchId, eventId, now) {
    const sp = spotlight(now);
    const out = { applied: false, rewards: [] };
    if (eventId !== sp.event || !matchId || P.settled.includes(`sp:${matchId}`)) return out;
    P.settled.push(`sp:${matchId}`);
    if (P.settled.length > SETTLED_KEEP) P.settled.splice(0, P.settled.length - SETTLED_KEEP);
    const st = spotlightState(P, now);
    st.wins += 1;
    out.applied = true;
    out.wins = st.wins;
    SPOT_MILESTONES.forEach((m) => {
      const k = `w${m.wins}`;
      if (st.wins < m.wins || st.claimed[k]) return;
      st.claimed[k] = 1;
      out.rewards.push({ kind: 'gold', amount: m.gold, label: `${sp.name}: ${m.wins} wins` });
      if (m.chest) out.rewards.push({ kind: 'chest', amount: 1, label: `${sp.name} chest` });
      if (m.wild) out.rewards.push({ kind: 'wild', amount: m.wild, label: `${sp.name} Wild Shards` });
    });
    return out;
  }

  // ─── One entry point for every mode's match result ───────────────────────
  //
  // meta = { kind: 'ranked'|'run'|'duel'|'tourney'|'clan', ... } as stored when the match began.
  // r = { matchId, result, abandoned, towersDestroyed, ... }.

  function beginMatch(P, matchId, meta) {
    const stale = P.pending && P.pending.matchId !== matchId ? resolvePending(P, Date.now()) : null;
    P.pending = { matchId: String(matchId), meta: { ...meta }, engaged: false };
    return stale;
  }
  function markEngaged(P, matchId) { if (P.pending && P.pending.matchId === matchId) P.pending.engaged = true; }
  function resolvePending(P, now) {
    const pd = P.pending;
    P.pending = null;
    if (!pd || !pd.engaged) return null;
    return settle(P, pd.meta, { matchId: pd.matchId, result: 'loss', abandoned: true }, now);
  }

  const MODE_LABEL = { ranked: 'Ranked', run: 'Challenge', duel: 'Duel', tourney: 'Tournament', clan: 'Clan war', merge: 'Merge Tactics', siege: 'Siege Chess' };
  function settle(P, meta, r, now) {
    const out = { applied: false, rewards: [], info: null, kind: meta && meta.kind };
    if (!meta || !r || !markSettled(P, r.matchId)) return out;
    let res;
    switch (meta.kind) {
      case 'ranked': res = settleRanked(P, { ...r, oppRating: meta.oppRating, oppName: meta.opp, ladder: meta.ladder }, now); break;
      case 'run': res = settleRun(P, { ...r, runId: meta.id }, now); break;
      case 'duel': res = settleDuel(P, { ...r, deck: meta.deck }, now); break;
      case 'tourney': res = settleTourney(P, r, now); break;
      case 'clan': res = settleClan(P, { ...r, kind: meta.clanKind, deck: meta.deck, rival: meta.rival }, now); break;
      case 'merge': res = settleMerge(P, { ...r, size: r.size || meta.size }, now); r = { ...r, result: res.info.place === 1 ? 'win' : 'loss' }; break;
      case 'siege': res = settleSiege(P, { ...r, difficulty: r.difficulty || meta.difficulty }, now); break;
      default: return out;
    }
    Object.assign(out, res, { applied: true, kind: meta.kind });
    const key = meta.kind === 'run' ? `run:${meta.id}` : meta.kind === 'clan' ? `clan:${meta.clanKind}` : meta.kind === 'ranked' && meta.ladder === 'duo' ? 'duoRanked' : meta.kind;
    const s = stat(P, key);
    s.played += 1;
    if (r.result === 'win') s.wins += 1; else if (r.result === 'loss') s.losses += 1;
    if (meta.kind === 'ranked') s.best = Math.max(s.best, ladderOf(P, meta.ladder).peak);
    if (meta.kind === 'run') s.best = Math.max(s.best, (P.runs[meta.id] || {}).best || 0);
    const label = meta.kind === 'run' ? (RUN_MAP[meta.id] || {}).name : meta.kind === 'ranked' && meta.ladder === 'duo' ? '2v2 League' : MODE_LABEL[meta.kind];
    const text = meta.kind === 'ranked' ? `${res.delta >= 0 ? '+' : ''}${res.delta} rating vs ${meta.opp || 'bot'}` : meta.kind === 'clan' ? `${(res.info && res.info.medals) || 0} medals (${meta.clanKind})`
      : meta.kind === 'merge' ? `place ${res.info.place} of ${res.info.size}${r.abandoned ? ' (left)' : ''}` : meta.kind === 'siege' ? `${res.info.difficulty} AI, ${res.info.turns} turns${r.abandoned ? ' (left)' : ''}` : r.abandoned ? 'abandoned' : '';
    logHistory(P, now, label || meta.kind, r.result, text);
    return out;
  }

  return {
    VERSION, freshProgress, normalizeProgress, seasonOf, seasonName, seasonEndsAt,
    validateDeckSet, autoDeckSet,
    RANKED, DIVISIONS, DIV_MAP, rankOf, rankedState, rankedOpponent, claimSeason,
    RUNS, RUN_MAP, BUILDER_RULES, builderCheck, builderDeck, builderOffers, builderSwap, runState, runUnlocked, startRun, runNext, abandonRun,
    DUEL, startDuel, duelAiDeck, duelDecksLeft, abandonDuel,
    TOURNEY_EVENTS, PLACE_GOLD, cleanTourneyCfg, globalTourney, startTourney, tourneyNext, leaveTourney, saveTourneyPreset, roundName,
    CLAN, createClan, clanView, clanMembers, rivalClans, warState, setWarDecks, warDecksReady, boatLayout, claimWar,
    beginMatch, markEngaged, resolvePending, settle, MERGE, SIEGE,
    SPOTLIGHT, SPOT_MILESTONES, spotlight, spotlightState, spotlightWin,
  };
});
