/*
 * Siege Chess: a turn-based tactics mode (added 2026-10-24). An original design inspired by chess
 * and the card roster; it does not use the real-time engine.
 *
 * Board: 7 columns × 9 rows. You (A) are at the bottom, the opponent (B) at the top. Each side has
 * a King (the objective) on its back row, guarded by two Barricades.
 *
 * A turn: you gain elixir, then in any order you may
 *   - deploy pieces you can afford into your three back rows (a new piece can't act this turn)
 *   - with each of your pieces: move once, then attack once (attacking ends that piece's turn)
 * then End Turn: your Turrets and your King fire at the nearest enemy in range.
 *
 * Win by destroying the enemy King. After 24 turns each, the healthier King wins (then more piece
 * value on the board, then a draw).
 *
 * Pure and deterministic; the page draws it (prototype_siege.js) and the AI plays through aiTurn().
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.SiegeChess = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';

  const W = 7;
  const H = 9;
  const TURN_LIMIT = 24;   // turns per side
  const MAX_ELIXIR = 10;
  const GAIN = 3;

  // move: 'step' (1 cell, 8 directions) | 'charge' (up to 2 cells in a straight orthogonal line) |
  //       'leap' (chess knight jump) | 'none'
  // attack: 'adjacent' (8 dir) | 'ortho' (adjacent orthogonal) | 'line' (straight line up to range, blocked) |
  //         'lob' (any cell at distance minRange..range, not blocked; splash) | 'auto' (fires at end of turn)
  const PIECES = {
    brawler: { name: 'Brawler', icon: '🥊', cost: 3, hp: 10, atk: 4, move: 'step', attack: 'adjacent', text: 'Steps 1 in any direction; hits an adjacent enemy.' },
    ranger: { name: 'Ranger', icon: '🏹', cost: 3, hp: 6, atk: 3, move: 'step', attack: 'line', range: 3, text: 'Shoots up to 3 cells in a straight line (blocked by any piece).' },
    lancer: { name: 'Ram Lancer', icon: '🐗', cost: 4, hp: 8, atk: 4, move: 'charge', attack: 'ortho', structMult: 2, text: 'Charges up to 2 cells straight; double damage to Kings, Barricades and Turrets.' },
    bomber: { name: 'Mortar', icon: '💣', cost: 4, hp: 5, atk: 3, move: 'step', attack: 'lob', range: 3, minRange: 2, splash: 0.5, text: 'Lobs at 2–3 cells (over pieces); half damage to enemies next to the target.' },
    guardian: { name: 'Guardian', icon: '🛡️', cost: 4, hp: 14, atk: 2, move: 'step', attack: 'adjacent', aura: 1, text: 'Friendly pieces next to it take 1 less damage.' },
    assassin: { name: 'Phantom', icon: '👻', cost: 3, hp: 6, atk: 5, move: 'leap', attack: 'adjacent', text: 'Jumps like a chess knight (over anything); hits adjacent.' },
    turret: { name: 'Turret', icon: '🗼', cost: 4, hp: 10, atk: 2, move: 'none', attack: 'auto', range: 2, structure: true, text: 'Doesn\'t move. At the end of your turn it hits the nearest enemy within 2.' },
    king: { name: 'King', icon: '👑', hp: 24, atk: 3, move: 'none', attack: 'auto', range: 2, structure: true, king: true, text: 'Your objective. Hits the nearest enemy within 2 at the end of your turn.' },
    wall: { name: 'Barricade', icon: '🧱', hp: 12, atk: 0, move: 'none', attack: 'none', structure: true, text: 'Blocks movement and line shots.' },
  };
  const DEPLOYABLE = ['brawler', 'ranger', 'lancer', 'bomber', 'guardian', 'assassin', 'turret'];
  const VALUE = { brawler: 3, ranger: 3, lancer: 4, bomber: 4, guardian: 4, assassin: 3, turret: 4, wall: 2, king: 0 };

  const enemy = (s) => (s === 'A' ? 'B' : 'A');
  const dist = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
  const inside = (x, y) => x >= 0 && x < W && y >= 0 && y < H;

  function rngOf(g) {
    let t = (g.rs = (g.rs + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  function createGame(o) {
    const opts = o || {};
    const g = { v: 1, rs: ((opts.seed >>> 0) || 1) ^ 0x51ed27, nextId: 1, pieces: [], turn: 'A', turnNo: { A: 1, B: 0 }, elixir: { A: 4, B: 5 }, winner: null, reason: null, log: [], fx: [] };
    const add = (type, side, x, y) => g.pieces.push({ id: g.nextId++, type, side, x, y, hp: PIECES[type].hp, max: PIECES[type].hp, moved: false, attacked: false, fresh: false });
    add('king', 'A', 3, 8); add('wall', 'A', 2, 7); add('wall', 'A', 4, 7);
    add('king', 'B', 3, 0); add('wall', 'B', 2, 1); add('wall', 'B', 4, 1);
    return g;
  }

  const at = (g, x, y) => g.pieces.find((p) => p.hp > 0 && p.x === x && p.y === y) || null;
  const byId = (g, id) => g.pieces.find((p) => p.id === id && p.hp > 0) || null;
  const king = (g, side) => g.pieces.find((p) => p.type === 'king' && p.side === side);

  function deployCells(g, side) {
    const out = [];
    const rows = side === 'A' ? [6, 7, 8] : [0, 1, 2];
    rows.forEach((y) => { for (let x = 0; x < W; x++) if (!at(g, x, y)) out.push({ x, y }); });
    return out;
  }

  function moveCells(g, p) {
    const d = PIECES[p.type];
    const out = [];
    if (d.move === 'step') {
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue;
        const x = p.x + dx; const y = p.y + dy;
        if (inside(x, y) && !at(g, x, y)) out.push({ x, y });
      }
    } else if (d.move === 'charge') {
      [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([dx, dy]) => {
        for (let k = 1; k <= 2; k++) {
          const x = p.x + dx * k; const y = p.y + dy * k;
          if (!inside(x, y) || at(g, x, y)) break;
          out.push({ x, y });
        }
      });
    } else if (d.move === 'leap') {
      [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]].forEach(([dx, dy]) => {
        const x = p.x + dx; const y = p.y + dy;
        if (inside(x, y) && !at(g, x, y)) out.push({ x, y });
      });
    }
    return out;
  }

  /** Enemy pieces this piece could attack from (fx, fy) (default: where it stands). */
  function attackTargets(g, p, fx, fy) {
    const d = PIECES[p.type];
    const from = { x: fx == null ? p.x : fx, y: fy == null ? p.y : fy };
    const foes = g.pieces.filter((q) => q.hp > 0 && q.side !== p.side);
    if (d.attack === 'adjacent') return foes.filter((q) => dist(q, from) === 1);
    if (d.attack === 'ortho') return foes.filter((q) => Math.abs(q.x - from.x) + Math.abs(q.y - from.y) === 1);
    if (d.attack === 'lob') return foes.filter((q) => { const k = dist(q, from); return k >= d.minRange && k <= d.range; });
    if (d.attack === 'line') {
      const out = [];
      for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
        if (!dx && !dy) continue;
        for (let k = 1; k <= d.range; k++) {
          const x = from.x + dx * k; const y = from.y + dy * k;
          if (!inside(x, y)) break;
          const q = at(g, x, y);
          if (q && q !== p) { if (q.side !== p.side) out.push(q); break; }
        }
      }
      return out;
    }
    return [];
  }

  function damageTo(g, attacker, target, base) {
    let dmg = base;
    if (PIECES[attacker.type].structMult && PIECES[target.type].structure) dmg *= PIECES[attacker.type].structMult;
    // Guardian aura
    const guarded = g.pieces.some((q) => q.hp > 0 && q.side === target.side && q.type === 'guardian' && q !== target && dist(q, target) === 1);
    if (guarded) dmg = Math.max(1, dmg - PIECES.guardian.aura);
    return dmg;
  }
  function hit(g, attacker, target, base, tag) {
    const dmg = damageTo(g, attacker, target, base);
    target.hp = Math.max(0, target.hp - dmg);
    g.fx.push({ type: 'hit', from: attacker.id, to: target.id, dmg, tag });
    g.log.push(`${attacker.side === 'A' ? 'Your' : 'AI'} ${PIECES[attacker.type].name} hit ${target.side === 'A' ? 'your' : 'the AI\'s'} ${PIECES[target.type].name} for ${dmg}${target.hp <= 0 ? ' (destroyed)' : ''}`);
    if (g.log.length > 60) g.log.splice(0, g.log.length - 60);
    if (target.hp <= 0) {
      g.fx.push({ type: 'down', id: target.id, piece: target.type, side: target.side });
      if (target.type === 'king') { g.winner = attacker.side; g.reason = 'king'; }
    }
    return dmg;
  }

  /**
   * Do one action for `side`. a = { type: 'deploy', piece, x, y } | { type: 'move', id, x, y } |
   * { type: 'attack', id, target } | { type: 'end' }. Returns { ok, reason? }.
   */
  function act(g, side, a) {
    if (g.winner) return { ok: false, reason: 'The game is over.' };
    if (g.turn !== side) return { ok: false, reason: 'Not your turn.' };
    if (!a || typeof a !== 'object') return { ok: false, reason: 'No action.' };
    if (a.type === 'deploy') {
      const d = PIECES[a.piece];
      if (!d || !DEPLOYABLE.includes(a.piece)) return { ok: false, reason: 'Unknown piece.' };
      if (g.elixir[side] < d.cost) return { ok: false, reason: 'Not enough elixir.' };
      if (!deployCells(g, side).some((c) => c.x === a.x && c.y === a.y)) return { ok: false, reason: 'Deploy in your three back rows, on an empty cell.' };
      g.elixir[side] -= d.cost;
      g.pieces.push({ id: g.nextId++, type: a.piece, side, x: a.x, y: a.y, hp: d.hp, max: d.hp, moved: true, attacked: true, fresh: true });
      g.log.push(`${side === 'A' ? 'You' : 'AI'}: deployed ${d.name}`);
      return { ok: true };
    }
    if (a.type === 'move') {
      const p = byId(g, a.id);
      if (!p || p.side !== side) return { ok: false, reason: 'Not your piece.' };
      if (p.moved || p.attacked) return { ok: false, reason: p.fresh ? 'New pieces act next turn.' : 'This piece already moved.' };
      if (!moveCells(g, p).some((c) => c.x === a.x && c.y === a.y)) return { ok: false, reason: 'Can\'t move there.' };
      p.x = a.x; p.y = a.y; p.moved = true;
      return { ok: true };
    }
    if (a.type === 'attack') {
      const p = byId(g, a.id);
      const t = byId(g, a.target);
      if (!p || p.side !== side) return { ok: false, reason: 'Not your piece.' };
      if (p.attacked) return { ok: false, reason: p.fresh ? 'New pieces act next turn.' : 'This piece already attacked.' };
      if (!t || !attackTargets(g, p).includes(t)) return { ok: false, reason: 'Not a legal target.' };
      const d = PIECES[p.type];
      hit(g, p, t, d.atk, 'attack');
      if (d.splash) g.pieces.filter((q) => q.hp > 0 && q.side !== side && q !== t && dist(q, t) === 1).forEach((q) => hit(g, p, q, Math.max(1, Math.round(d.atk * d.splash)), 'splash'));
      p.attacked = true; p.moved = true;
      return { ok: true };
    }
    if (a.type === 'end') { endTurn(g); return { ok: true }; }
    return { ok: false, reason: 'Unknown action.' };
  }

  function endTurn(g) {
    const side = g.turn;
    // Structures that fire at the end of their owner's turn
    g.pieces.filter((p) => p.hp > 0 && p.side === side && PIECES[p.type].attack === 'auto').forEach((p) => {
      if (g.winner) return;
      const d = PIECES[p.type];
      const targets = g.pieces.filter((q) => q.hp > 0 && q.side !== side && dist(q, p) <= d.range).sort((a, b) => dist(a, p) - dist(b, p) || a.hp - b.hp || a.id - b.id);
      if (targets[0]) hit(g, p, targets[0], d.atk, 'auto');
    });
    g.pieces = g.pieces.filter((p) => p.hp > 0 || p.type === 'king');
    if (g.winner) return;
    const next = enemy(side);
    if (side === 'B' && g.turnNo.B >= TURN_LIMIT && g.turnNo.A >= TURN_LIMIT) { decideOnTime(g); return; }
    g.turn = next;
    g.turnNo[next] += 1;
    g.elixir[next] = Math.min(MAX_ELIXIR, g.elixir[next] + (g.turnNo[next] > 1 || next === 'B' ? GAIN : 0));
    g.pieces.forEach((p) => { if (p.side === next) { p.moved = false; p.attacked = false; p.fresh = false; } });
  }
  function decideOnTime(g) {
    const ka = king(g, 'A').hp;
    const kb = king(g, 'B').hp;
    const val = (s) => g.pieces.filter((p) => p.hp > 0 && p.side === s).reduce((n, p) => n + VALUE[p.type], 0);
    if (ka !== kb) { g.winner = ka > kb ? 'A' : 'B'; g.reason = 'kingHp'; return; }
    const va = val('A');
    const vb = val('B');
    if (va !== vb) { g.winner = va > vb ? 'A' : 'B'; g.reason = 'value'; return; }
    g.winner = 'draw';
    g.reason = 'draw';
  }

  // ─── AI ─────────────────────────────────────────────────────────────────
  // Greedy, one piece at a time: each option (stay, or any legal move) is scored by the attack it
  // allows from there (damage, kills, the King), progress toward the enemy King, and how much enemy
  // damage could reach that cell next turn. Deploys answer threats near its own King first.
  const DIFF = { easy: { danger: 0.25, noise: 4, skip: 0.25 }, normal: { danger: 0.5, noise: 1.2, skip: 0.05 }, hard: { danger: 0.7, noise: 0.2, skip: 0 } };

  function threatAt(g, side, cell) {
    // Damage enemy pieces could deal to `cell` next turn (moving one step first, roughly)
    let t = 0;
    g.pieces.forEach((q) => {
      if (q.hp <= 0 || q.side === side) return;
      const d = PIECES[q.type];
      if (d.attack === 'none') return;
      const reach = d.attack === 'auto' ? d.range : d.attack === 'line' || d.attack === 'lob' ? d.range + 1 : d.move === 'leap' ? 3 : d.move === 'charge' ? 3 : 2;
      if (dist(q, cell) <= reach) t += d.atk;
    });
    return t;
  }
  function bestAttack(g, p, x, y) {
    let best = null;
    attackTargets(g, p, x, y).forEach((t) => {
      const dmg = damageTo(g, p, t, PIECES[p.type].atk);
      let v = dmg * 2 + (dmg >= t.hp ? 6 + VALUE[t.type] * 2 : 0) + (t.type === 'king' ? 8 + dmg * 2 : 0);
      if (PIECES[p.type].splash) v += g.pieces.filter((q) => q.hp > 0 && q.side !== p.side && q !== t && dist(q, t) === 1).length * 2;
      if (!best || v > best.v) best = { t, v };
    });
    return best;
  }
  function aiPieceTurn(g, side, p, cfg) {
    const foeKing = king(g, enemy(side));
    const options = [{ x: p.x, y: p.y, move: false }].concat(p.moved ? [] : moveCells(g, p).map((c) => ({ ...c, move: true })));
    let best = null;
    options.forEach((o) => {
      const atk = p.attacked ? null : bestAttack(g, p, o.x, o.y);
      let v = atk ? atk.v : 0;
      // Pull toward the enemy King (melee pieces more), but keep rangers a little back
      v -= dist(o, foeKing) * (PIECES[p.type].attack === 'lob' || PIECES[p.type].attack === 'line' ? 0.9 : 2);
      v -= threatAt(g, side, o) * cfg.danger * (p.hp <= 4 ? 1.6 : 1);
      v += (rngOf(g) - 0.5) * cfg.noise;
      if (!best || v > best.v) best = { ...o, v, atk };
    });
    if (!best) return;
    if (best.move) act(g, side, { type: 'move', id: p.id, x: best.x, y: best.y });
    const atk = !p.attacked && bestAttack(g, p, p.x, p.y);
    if (atk && atk.v > 0) act(g, side, { type: 'attack', id: p.id, target: atk.t.id });
  }
  function aiDeploy(g, side, cfg) {
    const myKing = king(g, side);
    for (let guard = 0; guard < 6; guard++) {
      const cells = deployCells(g, side);
      if (!cells.length) return;
      const near = g.pieces.filter((q) => q.hp > 0 && q.side !== side && dist(q, myKing) <= 4);
      const affordable = DEPLOYABLE.filter((t) => PIECES[t].cost <= g.elixir[side]);
      if (!affordable.length) return;
      if (rngOf(g) < cfg.skip) return;
      let type;
      if (near.length) type = affordable.includes('guardian') && near.length > 1 ? 'guardian' : affordable.includes('ranger') ? 'ranger' : affordable[0];
      else {
        const prefer = ['lancer', 'assassin', 'brawler', 'bomber', 'ranger', 'turret'];
        const mine = g.pieces.filter((q) => q.hp > 0 && q.side === side && q.type !== 'king' && q.type !== 'wall').length;
        if (mine >= 6 && g.elixir[side] < 8) return; // keep some elixir for answers
        type = prefer.filter((t) => affordable.includes(t))[Math.floor(rngOf(g) * Math.min(3, prefer.filter((t) => affordable.includes(t)).length))];
      }
      if (!type) return;
      // Where: toward the threat, or the lane closest to the enemy King
      const aim = near[0] || king(g, enemy(side));
      const cell = cells.slice().sort((a, b) => dist(a, aim) - dist(b, aim) || threatAt(g, side, a) - threatAt(g, side, b))[0];
      act(g, side, { type: 'deploy', piece: type, x: cell.x, y: cell.y });
    }
  }
  /** Play a whole AI turn (deploys, every piece, end turn). Returns the number of actions taken. */
  function aiTurn(g, side, difficulty) {
    const cfg = DIFF[difficulty] || DIFF.normal;
    if (g.turn !== side || g.winner) return 0;
    const before = g.log.length + g.fx.length;
    aiDeploy(g, side, cfg);
    const order = ['assassin', 'lancer', 'brawler', 'guardian', 'bomber', 'ranger'];
    g.pieces.filter((p) => p.hp > 0 && p.side === side && order.includes(p.type) && !p.fresh)
      .sort((a, b) => order.indexOf(a.type) - order.indexOf(b.type))
      .forEach((p) => { if (!g.winner && rngOf(g) >= cfg.skip / 2) aiPieceTurn(g, side, p, cfg); });
    const n = g.log.length + g.fx.length - before;
    if (!g.winner) act(g, side, { type: 'end' });
    return n;
  }

  return { W, H, TURN_LIMIT, MAX_ELIXIR, GAIN, PIECES, DEPLOYABLE, createGame, act, aiTurn, deployCells, moveCells, attackTargets, at, byId, king };
});
