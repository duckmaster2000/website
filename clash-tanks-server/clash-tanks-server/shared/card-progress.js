/*
 * Card progression: levels 1-16, upgrade costs, Star Levels and save clean-up.
 *
 * Pure rules (no DOM, no storage) shared by the page and the tests. Battle stats per level live in
 * the engine (ClashSim.LEVEL_RULES / getCardStatsAtLevel); this file only decides who may level what.
 *
 * A collection entry is { unlocked, level, copies, mastery, abilityUnlocked, stars }.
 *   - level: at least the card's rarity start level (common 1, rare 3, epic 6, legendary 9,
 *     champion 11), at most 16.
 *   - Upgrading costs copies and gold (tables below). It is all-or-nothing: either every check passes
 *     and copies, gold and level change together, or nothing changes.
 *   - Star Levels (0-3) are cosmetic. They cost Star Points (one shared pool in progress.starPoints),
 *     need a high card level, and never touch battle stats. Star Points come from upgrades and from
 *     copies of a card that is already at max level (those copies would otherwise be wasted).
 */
(function (root, factory) {
  const sim = typeof module === 'object' && module.exports ? require('./clash-sim') : root && root.ClashSim;
  const api = factory(sim);
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.CardProgress = api;
})(typeof window !== 'undefined' ? window : null, function (Sim) {
  'use strict';

  const RULES = {
    MAX_LEVEL: Sim.MAX_LEVEL,
    // Gold per level step grows with the level and the rarity (rarer cards have fewer steps)
    GOLD_BASE: { common: 55, rare: 85, epic: 130, legendary: 210, champion: 300 },
    // Star Points earned per upgrade (x the new level) and per copy past max level
    STAR_PER_UPGRADE: 10,
    STAR_PER_SPARE_COPY: { common: 5, rare: 12, epic: 30, legendary: 75, champion: 120 },
    // Star Level n needs card level STAR_LEVEL_REQ[n-1] and STAR_COST[n-1] Star Points
    STARS: 3,
    STAR_LEVEL_REQ: [14, 15, 16],
    STAR_COST: [500, 1500, 3000],
  };

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
  function int(v, d) { const n = Math.floor(Number(v)); return Number.isFinite(n) ? n : d; }
  function cardOf(id) { const c = Sim.CARD_MAP[id]; return c && !c.token ? c : null; }

  /** Copies needed to reach `nextLevel` (same curve for every rarity; rarer cards start higher). */
  function copiesNeeded(nextLevel) { return Math.round(2 + nextLevel * 1.7); }
  /** Gold needed to reach `nextLevel` for a card of this rarity. */
  function goldNeeded(rarity, nextLevel) {
    const base = RULES.GOLD_BASE[rarity] || 70;
    return Math.round(base * nextLevel * 0.85 + nextLevel * nextLevel * 6);
  }

  function blank(id) {
    const c = cardOf(id);
    return { unlocked: false, level: c ? Sim.startLevel(c.rarity) : 1, copies: 0, mastery: 0, abilityUnlocked: false, stars: 0 };
  }

  /** A cleaned copy of a saved entry (old saves: levels 1-14 with no rarity floor, no stars). */
  function normalizeEntry(id, raw) {
    const e = raw && typeof raw === 'object' ? raw : {};
    const out = blank(id);
    out.unlocked = !!e.unlocked;
    out.level = Sim.collectionLevel(id, e.level);
    out.copies = clamp(int(e.copies, 0), 0, 99999);
    out.mastery = Math.max(0, Number(e.mastery) || 0);
    out.abilityUnlocked = !!e.abilityUnlocked;
    out.stars = clamp(int(e.stars, 0), 0, RULES.STARS);
    // A star needs its card level; a save can't hold stars its level doesn't allow
    while (out.stars > 0 && out.level < RULES.STAR_LEVEL_REQ[out.stars - 1]) out.stars--;
    return out;
  }

  /** What an upgrade of `id` would cost and whether it is allowed right now. */
  function upgradeInfo(progress, id) {
    const c = cardOf(id);
    const e = progress && progress.collection && progress.collection[id];
    if (!c || !e) return { ok: false, reason: 'unknown card' };
    if (!e.unlocked) return { ok: false, reason: 'locked' };
    const level = Sim.collectionLevel(id, e.level);
    if (level >= RULES.MAX_LEVEL) return { ok: false, reason: 'max level', level, maxed: true };
    const next = level + 1;
    const copies = copiesNeeded(next);
    const gold = goldNeeded(c.rarity, next);
    const have = { copies: int(e.copies, 0), gold: int(progress.gold, 0) };
    const reason = have.copies < copies ? 'not enough copies' : have.gold < gold ? 'not enough gold' : null;
    return { ok: !reason, reason, level, next, copies, gold, have };
  }

  /** Level a card up once. All-or-nothing: returns { ok, reason, level, starPoints }. */
  function upgrade(progress, id) {
    const info = upgradeInfo(progress, id);
    if (!info.ok) return { ok: false, reason: info.reason };
    const e = progress.collection[id];
    const earned = RULES.STAR_PER_UPGRADE * info.next;
    // Every check passed above; apply all changes together
    e.copies = int(e.copies, 0) - info.copies;
    progress.gold = int(progress.gold, 0) - info.gold;
    e.level = info.next;
    progress.starPoints = int(progress.starPoints, 0) + earned;
    return { ok: true, level: e.level, gold: info.gold, copies: info.copies, starPoints: earned };
  }

  /**
   * Copies of a max-level card are converted to Star Points (the card can't use them).
   * Returns the Star Points gained.
   */
  function convertSpareCopies(progress, id) {
    const c = cardOf(id);
    const e = progress && progress.collection && progress.collection[id];
    if (!c || !e || Sim.collectionLevel(id, e.level) < RULES.MAX_LEVEL) return 0;
    const spare = int(e.copies, 0);
    if (spare <= 0) return 0;
    const pts = spare * (RULES.STAR_PER_SPARE_COPY[c.rarity] || 5);
    e.copies = 0;
    progress.starPoints = int(progress.starPoints, 0) + pts;
    return pts;
  }

  function starInfo(progress, id) {
    const e = progress && progress.collection && progress.collection[id];
    if (!cardOf(id) || !e || !e.unlocked) return { ok: false, reason: 'locked' };
    const stars = clamp(int(e.stars, 0), 0, RULES.STARS);
    if (stars >= RULES.STARS) return { ok: false, reason: 'all stars', stars };
    const needLevel = RULES.STAR_LEVEL_REQ[stars];
    const cost = RULES.STAR_COST[stars];
    const reason = Sim.collectionLevel(id, e.level) < needLevel ? `needs level ${needLevel}` : int(progress.starPoints, 0) < cost ? 'not enough Star Points' : null;
    return { ok: !reason, reason, stars, next: stars + 1, cost, needLevel };
  }

  /** Buy the next Star Level (cosmetic only). All-or-nothing. */
  function buyStar(progress, id) {
    const info = starInfo(progress, id);
    if (!info.ok) return { ok: false, reason: info.reason };
    progress.starPoints = int(progress.starPoints, 0) - info.cost;
    progress.collection[id].stars = info.next;
    return { ok: true, stars: info.next, cost: info.cost };
  }

  /** Level comparison for the detail screen: the engine's own numbers at two levels. */
  function compare(id, fromLevel, toLevel) {
    const a = Sim.getCardStatsAtLevel(id, fromLevel, false, 0);
    const b = Sim.getCardStatsAtLevel(id, toLevel, false, 0);
    if (!a || !b) return null;
    const row = (k, x, y) => ({ key: k, from: x, to: y, pct: x ? Math.round((y / x - 1) * 1000) / 10 : 0 });
    return { from: a.level, to: b.level, rows: [row('hp', a.hpScaled, b.hpScaled), row('dmg', a.dmgScaled, b.dmgScaled)] };
  }

  return { RULES, copiesNeeded, goldNeeded, blank, normalizeEntry, upgradeInfo, upgrade, convertSpareCopies, starInfo, buyStar, compare };
});
