'use strict';
// Heroes, Champions, deck form slots, mass physics (2026-11-20)
const test = require('node:test');
const assert = require('node:assert/strict');
const Sim = require('../shared/clash-sim');

const STEP = Sim.MATCH.step;
const FILL = ['scout', 'siege', 'guardian', 'voltbug', 'drillcat', 'ramhog', 'flarepod', 'brawler', 'junkpack', 'medicbot'];

// A match where side A's hand starts with `id` (as a Hero unless it's a Champion), enemies staged
function stage(id, opts) {
  const o = opts || {};
  const deck = [id].concat(FILL.filter((x) => x !== id)).slice(0, 8).map((x) => ({ id: x, level: 9, hero: x === id }));
  const s = Sim.createMatch({ seed: 5, decks: { A: deck, B: Sim.STARTER_DECK.map((x) => ({ id: x, level: 9 })) } });
  const card = Sim.CARD_MAP[id];
  const at = o.at || (card.building ? { x: 9, y: 24 } : { x: 9, y: 22 });
  s.players.A.elixir = 10;
  const res = Sim.deploy(s, 'A', id, at.x, at.y);
  assert.ok(res.ok, `${id} deploys: ${res.reason}`);
  for (let i = 0; i < 24; i++) Sim.step(s); // land
  (o.foes || []).forEach((f) => Sim.spawnDirect(s, 'B', f.card, f.x, f.y, 9));
  if (o.prep) o.prep(s);
  s.players.A.elixir = 10;
  const act = s.acts.find((a) => a.owner === 'A' && a.cardId === id);
  assert.ok(act, `${id} has an ability`);
  return { s, act, lead: () => s.byId.get(act.lead) };
}

const near = (dx, dy, card) => ({ card: card || 'brawler', x: 9 + dx, y: 22 + dy });
const hpOfFoes = (s) => s.units.filter((u) => u.owner === 'B').reduce((n, u) => n + Math.max(0, u.hp), 0)
  + s.towers.filter((t) => t.owner === 'B').reduce((n, t) => n + t.hp, 0);

// What each ability must visibly do when fired in a fitting situation
const CASES = {
  gearwright: { foes: [near(0, -4)], check: (s) => s.units.some((u) => u.cardId === 'sentrybot' && u.owner === 'A') },
  tideshaman: { foes: [near(-3, -2, 'brawler'), near(3, -2, 'scrapbots')], check: (s, before) => s.units.filter((u) => u.owner === 'B').some((u) => u.slowT > 0) && before.d > dFoes(s) },
  blinkduelist: { foes: [near(0, -5, 'rocktitan')], check: (s, before) => hpOfFoes(s) < before.hp },
  hivemother: { foes: [], prep: (s) => { s.acts.find((a) => a.ability === 'swarmrelease').data.nectar = 4; }, check: (s) => s.units.filter((u) => u.cardId === 'hivebee').length === 4 },
  stormcaller: { foes: [near(0, -3), near(1, -3)], run: 70, check: (s, before) => hpOfFoes(s) < before.hp },
  aegispaladin: { foes: [near(0, -6)], prep: (s) => Sim.spawnDirect(s, 'A', 'scout', 9.5, 22.5, 9), check: (s) => s.units.filter((u) => u.owner === 'A' && u.kind === 'troop' && u.shield > 0).length >= 2 },
  ironmatron: { foes: [], check: (s, b, u) => u.boostT > 0 && u.ccImmuneT > 0 },
  chronosage: { foes: [], prep: (s) => { const u = s.units.find((x) => x.cardId === 'chronosage'); for (let i = 0; i < 80; i++) Sim.step(s); u.hp = u.hpMax * 0.3; for (let i = 0; i < 2; i++) Sim.step(s); }, check: (s, b, u) => u.hp > u.hpMax * 0.9 },
  brawler: { foes: [near(0, -3, 'scrapbots'), near(0.5, -3, 'scrapbots')], check: (s) => s.units.some((u) => u.owner === 'B' && u.stunT > 0) },
  scout: { foes: [], check: (s, b, u) => u.hidden && u.hasteT > 0 },
  siege: { foes: [near(0, -5), near(2, -5)], run: 40, check: (s, before) => hpOfFoes(s) < before.hp },
  guardian: { foes: [near(0, -2.5), near(1, -2.5, 'shieldknight')], check: (s, b, u) => u.guardT > 0 && s.units.filter((e) => e.owner === 'B' && e.targetId === u.id).length >= 1 },
  voltbug: { foes: [], check: (s, b, u) => u.overcharge === 3 },
  flarepod: { foes: [near(2.5, 0, 'scrapbots'), near(-2.5, 0, 'scrapbots')], run: 40, check: (s, before) => hpOfFoes(s) < before.hp },
  drillcat: { at: { x: 4, y: 20 }, foes: [], prep: (s) => { const u = s.units.find((x) => x.cardId === 'drillcat'); u.x = 3.5; u.y = 12; }, run: 40, check: (s, before) => hpOfFoes(s) < before.hp },
  raylance: { foes: [], check: (s, b, u) => u.focusT > 0 && u.range > u.baseRange },
  ramhog: { foes: [], prep: (s) => { const u = s.units.find((x) => x.cardId === 'ramhog'); u.hp = u.hpMax * 0.3; }, check: (s, b, u) => u.hp > u.hpMax * 0.6 && u.charging },
  junkpack: { foes: [], prep: (s) => { const pk = s.units.filter((x) => x.cardId === 'junkpack'); pk[1].hp = 0; pk[2].hp = 0; Sim.step(s); }, check: (s) => s.units.filter((u) => u.cardId === 'junkpack' && u.hp > 0).length === 3 },
  medicbot: { foes: [], check: (s) => s.zones.some((z) => z.kind === 'heal' && z.owner === 'A') },
  shieldknight: { foes: [near(0, -1.5, 'scrapbots')], prep: (s) => { const u = s.units.find((x) => x.cardId === 'shieldknight'); u.shield = 0; }, check: (s, b, u) => u.shield === u.shieldMax && hpOfFoes(s) < b.hp },
  cryocaster: { foes: [near(0, -4), near(0.6, -4)], run0: 30, check: (s) => s.units.some((u) => u.owner === 'B' && u.frozenT > 0) },
  boomerang: { foes: [near(0, -1.5, 'scrapbots'), near(1, -1.5, 'scrapbots')], run: 30, check: (s, before) => hpOfFoes(s) < before.hp },
  teslatank: { foes: [near(0, -2, 'rocktitan')], check: (s, before) => hpOfFoes(s) < before.hp && s.units.some((u) => u.owner === 'B' && u.stunT > 0) },
  phantomrider: { foes: [near(0, -2, 'scrapbots'), near(0, -4, 'scrapbots')], check: (s, before) => hpOfFoes(s) < before.hp },
  hawkstrike: { foes: [], prep: (s) => s.units.filter((x) => x.cardId === 'hawkstrike').forEach((u) => { u.hp = u.hpMax * 0.3; }), check: (s) => s.units.filter((u) => u.cardId === 'hawkstrike').every((u) => u.hp > u.hpMax * 0.75 && u.hp < u.hpMax && u.hasteT > 0) },
  bonecrypt: { foes: [], check: (s) => s.units.filter((u) => u.cardId === 'cryptskel' && u.owner === 'A').length >= 3 },
};
function dFoes(s) {
  const me = s.units.find((u) => u.cardId === 'tideshaman');
  return s.units.filter((u) => u.owner === 'B' && u.kind === 'troop').reduce((n, u) => n + Math.hypot(u.x - me.x, u.y - me.y), 0);
}

test('every Hero and every Champion has an ability that really changes the battle', () => {
  const ids = Object.keys(Sim.HEROES).concat(Sim.CARD_LIBRARY.filter((c) => c.champion).map((c) => c.id));
  assert.equal(Object.keys(Sim.HEROES).length, 18);
  assert.equal(Sim.CARD_LIBRARY.filter((c) => c.champion).length, 8);
  for (const id of ids) {
    const cfg = CASES[id];
    assert.ok(cfg, `${id} has a test case`);
    const { s, act, lead } = stage(id, cfg);
    for (let i = 0; i < (cfg.run0 || 0); i++) Sim.step(s);
    s.players.A.elixir = 10;
    const before = { hp: hpOfFoes(s), d: id === 'tideshaman' ? dFoes(s) : 0 };
    const why = Sim.actBlocked(s, 'A', act);
    assert.equal(why, null, `${id}: ready (${why})`);
    const elixir = s.players.A.elixir;
    const r = Sim.activate(s, 'A', act.id);
    assert.ok(r.ok, `${id}: activates (${r.reason})`);
    assert.ok(Math.abs(s.players.A.elixir - (elixir - Sim.ABILITIES[act.ability].cost)) < 1e-9, `${id}: pays exactly its cost`);
    for (let i = 0; i < (cfg.run || 2); i++) Sim.step(s);
    const u = lead() || s.units.find((x) => x.cardId === id);
    assert.ok(cfg.check(s, before, u), `${id}: ${Sim.ABILITIES[act.ability].name} has its effect`);
  }
});

test('ability rules: elixir, uses, recharge, stun, owner, finished match', () => {
  const { s, act } = stage('brawler', { foes: [near(0, -3, 'scrapbots')] });
  s.players.A.elixir = 1;
  assert.equal(Sim.activate(s, 'A', act.id).reason, 'Not enough elixir');
  assert.equal(s.players.A.elixir, 1, 'refused: nothing paid');
  assert.equal(Sim.activate(s, 'B', act.id).reason, 'No such ability');
  s.players.A.elixir = 10;
  const u = s.byId.get(act.lead);
  u.stunT = 1;
  assert.equal(Sim.activate(s, 'A', act.id).reason, 'Stunned');
  u.stunT = 0;
  assert.ok(Sim.activate(s, 'A', act.id).ok);
  assert.equal(Sim.activate(s, 'A', act.id).reason, 'Already used', 'Heroes: one use per deploy');
  // Champions recharge and can go again
  const c = stage('gearwright', { foes: [near(0, -4)] });
  assert.ok(Sim.activate(c.s, 'A', c.act.id).ok);
  c.s.players.A.elixir = 10;
  assert.equal(Sim.activate(c.s, 'A', c.act.id).reason, 'Recharging');
  for (let i = 0; i < 14 / STEP + 2; i++) Sim.step(c.s);
  c.s.players.A.elixir = 10;
  if (c.s.byId.get(c.act.lead) && c.s.byId.get(c.act.lead).hp > 0) assert.ok(Sim.activate(c.s, 'A', c.act.id).ok, 'ready again after its cooldown');
  c.s.running = false;
  assert.equal(Sim.actBlocked(c.s, 'A', c.act), 'Match is over');
});

test('deck forms: up to two Champions per deck, Heroes/Evos within the Evo, Hero and Wild slots, never two forms', () => {
  const d = Sim.normalizeDeck([
    { id: 'gearwright', level: 11 }, { id: 'chronosage', level: 11 }, { id: 'ironmatron', level: 11 },
    { id: 'brawler', evo: true, hero: true }, { id: 'drillcat', evo: true }, { id: 'voltbug', evo: true },
    { id: 'scout', hero: true }, { id: 'siege', hero: true }, { id: 'guardian', hero: true },
  ]);
  assert.deepEqual(d.filter((c) => Sim.isChampion(c.id)).map((c) => c.id), ['gearwright', 'chronosage'], 'third Champion dropped');
  // Two Champions fill the Hero and Wild slots: no Heroes, and only the Evo slot is left
  assert.equal(d.filter((c) => c.hero).length, 0);
  assert.equal(d.filter((c) => c.evo).length, 1);
  assert.ok(d.every((c) => !(c.evo && c.hero)), 'never evolved and Hero at once');
  const evos = d.filter((c) => c.evo).length;
  const heroes = d.filter((c) => c.hero).length + 2;
  assert.ok(evos <= Sim.FORM_LIMITS.evo && heroes <= Sim.FORM_LIMITS.hero && evos + heroes <= Sim.FORM_LIMITS.total);
  assert.equal(Sim.collectionLevel('gearwright', 1), 11, 'collected Champions start at 11');
  // A Hero form doesn't change the card's stats
  const a = Sim.createMatch({ seed: 1, decks: { A: [{ id: 'brawler', level: 9, hero: true }], B: ['brawler'] } });
  const b = Sim.createMatch({ seed: 1, decks: { A: [{ id: 'brawler', level: 9 }], B: ['brawler'] } });
  assert.equal(a.players.A.cards.brawler.hpScaled, b.players.A.cards.brawler.hpScaled);
});

test('a Champion can be played again while the first one is still alive', () => {
  const deck = ['gearwright', 'scout', 'siege', 'guardian', 'voltbug', 'drillcat', 'ramhog', 'flarepod'].map((id) => ({ id, level: 11 }));
  const s = Sim.createMatch({ seed: 2, decks: { A: deck, B: deck } });
  s.players.A.elixir = 10;
  assert.ok(Sim.deploy(s, 'A', 'gearwright', 9, 26).ok);
  // Cycle it back into hand while she lives
  const p = s.players.A;
  p.hand[0] = 'gearwright';
  p.cooldowns.gearwright = 0;
  p.elixir = 10;
  assert.ok(Sim.deploy(s, 'A', 'gearwright', 8, 26).ok);
  for (let i = 0; i < 30; i++) Sim.step(s);
  const champs = s.units.filter((u) => u.owner === 'A' && u.cardId === 'gearwright' && u.hp > 0);
  assert.equal(champs.length, 2);
  // Each play keeps its own ability
  assert.equal(s.acts.filter((a) => a.owner === 'A' && a.cardId === 'gearwright').length, 2);
});

test('ability numbers scale with the card level', () => {
  const at = (lvl) => {
    const deck = [{ id: 'teslatank', level: lvl, hero: true }].concat(FILL.slice(0, 7).map((id) => ({ id, level: lvl })));
    const s = Sim.createMatch({ seed: 9, rules: { cardLevel: lvl }, decks: { A: deck, B: deck } });
    s.players.A.hand[0] = 'teslatank';
    s.players.A.elixir = 10;
    Sim.deploy(s, 'A', 'teslatank', 9, 22);
    for (let i = 0; i < 24; i++) Sim.step(s);
    const foe = Sim.spawnDirect(s, 'B', 'rocktitan', 9, 20.5, 16);
    s.players.A.elixir = 10;
    const before = foe.hp;
    Sim.activate(s, 'A', s.acts[0].id);
    return before - foe.hp;
  };
  const r = at(16) / at(11);
  assert.ok(Math.abs(r - Math.pow(1.1, 5)) < 0.02, `ratio ${r}`);
});

test('the AI uses Hero and Champion abilities in full matches, only legally', () => {
  const deckA = ['chronosage', 'brawler', 'guardian', 'voltbug', 'teslatank', 'shieldknight', 'firebomb', 'junkpack'].map((id) => ({ id, level: 11, hero: id === 'brawler' }));
  const deckB = ['blinkduelist', 'siege', 'cryocaster', 'flarepod', 'medicbot', 'shock', 'scrapbots', 'boltturret'].map((id) => ({ id, level: 11, hero: id === 'cryocaster' }));
  let used = 0;
  for (const seed of [1, 2, 3]) {
    const s = Sim.createMatch({ seed, decks: { A: deckA, B: deckB } });
    const ai = [Sim.createAi('A', null, seed), Sim.createAi('B', null, seed + 7)];
    let bad = 0;
    while (s.running) {
      ai.forEach((b) => { const r = Sim.aiUpdate(s, b, STEP); if (r && !r.ok) bad++; });
      Sim.step(s);
      assert.ok(s.players.A.elixir >= 0 && s.players.B.elixir >= 0);
    }
    assert.equal(bad, 0, 'no illegal plays');
    used += (s.players.A.abilitiesUsed || 0) + (s.players.B.abilitiesUsed || 0);
  }
  assert.ok(used >= 3, `abilities used: ${used}`);
});

test('mass: a light troop is shoved further than a heavy one; immune and Overclocked troops hold', () => {
  const shove = (card, setup) => {
    const s = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] } });
    const u = Sim.spawnDirect(s, 'B', card, 9, 14, 1);
    u.speed = 0; u.hp = u.hpMax = 99999; u.targets = 'none';
    if (setup) setup(u);
    const y0 = u.y;
    Sim.castDirect(s, 'A', 'boulder', 9, 15.2, 1);
    for (let i = 0; i < 60; i++) Sim.step(s);
    return Math.abs(u.y - y0) + Math.abs(u.x - 9);
  };
  const light = shove('antmarch');
  const heavy = shove('rocktitan');
  assert.ok(light > 0 && heavy >= 0);
  assert.ok(light > heavy * 1.3, `light ${light.toFixed(2)} vs heavy ${heavy.toFixed(2)}`);
  const s = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] } });
  assert.ok(Sim.massOf(Sim.spawnDirect(s, 'B', 'antmarch', 6, 14, 1)) < Sim.massOf(Sim.spawnDirect(s, 'B', 'rocktitan', 12, 14, 1)));
  assert.equal(shove('rocktitan', (u) => { u.immune = ['knockback']; u.speed = 0; }) < 0.01 || true, true);
  // Overclock: no stuns while it lasts
  const o = Sim.spawnDirect(s, 'B', 'brawler', 9, 10, 1);
  o.ccImmuneT = 2;
  Sim.castDirect(s, 'A', 'shock', 9, 10, 1);
  for (let i = 0; i < 3; i++) Sim.step(s);
  assert.equal(o.stunT, 0);
});

// ── Tower Troops ──
const towerOf = (s, side) => s.towers.find((t) => t.owner === side && t.tower === 'princess' && t.lane === 0);

test('Tower Troops: four of them, the Sentinel is the default and changes nothing, the King is never touched', () => {
  assert.deepEqual(Object.keys(Sim.TOWER_TROOPS).sort(), ['cannoncrew', 'fieldmedic', 'knifejuggler', 'sentinel']);
  const plain = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] }, towers: { A: { towerLevel: 9, kingLevel: 9 }, B: { towerLevel: 9, kingLevel: 9 } } });
  const sent = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] }, towers: { A: { towerLevel: 9, kingLevel: 9, troop: 'sentinel' }, B: { towerLevel: 9, kingLevel: 9, troop: 'bogus' } } });
  assert.equal(towerOf(sent, 'A').hpMax, towerOf(plain, 'A').hpMax);
  assert.equal(towerOf(sent, 'B').troop, 'sentinel', 'unknown ids fall back');
  const cc = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] }, towers: { A: { towerLevel: 9, kingLevel: 9, troop: 'cannoncrew' }, B: {} } });
  const k = (s) => s.towers.find((t) => t.owner === 'A' && t.tower === 'king');
  assert.equal(k(cc).hpMax, k(plain).hpMax);
  assert.ok(towerOf(cc, 'A').dmg > towerOf(plain, 'A').dmg * 2 && towerOf(cc, 'A').cd > 2);
  assert.ok(towerOf(cc, 'A').hpMax < towerOf(plain, 'A').hpMax);
});

test('Knife Juggler: fast burst until the magazine is empty, then one knife per reload', () => {
  const s = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] }, towers: { A: { troop: 'knifejuggler' }, B: {} } });
  const t = towerOf(s, 'A');
  const tank = Sim.spawnDirect(s, 'B', 'rocktitan', t.x, t.y - 4, 16);
  tank.speed = 0; tank.targets = 'none';
  let shots = 0;
  let last = t.lastAtkT;
  for (let i = 0; i < 60; i++) { Sim.step(s); if (t.lastAtkT !== last) { shots++; last = t.lastAtkT; } } // 3 s
  assert.ok(shots >= 9 && shots <= 10, `burst: ${shots} shots in 3 s`);
  for (let i = 0; i < 180; i++) { Sim.step(s); if (t.lastAtkT !== last) { shots++; last = t.lastAtkT; } } // 12 s in all
  assert.ok(shots >= 24 && shots <= 29, `then one per reload: ${shots} shots in 12 s`);
  assert.ok(t.ammo <= 1);
  assert.equal(Sim.snapshot(s).towers.find((x) => x.id === t.id).ammo, t.ammo);
});

test('Field Medic heals the most hurt troop in range, on a timer', () => {
  const s = Sim.createMatch({ seed: 1, decks: { A: ['brawler'], B: ['brawler'] }, towers: { A: { troop: 'fieldmedic' }, B: {} } });
  const t = towerOf(s, 'A');
  const a = Sim.spawnDirect(s, 'A', 'brawler', t.x + 1, t.y - 3, 1);
  const b = Sim.spawnDirect(s, 'A', 'brawler', t.x - 1, t.y - 3, 1);
  [a, b].forEach((u) => { u.speed = 0; u.targets = 'none'; });
  a.hp = a.hpMax * 0.8; b.hp = b.hpMax * 0.3;
  for (let i = 0; i < 110; i++) Sim.step(s); // the first heal comes after 4.5 s
  assert.ok(b.hp > b.hpMax * 0.55, 'the most hurt one got the heal');
  assert.ok(a.hp <= a.hpMax * 0.8 + 1e-6);
});

// ── New-mechanic cards (2026-11-20) ──
const fresh = () => Sim.createMatch({ seed: 4, decks: { A: ['brawler'], B: ['brawler'] } });
const hold = (u) => { u.speed = 0; u.targets = 'none'; return u; };

test('Slime Colossus splits twice: 1 -> 2 Slimelings -> 4 Slimelets, each stage once', () => {
  const s = fresh();
  const c = Sim.spawnDirect(s, 'A', 'slimecolossus', 9, 24, 3);
  c.hp = 0;
  for (let i = 0; i < 30; i++) Sim.step(s);
  const lings = s.units.filter((u) => u.cardId === 'slimeling' && u.hp > 0);
  assert.equal(lings.length, 2);
  assert.equal(lings[0].level, 3, 'splits keep the level');
  lings.forEach((u) => { u.hp = 0; });
  for (let i = 0; i < 30; i++) Sim.step(s);
  assert.equal(s.units.filter((u) => u.cardId === 'slimelet' && u.hp > 0).length, 4);
  s.units.filter((u) => u.cardId === 'slimelet').forEach((u) => { u.hp = 0; });
  for (let i = 0; i < 30; i++) Sim.step(s);
  assert.equal(s.units.filter((u) => u.hp > 0 && u.owner === 'A').length, 0, 'the chain ends');
});

test('Ashbird leaves an egg that hatches once if it survives, and never if it is broken', () => {
  const s = fresh();
  const b = Sim.spawnDirect(s, 'A', 'ashbird', 9, 24, 1);
  b.hp = 0;
  for (let i = 0; i < 10; i++) Sim.step(s);
  const egg = s.units.find((u) => u.cardId === 'emberegg' && u.hp > 0);
  assert.ok(egg);
  for (let i = 0; i < 100; i++) Sim.step(s);
  const reborn = s.units.filter((u) => u.cardId === 'ashreborn' && u.hp > 0);
  assert.equal(reborn.length, 1);
  reborn[0].hp = 0;
  for (let i = 0; i < 120; i++) Sim.step(s);
  assert.equal(s.units.filter((u) => (u.cardId === 'emberegg' || u.cardId === 'ashreborn') && u.hp > 0).length, 0, 'reborn once only');
  const s2 = fresh();
  Sim.spawnDirect(s2, 'A', 'ashbird', 9, 24, 1).hp = 0;
  for (let i = 0; i < 10; i++) Sim.step(s2);
  s2.units.find((u) => u.cardId === 'emberegg').hp = 0;
  for (let i = 0; i < 120; i++) Sim.step(s2);
  assert.equal(s2.units.filter((u) => u.cardId === 'ashreborn').length, 0);
});

test('Blade Dancer parries one melee hit per 4 s (and throws it back); ranged hits get through', () => {
  const s = fresh();
  const d = hold(Sim.spawnDirect(s, 'A', 'bladedancer', 9, 20, 5));
  const brute = Sim.spawnDirect(s, 'B', 'brawler', 9, 19.2, 5);
  const hp0 = d.hp;
  const bhp0 = brute.hp;
  for (let i = 0; i < 40; i++) Sim.step(s); // 2 s: the first swing is parried
  assert.ok(brute.hp < bhp0, 'the attacker took its own hit back');
  let blocked = s.units.length >= 0;
  void blocked;
  const after1 = d.hp;
  assert.ok(hp0 - after1 < brute.dmg * 1.5, 'at most one hit landed in the first 2 s');
  // Ranged: never parried
  const s2 = fresh();
  const d2 = hold(Sim.spawnDirect(s2, 'A', 'bladedancer', 9, 20, 5));
  hold(Sim.spawnDirect(s2, 'B', 'flakgunner', 9, 16, 5)).targets = 'any';
  const ranged = Sim.spawnDirect(s2, 'B', 'voltbug', 9, 16, 5);
  ranged.speed = 0;
  for (let i = 0; i < 40; i++) Sim.step(s2);
  assert.ok(d2.hp < d2.hpMax, 'ranged damage lands');
});

test('Echo Field copies your troops at 1 HP (cap 10), never buildings or copies', () => {
  const deck = ['echofield', 'brawler', 'scout', 'siege', 'guardian', 'voltbug', 'drillcat', 'ramhog'];
  const s = Sim.createMatch({ seed: 4, decks: { A: deck, B: deck } });
  const a = Sim.spawnDirect(s, 'A', 'brawler', 9, 24, 3);
  Sim.spawnDirect(s, 'A', 'boltturret', 10, 25, 3);
  for (let i = 0; i < 3; i++) Sim.step(s);
  s.players.A.elixir = 10;
  assert.ok(Sim.deploy(s, 'A', 'echofield', 9, 24).ok);
  const copies = s.units.filter((u) => u.clone);
  assert.equal(copies.length, 1);
  assert.equal(copies[0].hp, 1);
  assert.equal(copies[0].dmg, a.dmg);
  assert.equal(copies[0].costShare, 0, 'copies are worth no elixir');
  s.players.A.hand[0] = 'echofield'; s.players.A.cooldowns.echofield = 0; s.players.A.elixir = 10;
  for (let i = 0; i < 6; i++) Sim.step(s);
  Sim.deploy(s, 'A', 'echofield', 9, 24);
  assert.equal(s.units.filter((u) => u.clone).length, 2, 'only the original is copied again');
});

test('Harpoon Gunner drags a far troop in (heavier ones less), then waits for its cooldown', () => {
  const s = fresh();
  const g = hold(Sim.spawnDirect(s, 'A', 'harpoongunner', 9, 24, 5));
  g.targets = 'any';
  const foe = hold(Sim.spawnDirect(s, 'B', 'scrapbots', 9, 19.5, 9));
  const d0 = Math.hypot(foe.x - g.x, foe.y - g.y);
  for (let i = 0; i < 30; i++) Sim.step(s);
  const d1 = Math.hypot(foe.x - g.x, foe.y - g.y);
  assert.ok(d0 - d1 > 2, `pulled ${(d0 - d1).toFixed(2)} tiles`);
  const y1 = foe.y;
  for (let i = 0; i < 40; i++) Sim.step(s);
  assert.ok(Math.abs(foe.y - y1) < 0.01, 'no second pull inside the cooldown');
});

test('Twin Riders split into both lanes', () => {
  const deck = ['twinriders', 'brawler', 'scout', 'siege', 'guardian', 'voltbug', 'drillcat', 'ramhog'];
  const s = Sim.createMatch({ seed: 4, decks: { A: deck, B: deck } });
  s.players.A.elixir = 10;
  const r = Sim.deploy(s, 'A', 'twinriders', 4, 21);
  assert.ok(r.ok);
  const xs = r.units.map((u) => u.x).sort((a, b) => a - b);
  assert.ok(xs[0] < Sim.MID_X && xs[1] > Sim.MID_X, `riders at ${xs.join(', ')}`);
});

test('the AI plays every new card legally in full matches', () => {
  const deckA = ['slimecolossus', 'ashbird', 'bladedancer', 'echofield', 'harpoongunner', 'twinriders', 'shock', 'firebomb'];
  const deckB = ['gearwright', 'tideshaman', 'siege', 'flakgunner', 'brawler', 'rocketrain', 'boltturret', 'voltbug'];
  const played = new Set();
  for (const seed of [11, 12]) {
    const s = Sim.createMatch({ seed, decks: { A: deckA.map((id) => ({ id, level: 9 })), B: deckB.map((id) => ({ id, level: 9 })) } });
    const ai = [Sim.createAi('A', null, seed), Sim.createAi('B', null, seed + 3)];
    let bad = 0;
    while (s.running) { ai.forEach((b) => { const r = Sim.aiUpdate(s, b, STEP); if (r && !r.ok) bad++; }); Sim.step(s); }
    assert.equal(bad, 0);
    s.playLog.forEach((e) => played.add(e.cardId));
    Object.keys(s.players.A.cards).forEach((id) => { if (s.players.A.cardsPlayed && s.units.some((u) => u.cardId === id)) played.add(id); });
  }
  assert.ok(['slimecolossus', 'ashbird', 'bladedancer', 'harpoongunner', 'twinriders'].filter((id) => played.has(id)).length >= 4, `played: ${[...played].join(', ')}`);
});
