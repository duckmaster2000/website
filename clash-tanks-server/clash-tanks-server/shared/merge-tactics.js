/*
 * Merge Tactics: a round-based auto-battler (added 2026-10-24). Its own simulation: nothing here
 * runs through the real-time battle engine, and nothing here changes a card in your collection.
 *
 * A game has 2-8 players (default 4: you and three bots). Each round:
 *   deploy  every player gets elixir, a shop of 4 units drawn from a SHARED pool, a bench and a
 *           board. Buy, sell, refresh, place. Three copies of a unit at the same star level merge
 *           into one unit a star higher (max 3★). Traits (Tank, Ranger, ...) power up at thresholds.
 *   battle  players are paired; each pair's boards fight automatically on an 8×5 grid. The loser's
 *           Ruler takes damage. A Ruler at 0 health is eliminated. Last Ruler standing wins.
 *
 * Shared pool: every unit has a fixed number of copies. Offers in a shop are reserved from the
 * pool until bought or rerolled, so the same copy can never be bought twice, and a unit that one
 * player hoards becomes rarer for everyone. Invariant (tested): pool + shops + owned copies is
 * constant for each unit.
 *
 * Pure and deterministic from the seed (tests replay whole games). The page draws it
 * (prototype_merge.js) and the bots play through botDeploy().
 */
(function (root, factory) {
  const isNode = typeof module === 'object' && module.exports;
  const sim = isNode ? require('./clash-sim') : root && root.ClashSim;
  const api = factory(sim);
  if (isNode) module.exports = api;
  if (root) root.MergeTactics = api;
})(typeof window !== 'undefined' ? window : null, function (Sim) {
  'use strict';

  const ROWS = 4;           // rows per player (the battle grid is 8 rows: theirs on top, yours below)
  const COLS = 5;
  const BENCH = 5;
  const SHOP = 4;
  const MAX_STARS = 3;
  const RULER_HP = 20;
  const MAX_ELIXIR = 12;
  const BATTLE_SECS = 30;
  const TICK = 0.1;
  const STAR_MULT = [0, 1, 1.8, 3.2];
  const COPIES = { 1: 10, 2: 8, 3: 6, 4: 4 };

  // Units: [card id, tier (= cost), traits, hp, damage, attack interval s, range (cells), speed (cells/s), splash]
  const ROSTER_DEF = [
    ['brawler', 1, ['tank'], 650, 60, 1.2, 1, 1.0],
    ['junkpack', 1, ['swarm'], 440, 55, 1.0, 1, 1.3],
    ['voltbug', 1, ['elemental', 'ranger'], 300, 42, 1.0, 3, 1.1],
    ['flakgunner', 1, ['ranger'], 330, 46, 0.9, 3, 1.0],
    ['crickethop', 1, ['assassin', 'swarm'], 300, 52, 0.9, 1, 1.5],
    ['scrapbots', 2, ['swarm', 'tank'], 580, 50, 1.1, 1, 1.1],
    ['shieldknight', 2, ['tank'], 840, 72, 1.2, 1, 1.0],
    ['medicbot', 2, ['support'], 460, 32, 1.2, 3, 1.0],
    ['phantomrider', 2, ['assassin'], 390, 96, 1.0, 1, 1.6],
    ['cryocaster', 2, ['elemental', 'support'], 390, 52, 1.2, 3, 1.0],
    ['flarepod', 3, ['ranger', 'elemental'], 370, 72, 1.3, 3, 0.9, 0.9],
    ['guardian', 3, ['tank', 'support'], 1020, 62, 1.3, 1, 0.9],
    ['wolfpack', 3, ['swarm', 'assassin'], 620, 76, 0.9, 1, 1.5],
    ['siphonpriest', 3, ['support', 'ranger'], 490, 66, 1.1, 3, 1.0],
    ['raylance', 4, ['ranger'], 430, 150, 1.6, 4, 0.9],
    ['rocktitan', 4, ['tank'], 1800, 110, 1.6, 1, 0.8],
    ['teslatank', 4, ['elemental', 'tank'], 1120, 92, 1.4, 2, 0.8, 0.9],
  ];
  const ROSTER = ROSTER_DEF.map(([id, tier, traits, hp, dmg, cd, range, speed, splash]) => {
    const c = Sim.CARD_MAP[id] || { name: id, icon: '?' };
    return { id, name: c.name, icon: c.icon, tier, traits, hp, dmg, cd, range, speed, splash: splash || 0 };
  });
  const UNIT = Object.fromEntries(ROSTER.map((u) => [u.id, u]));

  // Traits: counted by DIFFERENT units on your board that have them
  const TRAITS = {
    tank: { name: 'Tank', icon: '🛡️', steps: [2, 4], text: ['Tanks +20% health', 'Tanks +45% health'] },
    ranger: { name: 'Ranger', icon: '🏹', steps: [2, 4], text: ['Rangers attack 20% faster', 'Rangers attack 45% faster'] },
    assassin: { name: 'Assassin', icon: '🗡️', steps: [2, 3], text: ['Assassins leap to the enemy back row and deal +30% damage', '… and +60% damage'] },
    swarm: { name: 'Swarm', icon: '🐜', steps: [2, 4], text: ['Swarm units +25% damage', 'Swarm units +60% damage'] },
    support: { name: 'Support', icon: '💚', steps: [2, 3], text: ['All your units heal 1.5% of max health per second', '… 3% per second'] },
    elemental: { name: 'Elemental', icon: '❄️', steps: [2, 3], text: ['Elemental hits slow the target by 25% for 2 s', '… by 45%'] },
  };

  const RULERS = [
    { id: 'banker', name: 'Banker Queen', icon: '👑', text: '+1 elixir every round.' },
    { id: 'warlord', name: 'Warlord', icon: '⚔️', text: 'Your units have +10% health.' },
    { id: 'scout', name: 'Scout King', icon: '🔭', text: 'Your first shop refresh each round is free.' },
    { id: 'warden', name: 'Iron Warden', icon: '🧱', text: 'You take 2 less damage when you lose a round (min 1).' },
  ];
  const RULER_MAP = Object.fromEntries(RULERS.map((r) => [r.id, r]));

  // Match-wide modifiers (shown before the first round; one per game, or none)
  const MODIFIERS = [
    { id: 'none', name: 'Standard', icon: '⚖️', text: 'No modifier.' },
    { id: 'rich', name: 'Gold Rush', icon: '💰', text: 'Everyone gets +1 elixir each round.' },
    { id: 'bigboard', name: 'Big Board', icon: '🗺️', text: 'Everyone can field one more unit.' },
    { id: 'glass', name: 'Glass Cannons', icon: '🔪', text: 'All units deal 30% more damage and have 20% less health.' },
    { id: 'freeroll', name: 'Free Rolls', icon: '🎲', text: 'The first refresh each round is free for everyone.' },
  ];
  const MOD_MAP = Object.fromEntries(MODIFIERS.map((m) => [m.id, m]));

  const ODDS = [ // tier weights by round
    { upTo: 2, w: [75, 25, 0, 0] },
    { upTo: 4, w: [50, 35, 15, 0] },
    { upTo: 6, w: [35, 35, 25, 5] },
    { upTo: 99, w: [25, 30, 30, 15] },
  ];

  // The seed is scrambled first so nearby seeds (1, 2, 3 …) start far apart
  function rngState(seed) { let h = (seed >>> 0) ^ 0x9e3779b9; h = Math.imul(h ^ (h >>> 16), 0x85ebca6b); h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35); return { s: ((h ^ (h >>> 16)) >>> 0) || 1 }; }
  function rand(g) {
    // mulberry32 on the game's own state (so a saved game continues identically)
    let t = (g.rs.s = (g.rs.s + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function boardCap(g, round) {
    return Math.min(8, 2 + Math.floor(round / 2) + (g.modifier === 'bigboard' ? 1 : 0));
  }
  function income(g, p) {
    return 4 + Math.min(3, Math.floor(g.round / 3)) + (g.modifier === 'rich' ? 1 : 0) + (p.ruler === 'banker' ? 1 : 0);
  }
  function sellValue(u) { return UNIT[u.id].tier * Math.pow(3, u.stars - 1) - (u.stars > 1 ? 1 : 0); }
  function copiesIn(u) { return Math.pow(3, u.stars - 1); }

  /**
   * New game. o: { seed, size (2-8, default 4), names: [..], human: index of the human (default 0,
   * -1 for an all-bot game), modifier: id | 'random' (default) | 'none', rulers: { index: rulerId } }
   */
  function createGame(o) {
    const opts = o || {};
    const size = clamp(Math.floor(Number(opts.size) || 4), 2, 8);
    const g = {
      v: 1, seed: (opts.seed >>> 0) || 1, rs: rngState(opts.seed), round: 0, phase: 'deploy', size,
      pool: Object.fromEntries(ROSTER.map((u) => [u.id, COPIES[u.tier] + (size > 4 ? 2 * (size - 4) : 0)])),
      players: [], modifier: 'none', nextUid: 1, log: [], battles: [], done: false, human: opts.human == null ? 0 : opts.human,
    };
    const mod = opts.modifier || 'random';
    g.modifier = mod === 'random' ? MODIFIERS[Math.floor(rand(g) * MODIFIERS.length)].id : MOD_MAP[mod] ? mod : 'none';
    const names = Array.isArray(opts.names) ? opts.names : [];
    for (let i = 0; i < size; i++) {
      const bot = i !== g.human;
      const ruler = (opts.rulers && RULER_MAP[opts.rulers[i]]) ? opts.rulers[i] : RULERS[Math.floor(rand(g) * RULERS.length)].id;
      g.players.push({ idx: i, name: names[i] || (bot ? `Bot ${i + 1}` : 'You'), bot, ruler, hp: RULER_HP, elixir: 0, board: [], bench: Array(BENCH).fill(null), shop: Array(SHOP).fill(null), freeRoll: false, alive: true, place: 0, wins: 0, streak: 0, lastOpp: -1 });
    }
    startRound(g);
    return g;
  }

  function tierFor(g) {
    const w = ODDS.find((x) => g.round <= x.upTo).w;
    let r = rand(g) * w.reduce((s, x) => s + x, 0);
    for (let i = 0; i < 4; i++) { r -= w[i]; if (r < 0) return i + 1; }
    return 1;
  }
  // One offer from the pool (reserved: it leaves the pool until bought or rerolled)
  function drawOffer(g) {
    for (let tries = 0; tries < 12; tries++) {
      const tier = tierFor(g);
      const cands = ROSTER.filter((u) => u.tier === tier && g.pool[u.id] > 0);
      if (!cands.length) continue;
      let r = rand(g) * cands.reduce((s, u) => s + g.pool[u.id], 0);
      for (const u of cands) { r -= g.pool[u.id]; if (r < 0) { g.pool[u.id]--; return u.id; } }
    }
    const any = ROSTER.filter((u) => g.pool[u.id] > 0);
    if (!any.length) return null;
    const u = any[Math.floor(rand(g) * any.length)];
    g.pool[u.id]--;
    return u.id;
  }
  function returnShop(g, p) { p.shop.forEach((id, i) => { if (id) { g.pool[id]++; p.shop[i] = null; } }); }
  function rollShop(g, p) {
    returnShop(g, p);
    for (let i = 0; i < SHOP; i++) p.shop[i] = drawOffer(g);
  }

  function startRound(g) {
    g.round += 1;
    g.phase = 'deploy';
    g.battles = [];
    g.players.forEach((p) => {
      if (!p.alive) return;
      p.elixir = Math.min(MAX_ELIXIR, p.elixir + income(g, p));
      p.freeRoll = p.ruler === 'scout' || g.modifier === 'freeroll';
      rollShop(g, p);
    });
  }

  // ── Deploy-phase actions (all return { ok, reason? }) ──
  const P = (g, pi) => g.players[pi];
  const allUnits = (p) => p.board.concat(p.bench.filter(Boolean));
  function canAct(g, p) { return g.phase === 'deploy' && p && p.alive && !g.done; }

  /** Merge any three same units at the same star level (repeatedly). The merged unit keeps a board spot if one copy had it. */
  function mergeAll(g, p) {
    const merged = [];
    for (let changed = true; changed;) {
      changed = false;
      for (const def of ROSTER) {
        for (let st = 1; st < MAX_STARS; st++) {
          const same = allUnits(p).filter((u) => u.id === def.id && u.stars === st);
          if (same.length < 3) continue;
          const three = same.sort((a, b) => (a.cell == null) - (b.cell == null)).slice(0, 3);
          const keep = three[0];
          three.slice(1).forEach((u) => removeUnit(p, u));
          keep.stars = st + 1;
          merged.push({ id: def.id, stars: keep.stars });
          changed = true;
        }
      }
    }
    return merged;
  }
  function removeUnit(p, u) {
    const bi = p.board.indexOf(u);
    if (bi >= 0) { p.board.splice(bi, 1); return; }
    const ci = p.bench.indexOf(u);
    if (ci >= 0) p.bench[ci] = null;
  }

  function buy(g, pi, slot) {
    const p = P(g, pi);
    if (!canAct(g, p)) return { ok: false, reason: 'Not now.' };
    const id = p.shop[slot];
    if (!id) return { ok: false, reason: 'Empty slot.' };
    const cost = UNIT[id].tier;
    if (p.elixir < cost) return { ok: false, reason: 'Not enough elixir.' };
    const free = p.bench.indexOf(null);
    const twins = allUnits(p).filter((u) => u.id === id && u.stars === 1);
    // A full bench is fine if this copy completes a merge
    if (free < 0 && twins.length < 2) return { ok: false, reason: 'Your bench is full: sell or place a unit first.' };
    p.elixir -= cost;
    p.shop[slot] = null; // the reserved copy is now yours
    if (twins.length >= 2) {
      // Three copies: they become one 2★ unit (on the board if a copy was there)
      const keep = twins.sort((a, b) => (a.cell == null) - (b.cell == null))[0];
      removeUnit(p, twins.find((t) => t !== keep));
      keep.stars = 2;
      return { ok: true, merged: [{ id, stars: 2 }].concat(mergeAll(g, p)) };
    }
    p.bench[free] = { uid: g.nextUid++, id, stars: 1, cell: null };
    const merged = mergeAll(g, p);
    return { ok: true, merged };
  }

  function sell(g, pi, uid) {
    const p = P(g, pi);
    if (!canAct(g, p)) return { ok: false, reason: 'Not now.' };
    const u = allUnits(p).find((x) => x.uid === uid);
    if (!u) return { ok: false, reason: 'No such unit.' };
    removeUnit(p, u);
    p.elixir = Math.min(MAX_ELIXIR, p.elixir + sellValue(u));
    g.pool[u.id] += copiesIn(u);
    return { ok: true, value: sellValue(u) };
  }

  function refresh(g, pi) {
    const p = P(g, pi);
    if (!canAct(g, p)) return { ok: false, reason: 'Not now.' };
    if (!p.freeRoll) {
      if (p.elixir < 1) return { ok: false, reason: 'Not enough elixir.' };
      p.elixir -= 1;
    }
    p.freeRoll = false;
    rollShop(g, p);
    return { ok: true };
  }

  /** Move a unit to a board cell { r, c } (your rows 0-3, 0 = front) or to a bench slot ('bench', i). Swaps if occupied. */
  function place(g, pi, uid, dest) {
    const p = P(g, pi);
    if (!canAct(g, p)) return { ok: false, reason: 'Not now.' };
    const u = allUnits(p).find((x) => x.uid === uid);
    if (!u) return { ok: false, reason: 'No such unit.' };
    if (dest && dest.bench != null) {
      const i = dest.bench;
      if (i < 0 || i >= BENCH) return { ok: false, reason: 'No such slot.' };
      const other = p.bench[i];
      if (u.cell == null) { const from = p.bench.indexOf(u); p.bench[from] = other; p.bench[i] = u; return { ok: true }; }
      // board -> bench (swap the bench unit onto the board spot)
      const cell = u.cell;
      p.board.splice(p.board.indexOf(u), 1);
      u.cell = null;
      p.bench[i] = u;
      if (other) { other.cell = cell; p.board.push(other); }
      return { ok: true };
    }
    const r = Math.floor(Number(dest && dest.r));
    const c = Math.floor(Number(dest && dest.c));
    if (!(r >= 0 && r < ROWS && c >= 0 && c < COLS)) return { ok: false, reason: 'Not a board cell.' };
    const at = p.board.find((x) => x.cell.r === r && x.cell.c === c);
    if (u.cell == null) {
      if (!at && p.board.length >= boardCap(g, g.round)) return { ok: false, reason: `Board full (${boardCap(g, g.round)} units this round).` };
      const from = p.bench.indexOf(u);
      p.bench[from] = null;
      if (at) { p.board.splice(p.board.indexOf(at), 1); at.cell = null; p.bench[from] = at; }
      u.cell = { r, c };
      p.board.push(u);
      return { ok: true };
    }
    if (at) at.cell = { ...u.cell };
    u.cell = { r, c };
    return { ok: true };
  }

  /** Trait levels for a set of units: { tank: { count, level (0-2) }, ... } */
  function traitsOf(units) {
    const out = {};
    Object.keys(TRAITS).forEach((t) => {
      const ids = new Set(units.filter((u) => UNIT[u.id].traits.includes(t)).map((u) => u.id));
      const count = ids.size;
      const level = TRAITS[t].steps.filter((s) => count >= s).length;
      out[t] = { count, level };
    });
    return out;
  }

  // ── Bots ──
  function unitValue(p, id) {
    const def = UNIT[id];
    const owned = allUnits(p);
    const tr = traitsOf(p.board);
    let v = def.tier * 2;
    const copies = owned.filter((u) => u.id === id && u.stars === 1).length;
    v += copies * 4; // toward a merge
    def.traits.forEach((t) => { if (tr[t].count > 0) v += 2; });
    return v;
  }
  /** A bot's whole deploy phase: buy toward merges and traits, refresh when rich, field the best units. */
  function botDeploy(g, pi) {
    const p = P(g, pi);
    if (!canAct(g, p)) return;
    for (let guard = 0; guard < 30; guard++) {
      let best = -1;
      let bv = 3.5;
      p.shop.forEach((id, i) => {
        if (!id || UNIT[id].tier > p.elixir) return;
        const v = unitValue(p, id);
        if (v > bv) { bv = v; best = i; }
      });
      if (best >= 0) {
        if (p.bench.indexOf(null) < 0) {
          // Make room: sell the weakest bench unit that isn't part of a pair
          const weak = p.bench.filter(Boolean).sort((a, b) => sellValue(a) - sellValue(b))[0];
          if (!weak || sellValue(weak) >= UNIT[p.shop[best]].tier * 2) break;
          sell(g, pi, weak.uid);
        }
        if (!buy(g, pi, best).ok) break;
        continue;
      }
      if (p.elixir >= 5 && (p.freeRoll || p.elixir >= 6)) { refresh(g, pi); continue; }
      break;
    }
    arrange(g, p);
  }
  // Field the strongest units: tanks in front, rangers behind
  function arrange(g, p) {
    const cap = boardCap(g, g.round);
    const all = allUnits(p).sort((a, b) => strength(b) - strength(a));
    const field = all.slice(0, cap);
    const rest = all.slice(cap);
    p.board = [];
    p.bench = Array(BENCH).fill(null);
    const front = field.filter((u) => UNIT[u.id].range <= 1);
    const back = field.filter((u) => UNIT[u.id].range > 1);
    const order = [2, 1, 3, 0, 4];
    front.forEach((u, i) => { u.cell = { r: Math.floor(i / COLS), c: order[i % COLS] }; p.board.push(u); });
    back.forEach((u, i) => { u.cell = { r: ROWS - 1 - Math.floor(i / COLS), c: order[i % COLS] }; p.board.push(u); });
    rest.slice(0, BENCH).forEach((u, i) => { u.cell = null; p.bench[i] = u; });
    rest.slice(BENCH).forEach((u) => { g.pool[u.id] += copiesIn(u); p.elixir = Math.min(MAX_ELIXIR, p.elixir + sellValue(u)); });
  }
  function strength(u) { const d = UNIT[u.id]; return STAR_MULT[u.stars] * (d.hp / 10 + d.dmg / d.cd) * (1 + d.tier * 0.15); }
  /** Before a battle: anyone with free board space and units on the bench gets them placed (like the real game). */
  function autoFill(g, p) {
    const cap = boardCap(g, g.round);
    const benchUnits = p.bench.filter(Boolean).sort((a, b) => strength(b) - strength(a));
    for (const u of benchUnits) {
      if (p.board.length >= cap) break;
      const free = [];
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) if (!p.board.some((x) => x.cell.r === r && x.cell.c === c)) free.push({ r, c });
      if (!free.length) break;
      const want = UNIT[u.id].range > 1 ? free.sort((a, b) => b.r - a.r)[0] : free.sort((a, b) => a.r - b.r)[0];
      p.bench[p.bench.indexOf(u)] = null;
      u.cell = want;
      p.board.push(u);
    }
  }

  // ── Battle ──
  // Grid rows 0-7: the "top" player's row 0 (front) is grid row 3, row 3 (back) is grid row 0;
  // the "bottom" player's row 0 is grid row 4, row 3 is grid row 7.
  function fighters(g, p, top, side, mods) {
    const tr = traitsOf(p.board);
    return p.board.map((u) => {
      const d = UNIT[u.id];
      const m = STAR_MULT[u.stars];
      let hp = d.hp * m;
      let dmg = d.dmg * m;
      let cd = d.cd;
      if (d.traits.includes('tank')) hp *= [1, 1.2, 1.45][tr.tank.level];
      if (d.traits.includes('ranger')) cd /= [1, 1.2, 1.45][tr.ranger.level];
      if (d.traits.includes('swarm')) dmg *= [1, 1.25, 1.6][tr.swarm.level];
      if (d.traits.includes('assassin')) dmg *= [1, 1.3, 1.6][tr.assassin.level];
      if (p.ruler === 'warlord') hp *= 1.1;
      if (mods === 'glass') { dmg *= 1.3; hp *= 0.8; }
      const gy = top ? ROWS - 1 - u.cell.r : ROWS + u.cell.r;
      const gx = top ? COLS - 1 - u.cell.c : u.cell.c;
      return {
        key: `${side}${u.uid}`, side, id: u.id, stars: u.stars, x: gx + 0.5, y: gy + 0.5, hp, max: hp, dmg, cd, t: 0.2 + (u.cell.c % 3) * 0.1,
        range: d.range, speed: d.speed, splash: d.splash, traits: d.traits, slowT: 0, slow: 0, target: null,
        leap: d.traits.includes('assassin') && tr.assassin.level > 0,
        heal: tr.support.level ? [0, 0.015, 0.03][tr.support.level] : 0,
        chill: d.traits.includes('elemental') && tr.elemental.level ? [0, 0.25, 0.45][tr.elemental.level] : 0,
      };
    });
  }
  /**
   * Fight two boards. Returns { winner: 'a'|'b'|'draw', survivors: { a, b } (star sums), frames? }.
   * `record` keeps a frame every 0.2 s for the page to animate (the human's battle only).
   */
  function fight(g, pa, pb, record, ghost) {
    const units = fighters(g, pb, true, 'b', g.modifier).concat(fighters(g, pa, false, 'a', g.modifier));
    const frames = record ? [] : null;
    const snap = (t, hits) => frames && frames.push({ t: Math.round(t * 10) / 10, u: units.map((u) => ({ k: u.key, s: u.side, id: u.id, st: u.stars, x: Math.round(u.x * 100) / 100, y: Math.round(u.y * 100) / 100, hp: Math.max(0, Math.round(u.hp)), max: Math.round(u.max) })), hits });
    // Assassins leap behind the enemy line at the start
    units.forEach((u) => {
      if (!u.leap) return;
      const foes = units.filter((f) => f.side !== u.side);
      if (!foes.length) return;
      const back = foes.reduce((a, b) => ((u.side === 'a' ? a.y < b.y : a.y > b.y) ? a : b));
      u.x = back.x;
      u.y = clamp(back.y + (u.side === 'a' ? -0.7 : 0.7), 0.3, ROWS * 2 - 0.3);
    });
    snap(0, []);
    let t = 0;
    let hits = [];
    let frameT = 0;
    while (t < BATTLE_SECS) {
      const aAlive = units.some((u) => u.side === 'a' && u.hp > 0);
      const bAlive = units.some((u) => u.side === 'b' && u.hp > 0);
      if (!aAlive || !bAlive) break;
      t += TICK;
      for (const u of units) {
        if (u.hp <= 0) continue;
        if (u.heal) u.hp = Math.min(u.max, u.hp + u.max * u.heal * TICK);
        if (u.slowT > 0) u.slowT -= TICK;
        const slow = u.slowT > 0 ? 1 - u.slow : 1;
        if (!u.target || u.target.hp <= 0) {
          let best = null;
          let bd = 1e9;
          for (const f of units) {
            if (f.side === u.side || f.hp <= 0) continue;
            const d = Math.hypot(f.x - u.x, f.y - u.y);
            if (d < bd) { bd = d; best = f; }
          }
          u.target = best;
        }
        const tg = u.target;
        if (!tg) continue;
        const d = Math.hypot(tg.x - u.x, tg.y - u.y);
        u.t -= TICK * slow;
        if (d <= u.range + 0.15) {
          if (u.t <= 0) {
            u.t = u.cd;
            tg.hp -= u.dmg;
            if (u.chill) { tg.slowT = 2; tg.slow = Math.max(tg.slow * (tg.slowT > 0 ? 1 : 0), u.chill); }
            if (u.splash) units.forEach((f) => { if (f !== tg && f.side !== u.side && f.hp > 0 && Math.hypot(f.x - tg.x, f.y - tg.y) <= u.splash) f.hp -= u.dmg * 0.5; });
            if (frames) hits.push([u.key, tg.key]);
          }
        } else {
          const step = Math.min(d - u.range, u.speed * TICK * slow);
          u.x += ((tg.x - u.x) / d) * step;
          u.y += ((tg.y - u.y) / d) * step;
        }
      }
      // Keep units from stacking on one spot
      for (let i = 0; i < units.length; i++) {
        const a = units[i];
        if (a.hp <= 0) continue;
        for (let j = i + 1; j < units.length; j++) {
          const b = units[j];
          if (b.hp <= 0) continue;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.hypot(dx, dy);
          if (d > 0 && d < 0.6) { const push = (0.6 - d) / 2; a.x -= (dx / d) * push; a.y -= (dy / d) * push; b.x += (dx / d) * push; b.y += (dy / d) * push; }
        }
        a.x = clamp(a.x, 0.3, COLS - 0.3);
        a.y = clamp(a.y, 0.3, ROWS * 2 - 0.3);
      }
      frameT += TICK;
      if (frames && frameT >= 0.199) { snap(t, hits); hits = []; frameT = 0; }
    }
    if (frames) snap(t, hits);
    const alive = (s) => units.filter((u) => u.side === s && u.hp > 0);
    const A = alive('a');
    const B = alive('b');
    let winner;
    if (A.length && !B.length) winner = 'a';
    else if (B.length && !A.length) winner = 'b';
    else if (!A.length && !B.length) winner = 'draw';
    else {
      // Time out: the side with more health left (as a share of what it started with) wins
      const share = (s) => units.filter((u) => u.side === s).reduce((x, u) => x + Math.max(0, u.hp), 0) / Math.max(1, units.filter((u) => u.side === s).reduce((x, u) => x + u.max, 0));
      const sa = share('a');
      const sb = share('b');
      winner = Math.abs(sa - sb) < 0.01 ? 'draw' : sa > sb ? 'a' : 'b';
    }
    return { winner, survivors: { a: A.reduce((s, u) => s + u.stars, 0), b: B.reduce((s, u) => s + u.stars, 0) }, time: Math.round(t * 10) / 10, frames, ghost: !!ghost };
  }
  function lossDamage(g, loser, survivors) {
    const base = 2 + survivors + Math.floor(g.round / 4);
    return loser.ruler === 'warden' ? Math.max(1, base - 2) : base;
  }

  /** Pairings for this round: no one plays the same opponent twice in a row if it can be avoided; odd one out fights a ghost. */
  function pairings(g) {
    const alive = g.players.filter((p) => p.alive).map((p) => p.idx);
    let best = null;
    for (let tries = 0; tries < 20; tries++) {
      const order = alive.slice();
      for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rand(g) * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
      const pairs = [];
      for (let i = 0; i + 1 < order.length; i += 2) pairs.push([order[i], order[i + 1]]);
      const repeat = pairs.filter(([a, b]) => g.players[a].lastOpp === b).length;
      if (!best || repeat < best.repeat) best = { pairs, odd: order.length % 2 ? order[order.length - 1] : null, repeat };
      if (!repeat) break;
    }
    return best;
  }

  /** End the deploy phase: bots play, everyone's bench fills the board, battles resolve. */
  function endDeploy(g) {
    if (g.phase !== 'deploy' || g.done) return null;
    g.players.forEach((p, i) => { if (p.alive && p.bot) botDeploy(g, i); });
    g.players.forEach((p) => { if (p.alive) autoFill(g, p); });
    const pr = pairings(g);
    const hpBefore = g.players.map((p) => p.hp);
    const results = [];
    const fightPair = (ai, bi, ghost) => {
      const pa = g.players[ai];
      const pb = g.players[bi];
      const record = ai === g.human || (!ghost && bi === g.human);
      // The human always fights from the bottom
      const flip = bi === g.human && !ghost;
      const res = flip ? fight(g, pb, pa, record) : fight(g, pa, pb, record, ghost);
      const winnerIdx = res.winner === 'draw' ? null : (res.winner === 'a') !== flip ? ai : bi;
      const out = { a: ai, b: bi, ghost: !!ghost, winner: winnerIdx, draw: res.winner === 'draw', time: res.time, damage: 0, frames: res.frames, bottom: flip ? bi : ai };
      if (winnerIdx != null) {
        const loserIdx = winnerIdx === ai ? bi : ai;
        const surv = (res.winner === 'a') ? res.survivors.a : res.survivors.b;
        // A ghost can't take damage or win anything; only the real player's result counts
        if (!(ghost && loserIdx === bi)) {
          const dmg = lossDamage(g, g.players[loserIdx], surv);
          g.players[loserIdx].hp = Math.max(0, g.players[loserIdx].hp - dmg);
          g.players[loserIdx].streak = Math.min(0, g.players[loserIdx].streak) - 1;
          out.damage = dmg;
          out.loser = loserIdx;
        }
        if (!(ghost && winnerIdx === bi)) { g.players[winnerIdx].wins += 1; g.players[winnerIdx].streak = Math.max(0, g.players[winnerIdx].streak) + 1; }
      }
      if (!ghost) { pa.lastOpp = bi; pb.lastOpp = ai; }
      results.push(out);
    };
    pr.pairs.forEach(([a, b]) => fightPair(a, b, false));
    if (pr.odd != null) {
      const others = g.players.filter((p) => p.alive && p.idx !== pr.odd);
      const ghostOf = others.length ? others[Math.floor(rand(g) * others.length)].idx : null;
      if (ghostOf != null) fightPair(pr.odd, ghostOf, true);
    }
    // Eliminations: units go back to the pool; places by who had more health before this round
    const out = g.players.filter((p) => p.alive && p.hp <= 0).sort((a, b) => hpBefore[a.idx] - hpBefore[b.idx] || rand(g) - 0.5);
    let aliveCount = g.players.filter((p) => p.alive).length;
    out.forEach((p) => {
      p.place = aliveCount;
      aliveCount -= 1;
      p.alive = false;
      allUnits(p).forEach((u) => { g.pool[u.id] += copiesIn(u); });
      p.board = [];
      p.bench = Array(BENCH).fill(null);
      returnShop(g, p);
    });
    const left = g.players.filter((p) => p.alive);
    if (left.length <= 1) {
      if (left[0]) left[0].place = 1;
      g.done = true;
      g.phase = 'done';
      g.players.forEach((p) => returnShop(g, p));
    } else g.phase = 'battle';
    g.battles = results;
    g.log.push({ round: g.round, results: results.map((r) => ({ a: r.a, b: r.b, ghost: r.ghost, winner: r.winner, damage: r.damage })), out: out.map((p) => p.idx) });
    if (g.log.length > 40) g.log.shift();
    return results;
  }
  /** After the battle phase is shown: on to the next round. */
  function nextRound(g) {
    if (g.phase !== 'battle' || g.done) return false;
    startRound(g);
    return true;
  }
  /** Play everything out with bots only (used after the human is out, and by tests). */
  function finish(g, maxRounds) {
    for (let i = 0; i < (maxRounds || 60) && !g.done; i++) {
      if (g.phase === 'battle') nextRound(g);
      endDeploy(g);
    }
    if (!g.done) {
      // Safety valve: rank the rest by health
      const left = g.players.filter((p) => p.alive).sort((a, b) => b.hp - a.hp);
      left.forEach((p, i) => { p.place = i + 1; p.alive = i === 0; });
      g.done = true;
      g.phase = 'done';
    }
    return g;
  }

  /** Total copies of each unit across pool, shops and every player (must never change). */
  function census(g) {
    const n = { ...g.pool };
    g.players.forEach((p) => {
      p.shop.forEach((id) => { if (id) n[id]++; });
      allUnits(p).forEach((u) => { n[u.id] += copiesIn(u); });
    });
    return n;
  }

  return {
    ROSTER, UNIT, TRAITS, RULERS, RULER_MAP, MODIFIERS, MOD_MAP, ROWS, COLS, BENCH, SHOP, MAX_STARS, RULER_HP, MAX_ELIXIR, BATTLE_SECS, COPIES, STAR_MULT,
    createGame, startRound, buy, sell, refresh, place, endDeploy, nextRound, finish, botDeploy, autoFill,
    traitsOf, boardCap, income, sellValue, census, fight, allUnits,
  };
});
