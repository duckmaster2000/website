'use strict';
// Levels 1-16, rarity start levels, upgrades, Star Levels, King Tower Level (2026-11-20)
const test = require('node:test');
const assert = require('node:assert/strict');
const Sim = require('../shared/clash-sim');
const CP = require('../shared/card-progress');

const byRarity = (r) => Sim.CARD_LIBRARY.find((c) => c.rarity === r && !c.token);

test('every level 1-16 has its own stats: 10% compounded on hp and damage, nothing else scales', () => {
  const id = 'brawler';
  const l1 = Sim.getCardStatsAtLevel(id, 1);
  for (let L = 1; L <= 16; L++) {
    const s = Sim.getCardStatsAtLevel(id, L);
    assert.equal(s.level, L);
    assert.equal(s.hpScaled, Math.round(l1.hp * Math.pow(1.1, L - 1)));
    assert.equal(s.dmgScaled, +(l1.dmg * Math.pow(1.1, L - 1)).toFixed(2));
    for (const k of ['cd', 'speed', 'range', 'radius', 'swarmCount', 'lifetime', 'cost']) assert.equal(s[k], l1[k], `${k} never scales`);
  }
  assert.equal(Sim.getCardStatsAtLevel(id, 99).level, 16, 'capped at 16');
  // Level 16 is ~1.1^5 of tournament level 11
  const r = Sim.getCardStatsAtLevel(id, 16).hpScaled / Sim.getCardStatsAtLevel(id, 11).hpScaled;
  assert.ok(Math.abs(r - Math.pow(1.1, 5)) < 0.01);
});

test('towers ride the same curve, so equal levels keep the level-1 troop/tower ratio', () => {
  for (const L of [1, 6, 11, 16]) {
    const t = Sim.towerStats(L, L);
    const c = Sim.getCardStatsAtLevel('brawler', L);
    const t1 = Sim.towerStats(1, 1);
    const c1 = Sim.getCardStatsAtLevel('brawler', 1);
    assert.ok(Math.abs(t.princessHp / c.hpScaled - t1.princessHp / c1.hpScaled) < 0.01);
  }
});

test('rarity start levels: collected cards never sit below their rarity floor; battle decks keep given levels', () => {
  const exp = { common: 1, rare: 3, epic: 6, legendary: 9 };
  for (const [r, L] of Object.entries(exp)) {
    const c = byRarity(r);
    assert.equal(Sim.startLevel(r), L);
    assert.equal(Sim.collectionLevel(c.id, 1), L, `${r} collection level floored`);
    assert.equal(Sim.normalizeDeck([{ id: c.id, level: 1 }])[0].level, 1, 'battle decks keep the level they are given');
    assert.equal(CP.normalizeEntry(c.id, { unlocked: true, level: 2 }).level, Math.max(L, 2));
  }
  assert.equal(Sim.startLevel('champion'), 11);
  // A forced level (C.H.A.O.S., tournaments) is the same for every card, rarity or not
  const leg = byRarity('legendary').id;
  const s = Sim.createMatch({ seed: 1, rules: { cardLevel: 5 }, decks: { A: [leg], B: [leg] } });
  assert.equal(s.players.A.cards[leg].level, 5);
});

test('old saves: levels 1-14 keep their number (raised to the floor), stars are cleaned, junk is fixed', () => {
  const com = byRarity('common').id;
  assert.equal(CP.normalizeEntry(com, { unlocked: true, level: 14, copies: 3 }).level, 14);
  assert.equal(CP.normalizeEntry(com, { unlocked: true, level: 'x', copies: -5 }).copies, 0);
  assert.equal(CP.normalizeEntry(com, { unlocked: true, level: 99 }).level, 16);
  assert.equal(CP.normalizeEntry(com, { unlocked: true, level: 14, stars: 3 }).stars, 1, 'only the stars the level allows');
});

test('upgrades are all-or-nothing and stop at 16', () => {
  const id = byRarity('rare').id;
  const P = { gold: 0, collection: { [id]: { unlocked: true, level: 3, copies: 0 } } };
  const info = CP.upgradeInfo(P, id);
  assert.equal(info.ok, false);
  assert.equal(info.next, 4);
  const before = JSON.stringify(P);
  assert.equal(CP.upgrade(P, id).ok, false);
  assert.equal(JSON.stringify(P), before, 'nothing changes on a refused upgrade');
  P.collection[id].copies = info.copies - 1; P.gold = info.gold;
  assert.equal(CP.upgrade(P, id).reason, 'not enough copies');
  P.collection[id].copies = info.copies;
  const r = CP.upgrade(P, id);
  assert.equal(r.ok, true);
  assert.equal(P.collection[id].level, 4);
  assert.equal(P.collection[id].copies, 0);
  assert.equal(P.gold, 0);
  assert.ok(P.starPoints > 0);
  P.collection[id].level = 16; P.collection[id].copies = 999; P.gold = 1e9;
  assert.equal(CP.upgrade(P, id).reason, 'max level');
  assert.ok(CP.goldNeeded('legendary', 12) > CP.goldNeeded('common', 12));
});

test('spare copies of a max-level card become Star Points; stars are cosmetic and gated', () => {
  const id = byRarity('epic').id;
  const P = { gold: 0, starPoints: 0, collection: { [id]: { unlocked: true, level: 15, copies: 4 } } };
  assert.equal(CP.convertSpareCopies(P, id), 0, 'not max level: copies stay');
  P.collection[id].level = 16;
  assert.equal(CP.convertSpareCopies(P, id), 4 * CP.RULES.STAR_PER_SPARE_COPY.epic);
  assert.equal(P.collection[id].copies, 0);
  const stats = JSON.stringify(Sim.getCardStatsAtLevel(id, 16));
  P.starPoints = 10000;
  for (let i = 1; i <= 3; i++) assert.equal(CP.buyStar(P, id).stars, i);
  assert.equal(CP.buyStar(P, id).ok, false);
  assert.equal(JSON.stringify(Sim.getCardStatsAtLevel(id, 16)), stats, 'stars never change stats');
  const low = { starPoints: 1e6, collection: { [id]: { unlocked: true, level: 13 } } };
  assert.equal(CP.buyStar(low, id).reason, 'needs level 14');
});

test('King Tower Level is the 8th-best card level; matches without tower levels follow the deck', () => {
  const col = {};
  Sim.CARD_LIBRARY.filter((c) => c.rarity === 'common').slice(0, 10).forEach((c, i) => { col[c.id] = { unlocked: true, level: i + 1 }; });
  assert.equal(Sim.kingTowerLevel(col), 3);
  assert.equal(Sim.kingTowerLevel({}), 1);
  const deck = Sim.STARTER_DECK.map((id) => ({ id, level: 12 }));
  const s = Sim.createMatch({ seed: 1, decks: { A: deck, B: deck } });
  assert.equal(s.towers.find((t) => t.owner === 'A' && t.tower === 'princess').hpMax, Sim.towerStats(12, 12).princessHp);
});

test('level comparison uses the engine numbers', () => {
  const cmp = CP.compare('brawler', 9, 11);
  assert.equal(cmp.rows[0].to, Sim.getCardStatsAtLevel('brawler', 11).hpScaled);
  assert.ok(Math.abs(cmp.rows[0].pct - 21) < 0.2);
});
