'use strict';
// WHALESHIP — infrastructure battleship server.
// One small process: WebSocket game protocol + static client + JSON-on-disk persistence.
// Boards 10/20/30, salvo fire, whale powers, AI captains. No time limits: matches persist across restarts.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { WebSocketServer } = require('ws');
const names = require('./names.js');

const PORT = Number(process.env.PORT || 8080);
const DATA = process.env.DATA_DIR || '/data';
const WEB = path.resolve(process.env.WEB_ROOT || path.join(__dirname, 'web'));
const BASE = '/whaleship';
const AUTH_BRIDGE = process.env.AUTH_BRIDGE || '';
const AUTH_SECRET = process.env.AUTH_SECRET || '';
const AUTH_COOKIE = process.env.AUTH_COOKIE || 'session';   // cookie forwarded to the optional identity bridge
const INVITE_BASE = process.env.INVITE_BASE || '';
const CHEETAH_SERVER_ROOM = process.env.CHEETAH_SERVER_ROOM || '';
const LOGIN_URL = process.env.LOGIN_URL || '';               // e.g. https://example.com/login/?next= — shows a Sign in button           // e.g. https://example.com/whaleship — defaults to the page's own URL
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const MAX_ACTIVE = Number(process.env.MAX_ACTIVE || 400);
const FORFEIT_AFTER = Number(process.env.FORFEIT_AFTER || 7 * 24 * 3600);     // opponent silent this long → you may claim
const LOBBY_TTL = 30 * 24 * 3600 * 1000;                                       // nobody joined in 30 days → close
const MDIR = path.join(DATA, 'matches'), RESULTS = path.join(DATA, 'results.jsonl');
fs.mkdirSync(MDIR, { recursive: true });

/* ---------------- rules ---------------- */
const SIZES = [9, 10, 15, 18, 20, 30, 36];   // 9 = QUICK: 3×3 sectors (A–I) of 3×3 = 9×9 cells (v0.18)
   // 36 = the sector map: 6×6 sectors (A–Z, 0–9) of 3×3 = 18×18 cells — the default and only new mode   // 15 = square sector map (5×5 sectors A–Y); 18 = 18×12 sector map (v0.7)                                                 // 18 = sector map: 18×12 = 6×4 sectors of 3×3
const DIM = size => size === 18 ? { w: 18, h: 12 } : size === 36 ? { w: 18, h: 18 } : { w: size, h: size };
const FLEET_LENS = { 9: [5, 4, 3, 3, 2], 36: [6, 5, 5, 4, 4, 3, 3, 3, 2, 2], 10: [5, 4, 3, 3, 2], 15: [6, 5, 4, 4, 3, 3, 2, 2], 18: [6, 5, 4, 4, 3, 3, 2, 2], 20: [6, 5, 5, 4, 4, 3, 3, 3, 2, 2], 30: [7, 6, 6, 5, 5, 5, 4, 4, 4, 3, 3, 3, 3, 2, 2, 2] };
const SALVO = { 9: 3, 36: 4, 10: 1, 15: 3, 18: 3, 20: 4, 30: 6 };
const POWERS = { 9: { sonar: 1, depth: 1, tail: 1 }, 36: { sonar: 2, depth: 1, tail: 2 }, 10: { sonar: 1, depth: 1, tail: 1 }, 15: { sonar: 2, depth: 1, tail: 2 }, 18: { sonar: 2, depth: 1, tail: 2 }, 20: { sonar: 2, depth: 1, tail: 2 }, 30: { sonar: 3, depth: 2, tail: 2 } };
const KINDS = ['moby', 'k8s', 'walrus', 'tux', 'squid'];   // docker host · orchestrator · storage · linux host · proxy
function fleetFor(size) {
  const lens = FLEET_LENS[size];
  const kinds = lens.map((len, id) => size <= 10 ? id : len >= 6 ? 0 : len === 5 ? 1 : len === 4 ? 2 : len === 3 ? 3 : 4);
  const bases = lens.map((len, i) => `${KINDS[kinds[i]]}-${len}`), total = {}, seen = {};
  bases.forEach(b => total[b] = (total[b] || 0) + 1);
  return lens.map((len, id) => { const b = bases[id]; seen[b] = (seen[b] || 0) + 1; return { id, len, kind: kinds[id], name: total[b] > 1 ? b + String.fromCharCode(96 + seen[b]) : b }; });
}
const salvoFor = (m, s) => {
  const me = m.seats[s], live = sh => !isSunk(me, sh); let k = m.size === 10 ? 1 : Math.min(SALVO[m.size], me.ships.filter(live).length);
  // v0.18 endgame pace (rules matches): losing vessels costs at most one ping, and once the enemy is down to its last
  // two vessels everyone gets +1 "mop-up" ping — the final hunt no longer crawls along at one shot a turn.
  if (m.pace >= 1 && m.rules && m.size !== 10) { const op = m.seats[1 - s]; k = Math.max(k, SALVO[m.size] - 1); if (op && op.ships.filter(sh => !isSunk(op, sh)).length <= 2) k++; }
  if (warfare(m)) { if (roleUp(m, me, 'swarm')) k++; if (me.rolling) k--; }      // swarm orchestrates +1 ping; a rolling update costs one
  return Math.max(1, k);
};

/* ---------------- v3 rules: infrastructure roles, specials, firewalls, cluster chaos ---------------- */
// rules: 'classic' (plain salvo), 'warfare' (roles + specials), 'chaos' (warfare + Kubernetes events). Matches without
// m.rules are pre-v3 and keep the legacy sonar/depth/tail powers.
const RULES = ['classic', 'warfare', 'chaos'];
const warfare = m => m.rules === 'warfare' || m.rules === 'chaos';
const ROLE = { moby: 0, swarm: 1, walrus: 2, tux: 3, squid: 4 };
const C1 = { 9: 1, 10: 1, 15: 1, 18: 1, 20: 1, 30: 2, 36: 1 };
// Attack patterns are logical (dx, dy) offsets from the aimed cell (X = [0, 0]); rotatable ones turn 90° per step.
// They follow the real grid and cross sector borders; off-board cells are dropped. The client imports the same table.
const PATTERNS = {
  one: [[0, 0]],
  square: [[-1, -1], [0, -1], [1, -1], [-1, 0], [0, 0], [1, 0], [-1, 1], [0, 1], [1, 1]],
  tee: [[-1, -2], [0, -2], [1, -2], [0, -1], [0, 0]],                    // tail slap: flukes over the target
  cross: [[0, -1], [-1, 0], [0, 0], [1, 0], [0, 1]],                     // breach splash
  diamond: [[0, -2], [-1, -1], [0, -1], [1, -1], [-2, 0], [-1, 0], [0, 0], [1, 0], [2, 0], [-1, 1], [0, 1], [1, 1], [0, 2]],
  ell: [[0, 0], [0, 1], [0, 2], [1, 2], [2, 2]],                         // tentacle grab
};
const rot = ([x, y], r) => { for (let i = 0; i < (r & 3); i++) [x, y] = [-y, x]; return [x, y]; };
function patternCells(size, cell, pattern, r = 0) {
  const { w, h } = DIM(size), x = cell % w, y = Math.floor(cell / w);
  return PATTERNS[pattern].map(o => rot(o, r)).map(([dx, dy]) => [x + dx, y + dy]).filter(([cx, cy]) => cx >= 0 && cy >= 0 && cx < w && cy < h).map(([cx, cy]) => cy * w + cx);
}
// effect: damage | reveal | disrupt. needs: the creature role that powers it (sink it and the special goes offline).
const SPECIALS = {
  scan:    { needs: 'tux',    effect: 'reveal',  pattern: 'square',  cd: 3, charges: { 9: 1, 10: 1, 15: 2, 18: 2, 20: 2, 30: 3, 36: 2 } },
  trace:   { needs: 'tux',    effect: 'damage',  pattern: 'one',     cd: 2, charges: null },
  tail:    { needs: 'moby',   effect: 'damage',  pattern: 'tee',     cd: 0, charges: C1, rotates: true },
  oom:     { needs: 'moby',   effect: 'damage',  pattern: 'one',     cd: 0, charges: C1 },
  breach:  { needs: 'swarm',  effect: 'damage',  pattern: 'cross',   cd: 0, charges: C1 },
  flood:   { needs: 'swarm',  effect: 'disrupt', pattern: 'diamond', cd: 0, charges: C1 },
  grab:    { needs: 'squid',  effect: 'damage',  pattern: 'ell',     cd: 0, charges: C1, rotates: true },
  dns:     { needs: 'squid',  effect: 'decoy',   pattern: 'one',     cd: 0, charges: C1 },
  restore: { needs: 'walrus', effect: 'repair',  pattern: 'one',     cd: 0, charges: C1 },   // pace 2: relocate() - restored whole, elsewhere
};
const FREE = new Set(['dns', 'restore']);
const FIREWALLS = { 9: 4, 10: 0, 15: 4, 18: 4, 20: 5, 30: 8, 36: 7 };   // v0.21.2: a few more per map (new matches only; a match keeps the icebergs it was created with)                                   // iceberg cells: no ships, can't be targeted
const drainedRoles = seat => [...(seat.drains || []), ...(seat.drained ? [seat.drained] : [])].filter(d => d.turns > 0).map(d => d.role);
const roleUp = (m, seat, role) => !drainedRoles(seat).includes(role) && seat.ships.some(sh => m.fleet[sh.id].kind === ROLE[role] && !isSunk(seat, sh));
const rolesOf = (m, seat) => Object.fromEntries(Object.keys(ROLE).map(r => [r, roleUp(m, seat, r)]));
function specialsView(m, me) {
  if (!warfare(m) || !me.charges) return [];
  return Object.entries(SPECIALS).map(([id, sp]) => {
    const charges = sp.charges ? me.charges[id] : null, cool = me.cool[id] || 0;
    const why = !roleUp(m, me, sp.needs) ? `${sp.needs} offline` : me.frozen && !FREE.has(id) ? 'rate-limited by SYN flood' : cool ? `cooldown ${cool} turn${cool > 1 ? 's' : ''}` : charges === 0 ? 'no charges left' : '';
    return { id, charges, cool, needs: sp.needs, effect: sp.effect, pattern: sp.pattern, rotates: !!sp.rotates, free: FREE.has(id), ok: !why, why };
  });
}
// Container identities: generated once per match from its id (stable across reconnects/restarts), unique in the match.
function ensureManifest(m) { if (!m.manifest) { const used = new Set(); m.manifest = (m.players === 3 ? [0, 1, 2] : [0, 1]).map(seat => names.manifest(m.id, seat, m.fleet, used)); } return m.manifest; }
function pushEvent(m, ev) { (m.events ||= []).push({ turn: m.turn_number, ...ev }); if (m.events.length > 40) m.events.shift(); }
const CHAOS = [['selfheal', 2], ['crashloop', 3], ['imagepull', 2], ['dnsfail', 2], ['rolling', 2], ['drain', 2], ['oomkilled', 1]];
function chaosEvent(m, s) {
  const me = m.seats[s], r = Math.random() * CHAOS.reduce((t, [, w]) => t + w, 0); let acc = 0, kind = CHAOS[0][0];
  for (const [k, w] of CHAOS) { acc += w; if (r < acc) { kind = k; break; } }
  const ev = { seat: s, kind };
  if (kind === 'selfheal') {                     // a Deployment replaces one failed replica — once per match, never a whole creature
    const dmg = me.ships.filter(sh => !isSunk(me, sh)).flatMap(sh => sh.cells.filter(c => me.board[c] === 2));
    if (me.healed || !dmg.length) return; const c = dmg[crypto.randomInt(dmg.length)]; me.board[c] = 0; me.healed = true; ev.cell = c;
  } else if (kind === 'crashloop') {
    const av = Object.keys(SPECIALS).filter(k => roleUp(m, me, SPECIALS[k].needs)); if (!av.length) return;
    const k = av[crypto.randomInt(av.length)]; me.cool[k] = (me.cool[k] || 0) + 2; ev.special = k;
  } else if (kind === 'imagepull') { for (const k of Object.keys(SPECIALS)) me.cool[k] = (me.cool[k] || 0) + 1; }
  else if (kind === 'dnsfail') me.dnsFail = true;
  else if (kind === 'rolling') me.rolling = true;
  else if (kind === 'drain') { const up = Object.keys(ROLE).filter(r => roleUp(m, me, r)); if (!up.length) return; ev.role = up[crypto.randomInt(up.length)]; (me.drains ||= []).push({ role: ev.role, turns: 2 }); }
  else if (kind === 'oomkilled') {
    const live = me.ships.filter(sh => !isSunk(me, sh) && sh.cells.filter(c => me.board[c] === 0).length > 1).flatMap(sh => sh.cells.filter(c => me.board[c] === 0));
    if (!live.length) return; const c = live[crypto.randomInt(live.length)]; strike(m, 1 - s, [c], 'chaos'); ev.cell = c;
  }
  pushEvent(m, ev);
}

/* ---------------- helpers ---------------- */
const now = () => Date.now();
const rid = (n = 16) => crypto.randomBytes(n).toString('hex');
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const clean = (s, n = 28) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const ADJ = ['Salty', 'Krill', 'Barnacle', 'Brine', 'Kelp', 'Tidal', 'Foggy', 'Rusty', 'Plankton', 'Coral', 'Squall', 'Bilge'];
const guestName = h => `Captain ${ADJ[parseInt(h.slice(0, 4), 16) % ADJ.length]}-${parseInt(h.slice(4, 8), 16) % 100}`;
const isSunk = (seat, sh) => sh.cells.every(c => seat.board[c] >= 2);
const remaining = seat => seat.ships.reduce((n, sh) => n + sh.cells.filter(c => seat.board[c] < 2).length, 0);
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1);[a[i], a[j]] = [a[j], a[i]]; } return a; };

function footprint(size, len, x, y, v) { const { w, h } = DIM(size), out = []; for (let i = 0; i < len; i++) { const cx = x + (v ? 0 : i), cy = y + (v ? i : 0); if (cx < 0 || cy < 0 || cx >= w || cy >= h) return null; out.push(cy * w + cx); } return out; }
function randomFleet(size, fleet, blocked = []) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const taken = new Set(blocked), ships = [];
    let ok = true;
    for (const f of fleet) {
      let placed = false;
      for (let t = 0; t < 400 && !placed; t++) {
        const v = crypto.randomInt(2) === 1, x = crypto.randomInt(DIM(size).w), y = crypto.randomInt(DIM(size).h);
        const cells = footprint(size, f.len, x, y, v);
        if (cells && cells.every(c => !taken.has(c))) { cells.forEach(c => taken.add(c)); ships.push({ id: f.id, cells }); placed = true; }
      }
      if (!placed) { ok = false; break; }
    }
    if (ok) return ships;
  }
  throw new Error('fleet placement failed');
}

/* ---------------- persistence ---------------- */
const matches = new Map();
const saveTimers = new Map();
function persist(m) {
  clearTimeout(saveTimers.get(m.id));
  saveTimers.set(m.id, setTimeout(() => {
    saveTimers.delete(m.id);
    const f = path.join(MDIR, m.id + '.json'), tmp = f + '.tmp';
    try { fs.writeFileSync(tmp, JSON.stringify(m)); fs.renameSync(tmp, f); } catch (e) { console.error('persist', m.id, e.message); }
  }, 150));
}
/* ---------------- saved-match schema: games in progress survive every update ----------------
   A match keeps the rules it started under. New rules are pinned to new matches (m.pace), never applied mid-game.
   Each schema bump adds one step to MIGRATIONS; load() upgrades old files in memory (written back on next save).
   Files from a NEWER schema (after a rollback) are left untouched on disk and not served, so they can't be damaged.
   `node server.js --check-data DIR` runs the same load against a copy of the data without writing anything. */
const SCHEMA = 4, PACE = 4;   // pace 2 (v0.19): restore relocates the creature (relocate()); older matches keep the one-segment repair
                              // pace 3 (v0.21): showdown when both captains are down to one vessel (see SHOWDOWN below)
                              // pace 4 (v0.21.2): showdown as soon as EITHER captain is down to its last vessel
const MIGRATIONS = {
  // v1–v2 (no m.v) and v3 → v4: record that the match started under the original salvo rule (pace 0).
  3: m => { m.pace ??= 0; },
};
function migrate(m) {
  let v = Number(m.v) || 3;              // pre-v3 legacy matches have no v; they share the v3 → v4 step (legacy rules untouched)
  if (v > SCHEMA) throw Object.assign(new Error(`schema v${v} is newer than this server (v${SCHEMA})`), { newer: true });
  const from = v;
  while (v < SCHEMA) { MIGRATIONS[v]?.(m); v++; }
  if (from !== SCHEMA || m.v !== SCHEMA) m.v = SCHEMA;
  return from;
}
function validate(m) {
  const { w, h } = DIM(m.size), n = w * h, bad = [];
  if (!m.id || !SIZES.includes(m.size)) bad.push('id/size');
  if (!Array.isArray(m.seats) || m.seats.length !== (m.players === 3 ? 3 : 2)) bad.push('seats');
  else m.seats.forEach((st, i) => { if (!st) return; if (!Array.isArray(st.board) || st.board.length !== n) bad.push(`seat${i}.board`); if ((st.ships || []).some(sh => sh.cells.some(c => c < 0 || c >= n))) bad.push(`seat${i}.ships`); });
  if (!Array.isArray(m.fleet)) bad.push('fleet');
  return bad;
}
const expired = m => m.phase === 'finished' ? now() - (m.finished || 0) * 1000 > 7 * 864e5 : m.phase === 'lobby' && now() - m.created * 1000 > LOBBY_TTL;
function readMatches(dir, onMatch) {
  const report = { files: 0, loaded: 0, active: 0, finished: 0, expired: 0, migrated: 0, newer: [], failed: [] };
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue; report.files++;
    try {
      const m = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
      if (expired(m)) { report.expired++; onMatch?.(m, f, true); continue; }
      if (migrate(m) !== SCHEMA) report.migrated++;
      const bad = validate(m); if (bad.length) throw new Error('invalid: ' + bad.join(','));
      report.loaded++; m.phase === 'finished' ? report.finished++ : report.active++;
      onMatch?.(m, f, false);
    } catch (e) { (e.newer ? report.newer : report.failed).push(`${f}: ${e.message}`); }
  }
  return report;
}
function load() {
  const report = readMatches(MDIR, (m, f, isExpired) => {
    if (isExpired) { fs.unlinkSync(path.join(MDIR, f)); return; }
    m.seats.forEach(s => { if (s) s.connected = !!s.ai; });
    matches.set(m.id, m);
  });
  for (const x of report.newer) console.error('load skipped (left on disk untouched):', x);
  for (const x of report.failed) console.error('load FAILED (left on disk untouched):', x);
  console.log(`loaded ${matches.size} matches (${report.active} in progress, ${report.migrated} migrated to v${SCHEMA}, ${report.failed.length} failed, ${report.newer.length} newer)`);
  return report;
}
function recordResult(m) {
  if (m.score_saved) return;
  const lines = m.seats.map((s, i) => {
    if (!s || s.ai) return null;
    const mine = m.attacks.filter(a => a.seat === i && !a.reveal);
    return JSON.stringify({ match_id: m.id, player_id: s.identity, name: s.name, mode: m.mode, size: m.size, won: m.winner === i ? 1 : 0,
      forfeit: m.reason === 'forfeit' ? 1 : 0, hits: mine.filter(a => a.hit).length, shots: mine.length, sunk: mine.filter(a => a.sunk).length, finished: m.finished });
  }).filter(Boolean);
  try { if (lines.length) fs.appendFileSync(RESULTS, lines.join('\n') + '\n'); m.score_saved = true; } catch (e) { console.error('results', e.message); }
}
function leaderboard(mode, period) {
  let rows = [];
  try { rows = fs.readFileSync(RESULTS, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch {}
  const since = period === 'week' ? now() / 1000 - 7 * 86400 : 0;
  const by = new Map();
  for (const r of rows.filter(r => r.mode === mode && r.finished >= since).sort((a, b) => a.finished - b.finished)) {
    const p = by.get(r.player_id) || { name: r.name, games: 0, wins: 0, losses: 0, forfeit_wins: 0, hits: 0, shots: 0, ships_sunk: 0, streak: 0, longest_streak: 0 };
    p.name = r.name; p.games++; p.hits += r.hits; p.shots += r.shots; p.ships_sunk += r.sunk;
    if (r.won) { p.wins++; if (r.forfeit) p.forfeit_wins++; p.streak++; p.longest_streak = Math.max(p.longest_streak, p.streak); } else { p.losses++; p.streak = 0; }
    by.set(r.player_id, p);
  }
  return [...by.values()].map(p => ({ ...p, win_percentage: p.games ? 100 * p.wins / p.games : 0, accuracy: p.shots ? 100 * p.hits / p.shots : 0 }))
    .sort((a, b) => b.wins - a.wins || b.win_percentage - a.win_percentage || b.accuracy - a.accuracy).slice(0, 50).map((p, i) => ({ rank: i + 1, ...p }));
}

/* ---------------- views + broadcast ---------------- */
const sockets = new Map();  // matchId -> Set(ws)
function view(m, s) {
  if (trio(m)) return trioView(m, s);
  const me = m.seats[s], op = m.seats[1 - s], t = now(), mf = ensureManifest(m);
  const gone = x => !x ? 0 : x.ai || x.connected ? 0 : Math.floor((t - (x.lastSeen || t)) / 1000);
  return {
    id: m.id, revision: m.revision, mode: m.mode, size: m.size, w: DIM(m.size).w, h: DIM(m.size).h, sectors: [9, 15, 18, 36].includes(m.size), fleet: m.fleet, salvo: m.phase === 'playing' ? salvoFor(m, s) : SALVO[m.size],
    phase: m.phase, seat: s, turn: m.turn, turn_number: m.turn_number, created: m.created, started: m.started, finished: m.finished,
    rules: m.rules || null, firewalls: m.firewalls || [], events: (m.events || []).slice(-20),
    me: { manifest: mf[s], ships: me.ships, shots: me.board, ready: me.ready, remaining: remaining(me), powers: me.powers, specials: specialsView(m, me), decoys: me.decoys || [], roles: rolesOf(m, me), frozen: !!me.frozen, drained: drainedRoles(me)[0] || null, drains: drainedRoles(me) },
    opponent: op ? { name: op.name, ready: op.ready, shots: op.board, sunk: op.ships.filter(sh => isSunk(op, sh)), manifest: Object.fromEntries(op.ships.filter(sh => isSunk(op, sh)).map(sh => [sh.id, mf[1 - s][sh.id]])), sonar: me.sonar, roles: Object.fromEntries(Object.keys(ROLE).map(r => [r, op.ships.some(sh => m.fleet[sh.id].kind === ROLE[r] && !isSunk(op, sh))])) } : null,
    attacks: m.attacks, connected: m.seats.map(x => !!x && (x.ai || x.connected)), disconnect_seconds: m.seats.map(gone), forfeit_after: FORFEIT_AFTER,
    winner: m.winner, reason: m.reason, score_saved: m.score_saved,
    showdown: m.showdown ? { started: m.showdown.started, live: showdownLive(m) } : null,
  };
}
function send(ws, obj) { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); }
function broadcast(m, type, extra = {}) {
  for (const ws of sockets.get(m.id) || []) if (ws.seat != null) send(ws, { type, state: view(m, ws.seat), ...extra });
}
function bump(m, type) { m.revision++; m.updated = Math.floor(now() / 1000); persist(m); broadcast(m, type); }
function attach(ws, m, seat) {
  if (ws.matchId && ws.matchId !== m.id) detach(ws);
  ws.matchId = m.id; ws.seat = seat;
  if (!sockets.has(m.id)) sockets.set(m.id, new Set());
  sockets.get(m.id).add(ws);
  const s = m.seats[seat]; s.connected = true; s.lastSeen = now();
}
function detach(ws) {
  const m = matches.get(ws.matchId), set = sockets.get(ws.matchId);
  if (set) { set.delete(ws); if (!set.size) sockets.delete(ws.matchId); }
  if (m && ws.seat != null) {
    const still = [...(sockets.get(m.id) || [])].some(o => o.seat === ws.seat);
    const s = m.seats[ws.seat]; if (s && !still) { s.connected = false; s.lastSeen = now(); persist(m); broadcast(m, 'PRESENCE'); }
  }
  ws.matchId = null; ws.seat = null;
}

/* ---------------- game actions ---------------- */
function newSeat(identity, name, m, ai = null) {
  const size = m.size, seat = { credHash: null, identity, name, ai, ships: [], ready: false, board: Array(DIM(size).w * DIM(size).h).fill(0), powers: m.rules ? {} : { ...POWERS[size] }, sonar: [], connected: !!ai, lastSeen: now(), recent: [] };
  for (const c of m.firewalls || []) seat.board[c] = 5;
  if (warfare(m)) Object.assign(seat, { charges: Object.fromEntries(Object.entries(SPECIALS).filter(([, sp]) => sp.charges).map(([k, sp]) => [k, sp.charges[size]])), cool: {}, decoys: [], frozen: 0 });
  return seat;
}
function issue(seat) { const cred = rid(24), h = sha(cred); seat.credHash = h; seat.credHashes = [...(seat.credHashes || []).filter(x => x !== h), h].slice(-6); return cred; }
const credOk = (seat, cred) => !!seat && !!cred && (seat.credHash === sha(String(cred)) || (seat.credHashes || []).includes(sha(String(cred))));
function createMatch(ws, msg) {
  if ([...matches.values()].filter(m => m.phase !== 'finished').length >= MAX_ACTIVE) return send(ws, { error: 'The harbor is full right now. Try again soon.' });
  if (Number(msg.players) === 3) return trioCreate(ws, msg);
  const mode = ['multiplayer', 'easy', 'normal', 'hard'].includes(msg.mode) ? msg.mode : 'normal';
  const size = SIZES.includes(Number(msg.size)) ? Number(msg.size) : 36, rules = RULES.includes(msg.rules) ? msg.rules : 'warfare';
  const { w, h } = DIM(size), fw = new Set();
  while (fw.size < FIREWALLS[size]) fw.add(crypto.randomInt(w * h));
  const m = { v: SCHEMA, pace: PACE, rules, firewalls: [...fw], events: [], manifest: null, id: rid(16), mode, size, fleet: fleetFor(size), phase: mode === 'multiplayer' ? 'lobby' : 'deploy', revision: 1, turn: 0, turn_number: 0,
    winner: null, reason: null, score_saved: false, created: Math.floor(now() / 1000), started: null, finished: null, attacks: [], seats: [null, null] };
  m.seats[0] = newSeat(ws.identity, ws.authed ? ws.name : clean(msg.name) || ws.name, m);
  if (mode !== 'multiplayer') {
    const ai = newSeat('ai:' + mode, { easy: '🐧 Easy AI', normal: '🦭 Walrus AI', hard: '🐋 Whale AI' }[mode], m, mode);
    ai.ships = randomFleet(size, m.fleet, m.firewalls); ai.ready = true; m.seats[1] = ai;
  }
  matches.set(m.id, m);
  const cred = issue(m.seats[0]); attach(ws, m, 0); persist(m);
  send(ws, { type: 'MATCH_CREATED', state: view(m, 0), credential: cred });
}
function joinMatch(ws, msg, resume) {
  const m = matches.get(String(msg.session || ''));
  if (!m) return send(ws, { error: 'That match is no longer running.' });
  let seat = -1;
  if (resume && msg.credential) seat = m.seats.findIndex(s => credOk(s, msg.credential));
  if (seat < 0) seat = m.seats.findIndex(s => s && !s.ai && s.identity === ws.identity);       // same captain, new device/tab
  if (seat >= 0) {
    // you proved the seat with its key and you're signed in now: the guest seat moves onto your account (so it follows you)
    if (ws.authed && credOk(m.seats[seat], msg.credential) && String(m.seats[seat].identity).startsWith('guest:')) { m.seats[seat].identity = ws.identity; m.seats[seat].name = ws.name; }
    const cred = credOk(m.seats[seat], msg.credential) ? msg.credential : issue(m.seats[seat]);
    attach(ws, m, seat); persist(m);
    if (m.showdown && m.phase === 'playing') sdLoop(m, 1500);
    send(ws, { type: 'MATCH_RESUMED', state: view(m, seat), credential: cred });
    return broadcast(m, 'PRESENCE');
  }
  if (trio(m)) {                                              // the next free seat of a 3-captain battle
    const free = m.seats.findIndex(x => !x);
    if (m.phase !== 'lobby' || free < 0) return send(ws, { error: m.phase === 'finished' ? 'That battle is over.' : 'That battle is full.' });
    m.seats[free] = newSeat(ws.identity, ws.authed ? ws.name : clean(msg.name) || ws.name, m);
    if (m.seats.every(Boolean)) m.phase = 'deploy';
    const cred = issue(m.seats[free]); attach(ws, m, free); m.revision++; persist(m);
    send(ws, { type: 'PLAYER_JOINED', state: view(m, free), credential: cred });
    for (const o of sockets.get(m.id) || []) if (o !== ws) send(o, { type: 'PLAYER_JOINED', state: view(m, o.seat) });
    return;
  }
  if (m.mode !== 'multiplayer' || m.seats[1]) return send(ws, { error: m.phase === 'finished' ? 'That battle is over.' : 'That match is full.' });
  m.seats[1] = newSeat(ws.identity, ws.authed ? ws.name : clean(msg.name) || ws.name, m);
  m.phase = 'deploy';
  const cred = issue(m.seats[1]); attach(ws, m, 1);
  m.revision++; persist(m);
  send(ws, { type: 'PLAYER_JOINED', state: view(m, 1), credential: cred }); notifyMatch(m, { phase: 'lobby', turn: m.turn, opp: false });
  for (const o of sockets.get(m.id) || []) if (o !== ws) send(o, { type: 'PLAYER_JOINED', state: view(m, o.seat) });
}
// Status of every match this browser holds a seat in (proved by its seat credential), without attaching to them —
// lets one tab follow several games and notify when it's your move elsewhere. Reveals nothing beyond the seat's own view.
function listMatches(ws, msg) {
  const list = (Array.isArray(msg.matches) ? msg.matches : []).slice(0, 30).map(x => {
    const m = matches.get(String(x && x.session || '')); if (!m || !x.credential) return null;
    const seat = m.seats.findIndex(s => credOk(s, x.credential)); if (seat < 0 || m.seats[seat].hidden) return null;
    const op = trio(m) ? null : m.seats[1 - seat], rivals = trio(m) ? m.seats.filter((x, i) => x && i !== seat).map(x => x.name).join(' & ') : null;
    return { id: m.id, mode: m.mode, size: m.size, rules: m.rules || null, phase: m.phase, seat, myTurn: m.phase === 'playing' && (trio(m) ? alive(m, seat) && !m.volleys[seat] : m.turn === seat),
      opponent: rivals || (op ? op.name : null), turn_number: m.turn_number, winner: m.winner, reason: m.reason, revision: m.revision };
  }).filter(Boolean);
  send(ws, { type: 'MATCH_LIST', matches: list });
}
// End any of your matches from anywhere (the games list): forfeit if it's in progress, close it if nobody's playing yet.
function endMatch(ws, msg) {
  const m = matches.get(String(msg.session || ''));
  if (!m) return send(ws, { type: 'MATCH_ENDED', session: String(msg.session || ''), gone: true });
  let seat = m.seats.findIndex(s => credOk(s, msg.credential));
  if (seat < 0 && ws.authed) seat = m.seats.findIndex(s => s && !s.ai && s.identity === ws.identity);   // signed-in: your account owns the seat
  if (seat < 0) return send(ws, { error: 'That isn’t your game.' });
  m.seats[seat].hidden = true;   // deleted from your games list: never offered back to you (any device)
  if (m.phase === 'playing' && trio(m)) { trioOut(m, seat, 'left'); m.revision++; persist(m); broadcast(m, m.phase === 'finished' ? 'MATCH_FINISHED' : 'STATE'); }
  else if (m.phase === 'playing') { finish(m, 1 - seat, 'forfeit'); m.revision++; persist(m); broadcast(m, 'MATCH_FINISHED'); notifyMatch(m, { phase: 'playing', turn: m.turn, opp: true }); }
  else if (m.phase !== 'finished') { m.phase = 'finished'; m.finished = Math.floor(now() / 1000); m.reason = 'closed'; m.revision++; persist(m); for (const o of sockets.get(m.id) || []) send(o, { type: 'MATCH_CLOSED' }); }
  persist(m);
  send(ws, { type: 'MATCH_ENDED', session: m.id, result: m.reason, hidden: true });
}
// Signed-in players (fridge.run account) can find their games from any device; guests only see what this browser holds.
function myMatches(ws) {
  if (!ws.authed) return send(ws, { type: 'MY_MATCHES', matches: [] });
  const recent = now() / 1000 - 2 * 86400, list = [];
  for (const m of matches.values()) {
    const seat = m.seats.findIndex(s => s && !s.ai && s.identity === ws.identity); if (seat < 0 || m.seats[seat].hidden) continue;
    if (m.phase === 'finished' && (m.reason === 'closed' || (m.finished || 0) < recent)) continue;
    const op = trio(m) ? null : m.seats[1 - seat], rivals = trio(m) ? m.seats.filter((x, i) => x && i !== seat).map(x => x.name).join(' & ') : null;
    list.push({ id: m.id, mode: m.mode, size: m.size, rules: m.rules || null, phase: m.phase, seat, myTurn: m.phase === 'playing' && (trio(m) ? alive(m, seat) && !m.volleys[seat] : m.turn === seat),
      opponent: rivals || (op ? op.name : null), turn_number: m.turn_number, winner: m.winner, reason: m.reason, revision: m.revision, updated: m.updated || m.created });
  }
  send(ws, { type: 'MY_MATCHES', matches: list.sort((a, b) => b.updated - a.updated).slice(0, 30) });
}

/* ---------------- Web Push: "your move" reaches you even when WHALESHIP is closed ---------------- */
const webpush = require('web-push');
const PUSH_FILE = path.join(DATA, 'push.json'), VAPID_FILE = path.join(DATA, 'vapid.json');
let vapid = null, pushSubs = {};
try { vapid = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8')); } catch { vapid = webpush.generateVAPIDKeys(); try { fs.writeFileSync(VAPID_FILE, JSON.stringify(vapid), { mode: 0o600 }); } catch (e) { console.error('vapid', e.message); } }
try { pushSubs = JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8')); } catch {}
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'https://github.com/whaleship', vapid.publicKey, vapid.privateKey);
let pushSaveT = null;
function savePush() { clearTimeout(pushSaveT); pushSaveT = setTimeout(() => { try { fs.writeFileSync(PUSH_FILE + '.tmp', JSON.stringify(pushSubs)); fs.renameSync(PUSH_FILE + '.tmp', PUSH_FILE); } catch (e) { console.error('push save', e.message); } }, 200); }
function pushSubscribe(ws, msg) {
  const sub = msg.subscription;
  if (!sub || typeof sub.endpoint !== 'string' || !/^https:\/\//.test(sub.endpoint) || !sub.keys || typeof sub.keys.p256dh !== 'string' || typeof sub.keys.auth !== 'string' || sub.endpoint.length > 1024) return send(ws, { error: 'Bad push subscription.' });
  const list = (pushSubs[ws.identity] || []).filter(x => x.endpoint !== sub.endpoint);
  list.push({ endpoint: sub.endpoint, keys: { p256dh: sub.keys.p256dh, auth: sub.keys.auth }, t: now() });
  pushSubs[ws.identity] = list.slice(-5); savePush();     // up to 5 devices per player
  send(ws, { type: 'PUSH_OK' });
}
function pushTo(identity, payload) {
  for (const sub of pushSubs[identity] || []) {
    webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 86400, urgency: 'high', topic: String(payload.tag || '').slice(0, 32).replace(/[^A-Za-z0-9_-]/g, '') || undefined })
      .catch(e => { if (e.statusCode === 404 || e.statusCode === 410) { pushSubs[identity] = (pushSubs[identity] || []).filter(x => x.endpoint !== sub.endpoint); savePush(); } else console.error('push', e.statusCode || e.message); });
  }
}
const shortId = hex => Buffer.from(hex, 'hex').toString('base64url');
const gameLink = m => `${INVITE_BASE || ''}?j=${shortId(m.id)}`;
// After every change in a friend match: tell whoever should act next (the server is the only one that knows).
function notifyMatch(m, before) {
  if (m.mode !== 'multiplayer') return;
  const human = s => m.seats[s] && !m.seats[s].ai;
  if (m.phase === 'playing' && (before.phase !== 'playing' || before.turn !== m.turn) && human(m.turn)) {
    const op = m.seats[1 - m.turn];
    pushTo(m.seats[m.turn].identity, { title: before.phase !== 'playing' ? `⚓ Battle on vs ${op?.name || 'your friend'}` : `🟢 Your move vs ${op?.name || 'your friend'}`,
      body: before.phase !== 'playing' ? 'Both fleets are deployed — fire away.' : `Turn ${m.turn_number}. They fired — your move, captain.`, tag: m.id, url: gameLink(m), match: shortId(m.id) });
  }
  if (!before.opp && m.seats[1] && human(0)) pushTo(m.seats[0].identity, { title: `🤝 ${m.seats[1].name} joined your battle`, body: 'Their fleet is deploying.', tag: m.id, url: gameLink(m), match: shortId(m.id) });
  if (m.phase === 'finished' && before.phase !== 'finished') for (const s of [0, 1]) if (human(s)) pushTo(m.seats[s].identity, { title: m.winner === s ? '🏆 You won' : '💀 It works on my machine.', body: `vs ${m.seats[1 - s]?.name || 'your opponent'} · ${m.turn_number} turns`, tag: m.id, url: gameLink(m), match: shortId(m.id) });
}
function legalPlacement(m, seat, shipId, cells) {
  if (!cells) return false;
  const taken = new Set(seat.ships.filter(s => s.id !== shipId).flatMap(s => s.cells));
  return cells.every(c => !taken.has(c) && seat.board[c] !== 5);
}
function maybeStart(m) {
  if (m.seats.every(s => s && s.ready) && ['deploy', 'lobby'].includes(m.phase)) { m.phase = 'playing'; m.turn = m.players === 3 ? -1 : 0; m.turn_number = 1; m.started = Math.floor(now() / 1000); return true; }
  return false;
}
function areaCells(size, cell, kind, vertical) {
  const { w, h } = DIM(size), x = cell % w, y = Math.floor(cell / w), out = [];
  if (kind === 'tail') for (let d = -2; d <= 2; d++) { const cx = vertical ? x : x + d, cy = vertical ? y + d : y; if (cx >= 0 && cy >= 0 && cx < w && cy < h) out.push(cy * w + cx); }
  else for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const cx = x + dx, cy = y + dy; if (cx >= 0 && cy >= 0 && cx < w && cy < h) out.push(cy * w + cx); }
  return out;
}
function strike(m, s, cells, power = null) {
  const op = m.seats[1 - s], results = [];
  for (const c of cells) {
    if (op.board[c] !== 0) continue;
    if (op.decoys && op.decoys.includes(c)) { op.board[c] = 4; const a = { seat: s, cell: c, hit: false, decoy: true, sunk: null, turn: m.turn_number, power }; m.attacks.push(a); results.push(a); continue; }
    const ship = op.ships.find(sh => sh.cells.includes(c));
    const before = warfare(m) ? rolesOf(m, op) : null;
    op.board[c] = ship ? 2 : 1;
    let sunk = null;
    if (ship && isSunk(op, ship)) { ship.cells.forEach(x => op.board[x] = 3); sunk = { id: ship.id }; }
    const a = { seat: s, cell: c, hit: !!ship, sunk, turn: m.turn_number, power };
    if (ship) a.container = ensureManifest(m)[1 - s][ship.id][ship.cells.indexOf(c)];     // a hit reveals that one container's identity
    if (ship && !sunk) a.health = Math.round(100 * ship.cells.filter(x => op.board[x] === 0).length / ship.cells.length);
    m.attacks.push(a); results.push(a);
    if (before && sunk) for (const r of Object.keys(ROLE)) if (before[r] && !roleUp(m, op, r)) {
      pushEvent(m, { seat: 1 - s, kind: 'roledown', role: r });
      if (r === 'squid') {                          // proxy gone: everything it masked from the attacker's scans is exposed
        const me = m.seats[s];
        me.sonar = (me.sonar || []).map(x => x.fuzzy ? { cell: x.cell, ship: op.board[x.cell] === 0 && (op.ships.some(sh => sh.cells.includes(x.cell)) || (op.decoys || []).includes(x.cell)) } : x);
      }
    }
  }
  return results;
}
function endTurn(m, s) {
  const me = m.seats[s], op = m.seats[1 - s];
  if (op.ships.every(sh => isSunk(op, sh))) { finish(m, s, 'fleet'); return; }
  me.frozen = 0; me.rolling = false;
  m.turn = 1 - s; m.turn_number++;
  if (op.cool) for (const k of Object.keys(op.cool)) if (op.cool[k] > 0) op.cool[k]--;
  if (op.drained && op.drained.turns > 0) op.drained.turns--;
  if (op.drains) { op.drains.forEach(d => d.turns--); op.drains = op.drains.filter(d => d.turns > 0); }
  if (m.rules === 'chaos' && m.turn_number > 2 && Math.random() < .33) {
    chaosEvent(m, 1 - s);
    if (op.ships.every(sh => isSunk(op, sh))) finish(m, s, 'fleet');
  }
  if (m.phase === 'playing') maybeShowdown(m);
}
function special(m, s, msg) {
  const me = m.seats[s], op = m.seats[1 - s], id = String(msg.power), sp = SPECIALS[id], { w, h } = DIM(m.size);
  if (!warfare(m) || !sp) return 'That special isn’t available in this mode.';
  const v = specialsView(m, me).find(x => x.id === id); if (!v.ok) return `${id}: ${v.why}.`;
  const cell = Number(msg.cell); if (!Number.isInteger(cell) || cell < 0 || cell >= w * h) return 'Pick a square.';
  if (id === 'dns' && (me.board[cell] !== 0 || me.ships.some(sh => sh.cells.includes(cell)) || me.decoys.includes(cell))) return 'Plant the decoy on open water in your own cluster.';
  if (id === 'restore' && (me.board[cell] !== 2 || !me.ships.some(sh => sh.cells.includes(cell)))) return 'Pick a damaged (not sunk) segment of your own creature.';
  if (id === 'oom' && op.board[cell] !== 0 && op.board[cell] !== 2) return 'Aim OOM KILL at fresh water or a damaged host.';
  const r = Number(msg.rot) & 3;
  if ((id === 'trace') && op.board[cell] !== 0) return op.board[cell] === 5 ? 'That’s a firewall iceberg.' : 'Already probed — pick fresh water.';
  if (sp.charges) me.charges[id]--; if (sp.cd) me.cool[id] = sp.cd;
  const turn = m.turn_number;
  if (id === 'scan') {
    const area = patternCells(m.size, cell, 'square'), masked = roleUp(m, op, 'squid') || !!me.dnsFail; me.dnsFail = false;
    const real = c => op.board[c] === 0 && (op.ships.some(sh => sh.cells.includes(c)) || (op.decoys || []).includes(c));
    const open = area.filter(c => op.board[c] === 0);
    me.sonar = (me.sonar || []).filter(x => !area.includes(x.cell)).concat(open.map(c => masked ? { cell: c, fuzzy: true } : { cell: c, ship: real(c) }));
    m.attacks.push({ seat: s, cell, hit: false, sunk: null, turn, power: 'scan', reveal: true, area, found: open.filter(real).length, masked });
  } else if (id === 'trace') {
    const [a] = strike(m, s, [cell], 'trace');
    const live = [...op.ships.flatMap(sh => sh.cells).filter(c => op.board[c] === 0), ...(op.decoys || []).filter(c => op.board[c] === 0)];
    let best = 99; for (const c of live) best = Math.min(best, Math.abs(c % w - cell % w) + Math.abs(Math.floor(c / w) - Math.floor(cell / w)));
    if (a) a.hops = a.hit ? 0 : best;
  } else if (['tail', 'breach', 'grab'].includes(id)) { const area = patternCells(m.size, cell, sp.pattern, sp.rotates ? r : 0); m.attacks.push({ seat: s, cell, hit: false, sunk: null, turn, power: id, reveal: true, pattern: true, area, rot: sp.rotates ? r : 0 }); strike(m, s, area, id); }
  else if (id === 'flood') {                       // disruption, no damage: every creature touched is cordoned and their specials jam
    const area = patternCells(m.size, cell, 'diamond'), hitShips = op.ships.filter(sh => !isSunk(op, sh) && sh.cells.some(c => area.includes(c) && op.board[c] === 0));
    const roles = [...new Set(hitShips.map(sh => Object.keys(ROLE)[m.fleet[sh.id].kind]))];
    op.drains = [...(op.drains || []), ...roles.map(role => ({ role, turns: 2 }))]; op.frozen = 1;
    m.attacks.push({ seat: s, cell, hit: false, sunk: null, turn, power: 'flood', reveal: true, area, disrupted: roles.length });
    if (roles.length) pushEvent(m, { seat: 1 - s, kind: 'flooded', roles });
  }
  else if (id === 'oom') {
    const sh = op.ships.find(x => x.cells.includes(cell));
    if (op.board[cell] === 2 && sh && !isSunk(op, sh)) { const res = strike(m, s, sh.cells.filter(c => op.board[c] === 0), 'oom'); res.forEach(a => a.oom = true); if (!res.length) return null; }
    else strike(m, s, [cell], 'oom');
  } else if (id === 'dns') me.decoys.push(cell);
  else if (id === 'restore' && m.pace >= 2) {
    const sh = me.ships.find(x => x.cells.includes(cell)), r2 = relocate(m, s, sh, cell);
    m.attacks.push({ seat: s, cell, hit: false, sunk: null, turn, power: 'restore', reveal: true, restored: true, moved: !!r2, area: r2 ? r2.area : [cell], wiped: r2 ? r2.wiped : 1 });
  }
  else if (id === 'restore') { me.board[cell] = 0; m.attacks.push({ seat: s, cell, hit: false, sunk: null, turn, power: 'restore', reveal: true, restored: true }); }
  return null;
}
// v0.19 restore (pace >= 2): the damaged creature is restored from backup somewhere else. It comes back whole at a
// random spot whose bow lies inside the 5×5 square around the segment you picked, never on another creature, a decoy,
// an iceberg or water the enemy has already ruled out. The enemy's own map of that square is wiped (its misses there,
// and every hit it had on this creature), so it has to check those squares again; hits on OTHER creatures stay.
// The record only carries the square and the picked segment (both already known to the enemy), never the new spot.
function relocate(m, s, ship, pick) {
  const me = m.seats[s], op = m.seats[1 - s], { w, h } = DIM(m.size), px = pick % w, py = Math.floor(pick / w);
  const square = []; for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const x = px + dx, y = py + dy; if (x >= 0 && y >= 0 && x < w && y < h) square.push(y * w + x); }
  const wiped = new Set(ship.cells.filter(c => me.board[c] === 2)); for (const c of square) if (me.board[c] === 1) wiped.add(c);
  const others = new Set(me.ships.filter(x => x !== ship).flatMap(x => x.cells)), decoys = new Set(me.decoys || []);
  const after = c => wiped.has(c) ? 0 : me.board[c], here = ship.cells.join();
  const spots = [];
  for (const c of square) for (const v of [false, true]) {
    const cells = footprint(m.size, ship.cells.length, c % w, Math.floor(c / w), v);
    if (cells && cells.join() !== here && cells.every(x => !others.has(x) && !decoys.has(x) && after(x) === 0)) spots.push(cells);
  }
  if (!spots.length) { for (const c of ship.cells) if (me.board[c] === 2) me.board[c] = 0; return null; }   // nowhere to go: repaired in place
  const area = [...new Set([...square, ...ship.cells.filter(c => me.board[c] === 2)])];
  for (const c of wiped) me.board[c] = 0;
  ship.cells = spots[crypto.randomInt(spots.length)];
  op.sonar = (op.sonar || []).filter(x => !area.includes(x.cell));                 // its scans of that water are stale too
  return { area, wiped: wiped.size };
}
function finish(m, winner, reason) {
  m.phase = 'finished'; m.winner = winner; m.reason = reason; m.finished = Math.floor(now() / 1000); recordResult(m);
}
function fire(m, s, msg) {
  if (m.phase !== 'playing') return 'The battle has not started.';
  if (m.showdown) return 'Showdown! Tap their waters as fast as you can.';
  if (m.turn !== s) return 'Not your turn — the enemy is aiming.';
  const me = m.seats[s], op = m.seats[1 - s], n = DIM(m.size).w * DIM(m.size).h;
  const power = msg.type === 'POWER' ? String(msg.power) : null;
  if (power && m.rules) { const e = special(m, s, msg); if (e) return e; if (FREE.has(power)) return null; }
  else if (power) {
    if (!['sonar', 'depth', 'tail'].includes(power)) return 'Unknown power.';
    if (!(me.powers[power] > 0)) return `No ${power} left.`;
    const cell = Number(msg.cell); if (!Number.isInteger(cell) || cell < 0 || cell >= n) return 'Pick a square.';
    me.powers[power]--;
    const area = areaCells(m.size, cell, power, !!msg.vertical);
    if (power === 'sonar') {
      const found = area.map(c => ({ cell: c, ship: op.ships.some(sh => sh.cells.includes(c)) && op.board[c] === 0 }));
      me.sonar.push(...found.filter(f => op.board[f.cell] === 0));
      m.attacks.push({ seat: s, cell, hit: false, sunk: null, turn: m.turn_number, power: 'sonar', reveal: true, area, found: found.filter(f => f.ship).length });
    } else strike(m, s, area, power);
  } else {
    const cells = [...new Set((Array.isArray(msg.cells) ? msg.cells : [msg.cell]).map(Number))];
    const open = op.board.filter(v => v === 0).length;
    if (!cells.length || cells.some(c => !Number.isInteger(c) || c < 0 || c >= n)) return 'Pick a square.';
    if (cells.some(c => op.board[c] === 5)) return 'That’s a firewall iceberg — packets bounce off.';
    if (cells.some(c => op.board[c] !== 0)) return 'Already probed — pick fresh water.';
    if (cells.length > Math.min(salvoFor(m, s), open)) return `You can fire ${salvoFor(m, s)} shot(s) this turn.`;
    strike(m, s, cells);
  }
  endTurn(m, s);
  if (m.phase === 'playing' && !m.showdown && m.seats[m.turn].ai) aiTurn(m, m.turn);
  return null;
}


/* ---------------- SHOWDOWN (pace 3, v0.21): the end of a 2-captain battle, in real time ----------------
   When both captains are down to their last vessel, the map is wiped clean (misses, hits, scan marks and decoys; icebergs
   stay; wrecks stay in the record but the client hides them and a tap there splashes like water) and turns end: both captains tap the enemy's waters as fast as they can (SNAP, one shot a tap).
   A miss splashes and leaves no mark; a hit sticks. Sink their last vessel to win. It only runs while both captains are
   online (an AI always is), so nobody wins an async friend game while the other is away. CPU captains tap at their pace. */
const SNAP_GAP = 160, SD_AI_MS = { easy: 2400, normal: 1700, hard: 1150 };   // a person can tap 3-5 times a second; the CPU is slower but never forgets
const lastVessel = seat => seat.ships.filter(sh => !isSunk(seat, sh)).length === 1;
function maybeShowdown(m) {
  if (m.pace < 3 || trio(m) || m.showdown || m.phase !== 'playing' || !m.seats.every(Boolean)) return;
  if (m.pace >= 4 ? !m.seats.some(lastVessel) : !m.seats.every(lastVessel)) return;   // pace 4: either fleet at its last vessel · pace 3: both
  for (const x of m.seats) { x.board = x.board.map(v => v === 3 || v === 5 ? v : 0); x.sonar = []; if (x.decoys) x.decoys = []; x.frozen = 0; }
  m.showdown = { started: Math.floor(now() / 1000), tried: [[], []] };
  m.attacks.push({ seat: -1, cell: -1, hit: false, sunk: null, turn: m.turn_number, reveal: true, showdown: true });   // replays wipe the map here too
  pushEvent(m, { seat: -1, kind: 'showdown' });
  sdLoop(m, 4500);   // after the intro
}
const sdLoops = new Set();   // matches whose CPU captain is tapping (in memory only: never saved)
function sdLoop(m, ms) { if (sdLoops.has(m.id) || !m.seats.some(x => x?.ai)) return; sdLoops.add(m.id); setTimeout(() => showdownAi(m), ms); }
const showdownLive = m => m.seats.every(x => x && (x.ai || x.connected));
function snap(m, s, cell) {
  const me = m.seats[s], op = m.seats[1 - s], n = DIM(m.size).w * DIM(m.size).h, t = now();
  if (!m.showdown || m.phase !== 'playing') return { err: 'No showdown running.' };
  if (!showdownLive(m)) return { err: 'Waiting for both captains to be online.' };
  if (!Number.isInteger(cell) || cell < 0 || cell >= n) return { err: 'Pick a square.' };
  if (t - (me.lastSnap || 0) < SNAP_GAP) return { quiet: true };
  me.lastSnap = t;
  if (op.board[cell] === 3) return { miss: true };                        // a wreck: wiped from the maps (0.21.3), so it splashes like open water
  if (op.board[cell] !== 0) return { quiet: true };                       // a hit already sticks there / iceberg
  const ship = op.ships.find(sh => sh.cells.includes(cell));
  if (!ship) return { miss: true };
  strike(m, s, [cell]); const a = m.attacks[m.attacks.length - 1]; a.snap = true;
  if (op.ships.every(sh => isSunk(op, sh))) finish(m, s, 'showdown');
  return { hit: true };
}
// SNAP over the socket: misses are a light broadcast (nothing is saved); hits change the match and go out as STATE
function snapMsg(ws, m, s, msg) {
  const r = snap(m, s, Number(msg.cell));
  if (r.err) return send(ws, { error: r.err });
  if (r.quiet) return;
  if (r.miss) { for (const o of sockets.get(m.id) || []) send(o, { type: 'SNAP', seat: s, cell: Number(msg.cell), hit: false }); return; }
  bump(m, m.phase === 'finished' ? 'MATCH_FINISHED' : 'ATTACK_RESOLVED');
}
function showdownAi(m) {
  if (!m.showdown || m.phase !== 'playing' || matches.get(m.id) !== m) { sdLoops.delete(m.id); return; }
  const s = m.seats.findIndex(x => x.ai); if (s < 0) return;
  const level = m.seats[s].ai, wait = SD_AI_MS[level] || 1000;
  if (showdownLive(m)) {
    const op = m.seats[1 - s], { w: W } = DIM(m.size), T = op.board.length, tried = new Set(m.showdown.tried[s]);
    const hits = op.board.map((v, c) => v === 2 ? c : -1).filter(c => c >= 0);
    let pool = [];
    if (hits.length && (level === 'hard' || Math.random() < .5)) for (const h of hits) for (const d of [-1, 1, -W, W]) { const c = h + d; if (c >= 0 && c < T && op.board[c] === 0 && !tried.has(c) && !((d === 1 || d === -1) && Math.floor(c / W) !== Math.floor(h / W))) pool.push(c); }
    if (!pool.length) pool = op.board.map((v, c) => v === 0 && !tried.has(c) ? c : -1).filter(c => c >= 0);
    if (!pool.length) { m.showdown.tried[s] = []; pool = op.board.map((v, c) => v === 0 ? c : -1).filter(c => c >= 0); }
    const cell = pool[crypto.randomInt(pool.length)]; m.showdown.tried[s].push(cell); m.seats[s].lastSnap = 0;
    snapMsg({ readyState: 0 }, m, s, { cell });
  }
  if (m.phase === 'playing') setTimeout(() => showdownAi(m), wait * (.7 + Math.random() * .6)); else sdLoops.delete(m.id);
}

/* ---------------- 3-player quick battles (v0.20, m.players === 3) ----------------
   Three quick maps (9×9, 3×3 sectors each), one per captain. Sector letters are per map so a shot reads unambiguously:
   map 1 a–i, map 2 z–r, map 3 1–9, then the square inside the sector as in every other mode ("c5", "w2", "73").
   Everyone fires at once: each round, every captain still afloat sends one volley (TRIO_SALVO shots, split freely across
   both opponents); when the last human volley is in, the CPU captains aim and every shot lands together. A captain whose
   whole fleet is sunk is out; the last fleet afloat wins (two sunk in the same round: the one still afloat wins; all of
   them: a draw). Seats can be: the host, an invite holder (join link), a CPU, or a second captain on the host's device
   ("local": same browser, its own seat key). Classic rules only: no specials, so every round is a clean salvo. */
const TRIO_LABELS = ['abcdefghi', 'zyxwvutsr', '123456789'];
const TRIO_SALVO = 5;                                         // 2-player quick is 3: more shots, shorter games
const TRIO_AI = { easy: '🐧 Easy AI', normal: '🦭 Walrus AI', hard: '🐋 Whale AI' };
const TRIO_CPU = ['🦭 Walrus AI', '🐧 Penguin AI', '🐙 Squid AI'];   // one name per seat, so two CPUs never share one
const trio = m => m.players === 3;
const alive = (m, i) => !!m.seats[i] && m.seats[i].out == null;
const trioSalvo = (m, s) => {
  let k = TRIO_SALVO;
  for (let t = 0; t < 3; t++) if (t !== s && alive(m, t) && m.seats[t].ships.filter(sh => !isSunk(m.seats[t], sh)).length <= 2) { k++; break; }   // mop-up ping
  return k;
};
function trioCreate(ws, msg) {
  const size = 9, { w, h } = DIM(size), fw = new Set();
  while (fw.size < FIREWALLS[size]) fw.add(crypto.randomInt(w * h));
  const m = { v: SCHEMA, pace: PACE, players: 3, rules: 'classic', firewalls: [...fw], events: [], manifest: null, id: rid(16), mode: 'trio', size, fleet: fleetFor(size),
    phase: 'lobby', revision: 1, turn: -1, turn_number: 0, volleys: {}, winner: null, reason: null, score_saved: false, created: Math.floor(now() / 1000),
    started: null, finished: null, attacks: [], seats: [null, null, null] };
  m.seats[0] = newSeat(ws.identity, ws.authed ? ws.name : clean(msg.name) || ws.name, m);
  const cpus = (Array.isArray(msg.cpus) ? msg.cpus : []).slice(0, 2).map(l => TRIO_AI[l] ? l : 'normal');
  cpus.forEach((lvl, i) => { const ai = newSeat('ai:' + lvl, TRIO_CPU[1 + i], m, lvl); ai.ships = randomFleet(size, m.fleet, m.firewalls); ai.ready = true; m.seats[1 + i] = ai; });
  if (m.seats.every(Boolean)) m.phase = 'deploy';
  matches.set(m.id, m);
  const cred = issue(m.seats[0]); attach(ws, m, 0); persist(m);
  send(ws, { type: 'MATCH_CREATED', state: view(m, 0), credential: cred });
}
// The host adds a second captain who plays on this same device (pass and play): a seat with its own key.
function trioAddLocal(m, s, msg) {
  if (s !== 0) return 'Only the host can add a captain to this device.';
  if (m.phase !== 'lobby') return 'The crew is already complete.';
  const free = m.seats.findIndex(x => !x); if (free < 0) return 'All three seats are taken.';
  m.seats[free] = newSeat(m.seats[0].identity + ':local' + free, clean(msg.name) || `Captain ${free + 1}`, m);
  m.seats[free].local = true; m.seats[free].connected = true;
  if (m.seats.every(Boolean)) m.phase = 'deploy';
  return { credential: issue(m.seats[free]), seat: free };
}
function trioAddCpu(m, s, msg) {
  if (s !== 0) return 'Only the host can add a CPU captain.';
  if (m.phase !== 'lobby') return 'The crew is already complete.';
  const free = m.seats.findIndex(x => !x); if (free < 0) return 'All three seats are taken.';
  const lvl = TRIO_AI[msg.level] ? msg.level : 'normal', ai = newSeat('ai:' + lvl, TRIO_CPU[free], m, lvl);
  ai.ships = randomFleet(m.size, m.fleet, m.firewalls); ai.ready = true; m.seats[free] = ai;
  if (m.seats.every(Boolean)) m.phase = 'deploy';
  return null;
}
// msg.shots: [[targetSeat, cell], ...]. Stored until every captain still afloat has fired, then resolved together.
function trioFire(m, s, msg) {
  if (m.phase !== 'playing') return 'The battle has not started.';
  if (!alive(m, s)) return 'Your fleet is on the bottom - you can watch, not fire.';
  if (m.volleys[s]) return 'Your volley is already in - waiting for the others.';
  const raw = Array.isArray(msg.shots) ? msg.shots : [], n = DIM(m.size).w * DIM(m.size).h, seen = new Set(), shots = [];
  for (const x of raw) {
    const t = Number(x && x[0]), c = Number(x && x[1]);
    if (!Number.isInteger(t) || t === s || !alive(m, t)) return 'Aim at a captain who is still afloat.';
    if (!Number.isInteger(c) || c < 0 || c >= n) return 'Pick a square.';
    if (m.seats[t].board[c] === 5) return 'That’s a firewall iceberg - packets bounce off.';
    if (m.seats[t].board[c] !== 0) return 'Already probed - pick fresh water.';
    if (seen.has(t * n + c)) continue; seen.add(t * n + c); shots.push([t, c]);
  }
  const open = [0, 1, 2].filter(t => t !== s && alive(m, t)).reduce((k, t) => k + m.seats[t].board.filter(v => v === 0).length, 0);
  if (!shots.length) return 'Pick at least one square.';
  if (shots.length > Math.min(trioSalvo(m, s), open)) return `You can fire ${trioSalvo(m, s)} shots this round.`;
  m.volleys[s] = shots;
  trioMaybeResolve(m);
  return null;
}
function trioMaybeResolve(m) {
  if (m.phase !== 'playing') return;
  const waiting = [0, 1, 2].filter(i => alive(m, i) && !m.seats[i].ai && !m.volleys[i]);
  if (waiting.length) return;
  for (const i of [0, 1, 2]) if (alive(m, i) && m.seats[i].ai && !m.volleys[i]) m.volleys[i] = trioAiShots(m, i);
  // every shot lands together: marks first, then who sank, then who is out
  const round = m.turn_number, hits = [];
  for (const i of shuffle([0, 1, 2])) for (const [t, c] of m.volleys[i] || []) {
    const op = m.seats[t], ship = op.ships.find(sh => sh.cells.includes(c)), already = op.board[c] !== 0;
    if (!already) op.board[c] = ship ? 2 : 1;
    const a = { seat: i, target: t, cell: c, hit: !!ship, sunk: null, turn: round, together: already || undefined };
    m.attacks.push(a); if (ship) hits.push([a, op, ship]);
  }
  for (const [a, op, ship] of hits) if (isSunk(op, ship) && !ship.cells.every(x => op.board[x] === 3)) { ship.cells.forEach(x => op.board[x] = 3); a.sunk = { id: ship.id }; }
  const outNow = [0, 1, 2].filter(i => alive(m, i) && m.seats[i].ships.every(sh => isSunk(m.seats[i], sh)));
  for (const i of outNow) { m.seats[i].out = round; pushEvent(m, { seat: i, kind: 'out' }); }
  m.volleys = {}; m.turn_number++;
  const left = [0, 1, 2].filter(i => alive(m, i));
  if (left.length === 1) finish(m, left[0], 'fleet');
  else if (!left.length) finish(m, null, 'draw');
  else if (left.every(i => m.seats[i].ai)) trioMaybeResolve(m);          // only CPUs left: they play it out
}
function trioAiShots(m, s) {
  const k = trioSalvo(m, s), level = m.seats[s].ai, N = DIM(m.size).w, T = N * DIM(m.size).h, cand = [];
  for (const t of [0, 1, 2]) {
    if (t === s || !alive(m, t)) continue;
    const b = m.seats[t].board;
    for (let c = 0; c < T; c++) {
      if (b[c] !== 0) continue;
      let sc = Math.random() * .5;
      if (level !== 'easy') for (const d of [-1, 1, -N, N]) { const x = c + d; if (x < 0 || x >= T || ((d === 1 || d === -1) && Math.floor(x / N) !== Math.floor(c / N))) continue; if (b[x] === 2) sc += 10; }
      if (level === 'hard' && (c % N + Math.floor(c / N)) % 2 === 0) sc += 1;
      cand.push([sc, t, c]);
    }
  }
  return cand.sort((a, b) => b[0] - a[0]).slice(0, k).map(([, t, c]) => [t, c]);
}
function trioOut(m, s, reason) {                               // leaving / forfeiting: that captain is out, the others play on
  if (m.phase !== 'playing' || !alive(m, s)) return;
  m.seats[s].out = m.turn_number; m.seats[s].quit = reason; delete m.volleys[s]; pushEvent(m, { seat: s, kind: 'out', reason });
  const left = [0, 1, 2].filter(i => alive(m, i));
  if (left.length === 1) finish(m, left[0], 'forfeit'); else trioMaybeResolve(m);
}
function trioView(m, s) {
  const t = now(), gone = x => !x ? 0 : x.ai || x.connected ? 0 : Math.floor((t - (x.lastSeen || t)) / 1000), me = m.seats[s];
  const pub = (x, i) => !x ? { seat: i, empty: true, label: TRIO_LABELS[i] } : { seat: i, label: TRIO_LABELS[i], name: x.name, ai: !!x.ai, local: !!x.local, ready: x.ready,
    out: x.out ?? null, quit: x.quit || null, connected: !!(x.ai || x.connected), disconnect_seconds: gone(x), fired: !!m.volleys[i],
    shots: x.board, sunk: x.ships.filter(sh => isSunk(x, sh)), afloat: x.ships.filter(sh => !isSunk(x, sh)).length };
  return {
    id: m.id, players: 3, revision: m.revision, mode: 'trio', size: m.size, w: DIM(m.size).w, h: DIM(m.size).h, sectors: true, fleet: m.fleet, labels: TRIO_LABELS,
    salvo: m.phase === 'playing' && alive(m, s) ? trioSalvo(m, s) : TRIO_SALVO, phase: m.phase, seat: s, turn: -1, turn_number: m.turn_number,
    created: m.created, started: m.started, finished: m.finished, rules: 'classic', firewalls: m.firewalls || [], events: (m.events || []).slice(-20),
    me: { ships: me.ships, shots: me.board, ready: me.ready, remaining: remaining(me), out: me.out ?? null, fired: m.volleys[s] || null, local_seats: m.seats.map((x, i) => x && x.local && s === 0 ? i : -1).filter(i => i >= 0) },
    captains: m.seats.map(pub), attacks: m.attacks, winner: m.winner, reason: m.reason, score_saved: m.score_saved, forfeit_after: FORFEIT_AFTER,
  };
}

/* ---------------- AI captains ---------------- */
function aiTargets(m, s, k) {
  const op = m.seats[1 - s], { w: N, h: HT } = DIM(m.size), T = N * HT, board = op.board, open = [];
  for (let c = 0; c < T; c++) if (board[c] === 0) open.push(c);
  if (!open.length) return [];
  const level = m.seats[s].ai;
  if (level === 'easy') return shuffle(open).slice(0, k);
  const score = new Float64Array(T);
  const hits = [];
  for (let c = 0; c < T; c++) if (board[c] === 2) hits.push(c);
  if (level === 'normal') {
    for (const h of hits) for (const d of [-1, 1, -N, N]) {
      const c = h + d; if (c < 0 || c >= T || board[c] !== 0) continue;
      if ((d === 1 || d === -1) && Math.floor(c / N) !== Math.floor(h / N)) continue;
      score[c] += 10;
    }
    for (const c of open) score[c] += ((c % N + Math.floor(c / N)) % 2 === 0 ? 1 : 0) + Math.random() * .5;
  } else {
    const alive = op.ships.filter(sh => !isSunk(op, sh)).map(sh => sh.cells.length);
    for (const len of alive) for (let y = 0; y < HT; y++) for (let x = 0; x < N; x++) for (const v of [false, true]) {
      const cells = footprint(m.size, len, x, y, v); if (!cells) continue;
      let w = 1, ok = true;
      for (const c of cells) { if (board[c] === 1 || board[c] >= 3) { ok = false; break; } if (board[c] === 2) w *= 25; }
      if (ok) for (const c of cells) if (board[c] === 0) score[c] += w;
    }
    for (const c of open) score[c] += Math.random() * .01;
  }
  for (const x of m.seats[s].sonar || []) if (x.ship && board[x.cell] === 0) score[x.cell] += 40; else if (x.fuzzy && board[x.cell] === 0) score[x.cell] += 3;
  return open.sort((a, b) => score[b] - score[a]).slice(0, k);
}
function aiTurn(m, s) {
  const k = salvoFor(m, s), me = m.seats[s], op = m.seats[1 - s];
  if (warfare(m)) {
    const ok = id => (specialsView(m, me).find(x => x.id === id) || {}).ok;
    if (ok('restore') && Math.random() < .5) { const d = me.ships.filter(sh => !isSunk(me, sh)).flatMap(sh => sh.cells.filter(c => me.board[c] === 2)); if (d.length) special(m, s, { power: 'restore', cell: d[0] }); }
    if (ok('dns') && m.turn_number >= 3 && Math.random() < .4) { const free = me.board.map((v, c) => v === 0 && !me.ships.some(sh => sh.cells.includes(c)) ? c : -1).filter(c => c >= 0); if (free.length) special(m, s, { power: 'dns', cell: free[crypto.randomInt(free.length)] }); }
    if (me.ai !== 'easy') {
      const damaged = op.ships.find(sh => !isSunk(op, sh) && sh.cells.some(c => op.board[c] === 2));
      if (ok('oom') && damaged && Math.random() < .55) { fire(m, s, { type: 'POWER', power: 'oom', cell: damaged.cells.find(c => op.board[c] === 2) }); return; }
      const t = aiTargets(m, s, 1)[0];
      for (const id of ['tail', 'breach', 'grab']) if (t != null && ok(id) && Math.random() < .14) { fire(m, s, { type: 'POWER', power: id, cell: t, rot: crypto.randomInt(4) }); return; }
      if (t != null && ok('flood') && Math.random() < .08) { fire(m, s, { type: 'POWER', power: 'flood', cell: t }); return; }
      if (t != null && ok('scan') && !op.board.includes(2) && Math.random() < .25) { fire(m, s, { type: 'POWER', power: 'scan', cell: t }); return; }
    }
    const cells = aiTargets(m, s, k); if (cells.length) fire(m, s, { type: 'FIRE', cells });
    return;
  }
  // legacy matches: whale-sized AIs occasionally use a power on big boards
  if (m.size > 10 && me.ai !== 'easy' && me.powers.depth > 0 && Math.random() < .12) {
    const t = aiTargets(m, s, 1)[0]; if (t != null) { fire(m, s, { type: 'POWER', power: 'depth', cell: t }); return; }
  }
  const cells = aiTargets(m, s, k);
  if (cells.length) fire(m, s, { type: 'FIRE', cells });
}

/* ---------------- attract mode (v0.20): CPU vs CPU behind the home screen ----------------
   A browser left idle on the home screen asks for a demo battle. It lives only on that socket: never saved, listed,
   counted against MAX_ACTIVE or scored. The client paces it (DEMO_STEP after each turn has played out) and drops it
   (DEMO_STOP) on the first touch. */
const DEMO_GAP = 600, DEMO_TURNS = 120;
let demoCount = 0;
function demoView(ws) { const v = view(ws.demo, 0); v.demo = true; v.names = ws.demo.seats.map(x => x.name); return v; }
function demoStart(ws) {
  if (ws.demo || demoCount >= 200) return;
  const size = 9, m = { v: SCHEMA, pace: 2, rules: 'classic', firewalls: [], events: [], manifest: null, id: rid(16), mode: 'demo', size, fleet: fleetFor(size), phase: 'playing', revision: 1,
    turn: crypto.randomInt(2), turn_number: 0, winner: null, reason: null, score_saved: true, created: Math.floor(now() / 1000), started: Math.floor(now() / 1000), finished: null, attacks: [], seats: [null, null] };
  [['🐋 Whale AI', 'hard'], ['🦭 Walrus AI', 'normal']].forEach(([name, lvl], i) => { const x = newSeat('ai:' + lvl, name, m, lvl); x.ships = randomFleet(size, m.fleet, m.firewalls); x.ready = true; m.seats[i] = x; });
  if (crypto.randomInt(2)) m.seats.reverse();
  ws.demo = m; ws.demoAt = 0; demoCount++;
  send(ws, { type: 'DEMO_STATE', state: demoView(ws) });
}
function demoStep(ws) {
  const m = ws.demo; if (!m || m.phase !== 'playing' || now() - ws.demoAt < DEMO_GAP) return;
  ws.demoAt = now(); const s = m.turn;
  strike(m, s, aiTargets(m, s, salvoFor(m, s))); endTurn(m, s);
  if (m.phase === 'playing' && m.turn_number >= DEMO_TURNS) { m.phase = 'finished'; m.winner = null; m.reason = 'demo'; }
  m.revision++; send(ws, { type: 'DEMO_STATE', state: demoView(ws) });
}
function demoStop(ws) { if (ws.demo) { ws.demo = null; demoCount--; } }

/* ---------------- replays (v0.21): a finished battle plays back from its move log ----------------
   Anyone holding the match link can watch it while the match is kept (7 days after it ends). Only finished battles:
   a replay shows both fleets, which must never leak while a game is still being played. A seat key picks that
   captain's side; otherwise it's shown from the first captain's side. */
function replay(ws, msg) {
  const m = matches.get(String(msg.session || ''));
  if (!m || m.phase !== 'finished' || m.reason === 'closed' || !m.attacks.length) return send(ws, { type: 'REPLAY', error: 'That battle can’t be replayed: only finished battles, for a week after they end.' });
  let s = 0; m.seats.forEach((x, i) => { if (credOk(x, msg.credential)) s = i; });
  const v = view(m, s);
  v.replay = true; v.fleets = m.seats.map(x => x ? x.ships : []); v.names = m.seats.map(x => x ? x.name : '');
  send(ws, { type: 'REPLAY', state: v });
}

/* ---------------- message handling ---------------- */
function handle(ws, raw) {
  let msg; try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || typeof msg.type !== 'string') return;
  if (msg.type === 'CREATE_MATCH') return createMatch(ws, msg);
  if (msg.type === 'JOIN_MATCH') return joinMatch(ws, msg, false);
  if (msg.type === 'RESUME_MATCH') return joinMatch(ws, msg, true);
  if (msg.type === 'LIST_MATCHES') return listMatches(ws, msg);
  if (msg.type === 'END_MATCH') return endMatch(ws, msg);
  if (msg.type === 'MY_MATCHES') return myMatches(ws);
  if (msg.type === 'PUSH_SUBSCRIBE') return pushSubscribe(ws, msg);
  if (msg.type === 'DEMO') return demoStart(ws);
  if (msg.type === 'REPLAY') return replay(ws, msg);
  if (msg.type === 'DEMO_STEP') return demoStep(ws);
  if (msg.type === 'DEMO_STOP') return demoStop(ws);
  const m = matches.get(ws.matchId);
  if (!m || ws.seat == null || msg.session !== m.id) return send(ws, { error: 'Not in a match.' });
  const s = ws.seat, me = m.seats[s], before = { phase: m.phase, turn: m.turn, opp: !!m.seats[1] };
  if (msg.action_id) { if (me.recent.includes(msg.action_id)) return; me.recent.push(msg.action_id); if (me.recent.length > 40) me.recent.shift(); }
  let err = null, type = 'STATE';
  switch (msg.type) {
    case 'PLACE_SHIP': {
      if (!['lobby', 'deploy'].includes(m.phase) || me.ready) { err = 'Your fleet is already deployed.'; break; }
      const f = m.fleet.find(f => f.id === Number(msg.ship)); if (!f) { err = 'Unknown ship.'; break; }
      const cells = footprint(m.size, f.len, Number(msg.x), Number(msg.y), !!msg.vertical);
      if (!Number.isInteger(Number(msg.x)) || !Number.isInteger(Number(msg.y)) || !legalPlacement(m, me, f.id, cells)) { err = 'No room there.'; break; }
      me.ships = me.ships.filter(sh => sh.id !== f.id).concat({ id: f.id, cells }); type = 'FLEET_ACCEPTED'; break;
    }
    case 'RANDOMIZE_FLEET': if (me.ready || !['lobby', 'deploy'].includes(m.phase)) { err = 'Your fleet is already deployed.'; break; } me.ships = randomFleet(m.size, m.fleet, m.firewalls); type = 'FLEET_ACCEPTED'; break;
    case 'RESET_FLEET': if (me.ready) { err = 'Your fleet is already deployed.'; break; } me.ships = []; break;
    case 'READY':
      if (me.ships.length !== m.fleet.length) { err = 'Deploy every whale first.'; break; }
      me.ready = true; type = maybeStart(m) ? 'TURN_STARTED' : 'FLEET_READY'; break;
    case 'ATTACK': case 'FIRE': case 'POWER':
      if (trio(m)) { err = msg.type === 'POWER' ? 'No specials in 3-captain battles.' : trioFire(m, s, msg); type = m.phase === 'finished' ? 'MATCH_FINISHED' : 'ATTACK_RESOLVED'; break; }
      err = fire(m, s, msg); type = m.phase === 'finished' ? 'MATCH_FINISHED' : 'ATTACK_RESOLVED'; break;
    case 'SNAP': if (trio(m)) { err = 'Unknown command.'; break; } return snapMsg(ws, m, s, msg);
    case 'ADD_CPU': if (!trio(m)) { err = 'Unknown command.'; break; } err = trioAddCpu(m, s, msg); break;
    case 'ADD_LOCAL': {
      if (!trio(m)) { err = 'Unknown command.'; break; }
      const r = trioAddLocal(m, s, msg); if (typeof r === 'string') { err = r; break; }
      m.revision++; send(ws, { type: 'LOCAL_SEAT', seat: r.seat, credential: r.credential, state: view(m, s) }); persist(m); broadcast(m, 'STATE'); return;
    }
    case 'CLAIM_FORFEIT': {
      if (trio(m)) {                                            // a captain gone silent for FORFEIT_AFTER is taken out of the battle
        const t = Number(msg.seat), x = m.seats[t];
        if (m.phase !== 'playing' || !x || x.ai || x.local || x.connected || t === s || !alive(m, t) || (now() - x.lastSeen) / 1000 < FORFEIT_AFTER) { err = 'That captain is still around.'; break; }
        trioOut(m, t, 'timeout'); type = m.phase === 'finished' ? 'MATCH_FINISHED' : 'STATE'; break;
      }
      const op = m.seats[1 - s];
      if (m.phase !== 'playing' || !op || op.ai || op.connected || (now() - op.lastSeen) / 1000 < FORFEIT_AFTER) { err = 'Your opponent is still around.'; break; }
      finish(m, s, 'forfeit'); type = 'MATCH_FINISHED'; break;
    }
    case 'LEAVE_MATCH':
      if (trio(m) && m.phase === 'playing') { trioOut(m, s, 'left'); type = m.phase === 'finished' ? 'MATCH_FINISHED' : 'STATE'; break; }
      if (m.phase === 'playing') { finish(m, 1 - s, 'forfeit'); type = 'MATCH_FINISHED'; break; }
      if (m.phase !== 'finished') { m.phase = 'finished'; m.finished = Math.floor(now() / 1000); m.reason = 'closed'; m.revision++; persist(m); for (const o of sockets.get(m.id) || []) send(o, { type: 'MATCH_CLOSED' }); return; }
      return;
    default: err = 'Unknown command.';
  }
  if (err) return send(ws, { error: err });
  bump(m, type); notifyMatch(m, before);
}

/* ---------------- identity (guest cookie or Fridge account) ---------------- */
function cookies(req) { const out = {}; for (const p of String(req.headers.cookie || '').split(';')) { const i = p.indexOf('='); if (i > 0) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim()); } return out; }
const bridgeCache = new Map();
async function bridgeUser(cookie) {   // optional SSO identity bridge (AUTH_BRIDGE); identities keep the historical "fridge:" prefix
  if (!AUTH_BRIDGE || AUTH_SECRET.length < 32 || !cookie) return null;
  const k = sha(cookie), hit = bridgeCache.get(k);
  if (hit && hit.t > now() - 60e3) return hit.u;
  let u = null;
  try {
    const r = await fetch(AUTH_BRIDGE, { headers: { 'X-Whaleship-Auth': AUTH_SECRET, Cookie: `${AUTH_COOKIE}=${encodeURIComponent(cookie)}` }, signal: AbortSignal.timeout(2500) });
    const j = r.ok ? await r.json() : {}; if (j && j.sub) u = { sub: String(j.sub), name: clean(j.name) || 'Captain' };
  } catch {}
  bridgeCache.set(k, { t: now(), u }); if (bridgeCache.size > 2000) bridgeCache.clear();
  return u;
}
async function identify(req) {
  const c = cookies(req);
  let guest = /^[a-f0-9]{48}$/.test(c.ws_guest || '') ? c.ws_guest : null, setCookie = null;
  if (!guest) { guest = rid(24); setCookie = `ws_guest=${guest}; Path=${BASE}; Max-Age=63072000; HttpOnly; Secure; SameSite=Lax`; }
  const u = await bridgeUser(c[AUTH_COOKIE]);
  const identity = u ? 'fridge:' + u.sub : 'guest:' + sha(guest).slice(0, 24);
  return { identity, authed: !!u, name: u ? u.name : guestName(sha(guest)), setCookie, pub: sha(identity).slice(0, 16) };
}

/* ---------------- HTTP: API + static client ---------------- */
const TYPES = { '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webmanifest': 'application/manifest+json', '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };
function json(res, code, obj, headers = {}) { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }); res.end(JSON.stringify(obj)); }
// BUILD is stamped into web/BUILD at deploy; asset URLs carry ?v=BUILD so caches (browser + Cloudflare) can never mix versions
const BUILD = (() => { try { return fs.readFileSync(path.join(WEB, 'BUILD'), 'utf8').trim(); } catch { return 'dev'; } })();
/* ---------------- link previews (Open Graph): dynamic cards per match ----------------
   ?j=<short id> (invite / your game) and ?r=<short id> (brag a result) unfurl with a 1200×630 JPEG drawn from the
   match: lobby → "X challenges you", in progress → A vs B with vessels afloat, finished → winner + stats.
   Crawlers don't run JS, so the server swaps the <!--og--> block in index.html. Only what a player would see is
   exposed (captain names, board, mode, turn, sunk counts, hit stats) — never credentials or ship positions. */
const og = require('./og.js');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const RULE_LABEL = { classic: 'Classic', warfare: 'Warfare', chaos: 'Chaos' };
const matchFromShort = j => /^[A-Za-z0-9_-]{16,44}$/.test(j || '') ? matches.get(Buffer.from(j, 'base64url').toString('hex')) : null;
function cardInfo(m, allowSolo) {
  if (!m) return { kind: 'default', board: 'full', rules: 'warfare' };
  const base = { board: m.size === 9 ? 'quick' : 'full', rules: RULE_LABEL[m.rules] ? m.rules : 'warfare', turn: m.turn_number || 0 };
  const sunk = st => st ? st.ships.filter(sh => isSunk(st, sh)).length : 0, [a, b] = m.seats;
  if (trio(m)) {   // 3 captains (v0.21.4): their own cards
    const names = m.seats.map((x, i) => x?.name || `Seat ${i + 1}`);
    if (m.phase === 'lobby') { const here = m.seats.filter(Boolean); return { ...base, kind: 'trio-invite', a: here[0]?.name, b: here[1]?.name, open: 3 - here.length }; }
    if (m.phase === 'finished') {
      if (m.winner == null || !m.seats[m.winner]) return { ...base, kind: 'trio-draw', names };
      const shots = m.attacks.filter(x => x.seat === m.winner && !x.reveal);
      return { ...base, kind: 'trio-result', winner: names[m.winner], losers: names.filter((_, i) => i !== m.winner), hits: shots.filter(x => x.hit).length };
    }
    return { ...base, kind: 'trio-battle', names, fleet: m.fleet.length, sunk: m.seats.map(sunk), out: m.seats.map(x => x?.out != null) };
  }
  if (m.phase === 'finished' && m.seats[m.winner] && (allowSolo || m.mode === 'multiplayer')) {
    const shots = m.attacks.filter(x => x.seat === m.winner && !x.reveal);
    return { ...base, kind: 'result', winner: m.seats[m.winner].name, loser: m.seats[1 - m.winner]?.name, shots: shots.length, hits: shots.filter(x => x.hit).length };
  }
  if (m.mode !== 'multiplayer' || m.phase === 'finished') return { kind: 'default', board: base.board, rules: base.rules };
  if (!b) return { ...base, kind: 'invite', a: a?.name };
  return { ...base, kind: 'battle', a: a?.name, b: b?.name, fleet: m.fleet.length, sunkA: sunk(a), sunkB: sunk(b) };
}
function cardText(info) {
  const board = info.board === 'quick' ? '⚡ Quick (9 sectors, ~5 min)' : '🌊 Full (36 sectors)', mode = RULE_LABEL[info.rules];
  if (info.kind === 'trio-invite') return [`⚓ ${info.a} started a 3-captain WHALESHIP battle!`, `${info.open > 1 ? 'Two seats' : 'One seat'} open · three maps, everyone fires at once. Tap to take a seat — free, no account, no install.`];
  if (info.kind === 'trio-battle') return [`⚔️ ${info.names.join(' vs ')} — WHALESHIP, round ${info.turn || 1}`, `${info.names.map((n, i) => `${n} ${info.fleet - info.sunk[i]}`).join(' · ')} vessels afloat. Tap to jump into the battle.`];
  if (info.kind === 'trio-result') return [`🏆 ${info.winner} won a 3-captain WHALESHIP battle!`, `Last fleet afloat after ${info.turn} rounds against ${info.losers.join(' and ')}. Think you can do better? Play free.`];
  if (info.kind === 'trio-draw') return ['💥 A 3-captain WHALESHIP battle with no survivors', 'Every fleet went down in the same round. Play free.'];
  if (info.kind === 'invite') return [`⚓ ${info.a} challenges you to WHALESHIP!`, `${board} · ${mode}. Tap to accept and fire back — free, no account, no install.`];
  if (info.kind === 'battle') return [`⚔️ ${info.a} vs ${info.b} — WHALESHIP, turn ${info.turn || 1}`, `${info.fleet - info.sunkA} vs ${info.fleet - info.sunkB} vessels afloat · ${board} · ${mode}. Tap to jump into the battle.`];
  if (info.kind === 'result') return [`🏆 ${info.winner} won a WHALESHIP battle!`, `Sank ${info.loser}'s entire stack in ${info.turn} turns (${info.shots ? Math.round(100 * info.hits / info.shots) : 0}% accuracy). Think you can do better? Play free.`];
  return ['WHALESHIP — Sink their stack.', 'Battleship where the ships are infrastructure. Play free — solo or with a friend, no account, no install.'];
}
let indexHtml = null, legacyIndexHtml = null;
function previewPage(req, url) {
  const legacy = url.searchParams.has('j') || url.searchParams.has('r');
  if (legacy) legacyIndexHtml ??= fs.readFileSync(path.join(WEB, 'legacy.html'), 'utf8').replaceAll('__BUILD__', BUILD);
  else indexHtml ??= fs.readFileSync(path.join(WEB, 'index.html'), 'utf8').replaceAll('__BUILD__', BUILD);
  const template = legacy ? legacyIndexHtml : indexHtml;
  const origin = ORIGINS[0] || `https://${req.headers.host}`, j = url.searchParams.get('j') || '', r = url.searchParams.get('r') || '', key = j || r;
  const m = matchFromShort(key), info = cardInfo(m, !!r), [title, desc] = cardText(info);
  const ver = m ? `${m.phase}.${m.turn_number || 0}.${m.seats.filter(Boolean).length}` : 'x';
  const img = `${origin}${BASE}/og/${m ? key : 'default'}.jpg?s=${ver}${BUILD !== 'dev' ? '.' + BUILD : ''}`;
  const pageUrl = `${origin}${BASE}/${m ? (r ? '?r=' : '?j=') + key : ''}`;
  const tags = `<meta property="og:type" content="website"><meta property="og:site_name" content="WHALESHIP"><meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(desc)}"><meta property="og:url" content="${esc(pageUrl)}"><meta property="og:image" content="${esc(img)}"><meta property="og:image:type" content="image/jpeg"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630"><meta property="og:image:alt" content="${esc(title)}"><meta name="twitter:card" content="summary_large_image"><meta name="twitter:title" content="${esc(title)}"><meta name="twitter:description" content="${esc(desc)}"><meta name="twitter:image" content="${esc(img)}">`;
  return template.replace(/<!--og-->[\s\S]*?<!--\/og-->/, `<!--og-->${tags}<!--/og-->`);
}
async function previewImage(res, key) {
  const m = key === 'default' ? null : matchFromShort(key), info = cardInfo(m, true);
  const ck = m ? `${m.id}:${m.phase}:${m.turn_number}:${m.seats.map(s => s?.name).join('|')}` : 'default';
  try { const png = await og.renderCard(ck, info); res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': png.length, 'Cache-Control': 'public, max-age=300' }); res.end(png); }
  catch (e) { if (e.message !== 'busy') console.error('og', e.message); res.writeHead(302, { Location: `${BASE}/img/og.jpg` }); res.end(); }
}
// v0.21: pages and modules say ?v=__BUILD__; it's filled in as they're served, so every asset URL carries this build and
// can be cached for good (immutable), and a deploy never depends on stamps living in the files on disk.
const stampCache = new Map();
function stampedBody(file, st) {
  if (!/\.(html|js)$/.test(file)) return null;
  const c = stampCache.get(file); if (c && c.m === st.mtimeMs) return c.b;
  const t = fs.readFileSync(file, 'utf8'), b = t.includes('__BUILD__') ? Buffer.from(t.replaceAll('__BUILD__', BUILD)) : null;
  stampCache.set(file, { m: st.mtimeMs, b }); return b;
}
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return json(res, 200, { ok: true });
    if (!url.pathname.startsWith(BASE)) { res.writeHead(404); return res.end(); }
    const p = url.pathname.slice(BASE.length) || '/';
    if (p === '') { res.writeHead(301, { Location: BASE + '/' + url.search }); return res.end(); }
    if (p === '/api/cheetah-config') return json(res, 200, { room: CHEETAH_SERVER_ROOM });
    if (p === '/api/profile') { const id = await identify(req); return json(res, 200, { name: id.name, authenticated: id.authed, identity: id.pub, inviteBase: INVITE_BASE, loginUrl: id.authed ? '' : LOGIN_URL, pushKey: vapid.publicKey }, id.setCookie ? { 'Set-Cookie': id.setCookie } : {}); }
    if (p === '/api/metrics') { const active = [...matches.values()].filter(m => m.phase !== 'finished').length; return json(res, 200, { status: 'operational', infrastructure: { active_workers: active, max_workers: MAX_ACTIVE, backend: 'whaleship2', restarts: 0 } }); }
    if (p === '/api/leaderboard') return json(res, 200, leaderboard(['multiplayer', 'easy', 'normal', 'hard'].includes(url.searchParams.get('mode')) ? url.searchParams.get('mode') : 'multiplayer', url.searchParams.get('period')));
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    { const mm = /^\/og\/([A-Za-z0-9_-]{1,44})\.jpg$/.exec(p); if (mm) return previewImage(res, mm[1]); }
    if (p === '/' || p === '/index.html') { const body = previewPage(req, url); res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache, max-age=0', 'Content-Length': Buffer.byteLength(body) }); return res.end(req.method === 'HEAD' ? undefined : body); }
    const rel = p === '/' ? 'index.html' : decodeURIComponent(p).replace(/^\/+/, '');
    const file = path.resolve(WEB, rel);
    if (!file.startsWith(WEB + path.sep)) { res.writeHead(403); return res.end(); }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
      let body = null; try { body = stampedBody(file, st); } catch {}
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': body ? body.length : st.size, 'Cache-Control': url.searchParams.get('v') === BUILD && BUILD !== 'dev' ? 'public, max-age=31536000, immutable' : 'no-cache, max-age=0' });
      if (req.method === 'HEAD') return res.end();
      if (body) return res.end(body);
      fs.createReadStream(file).pipe(res);
    });
  } catch (e) { console.error('http', e); try { res.writeHead(500); res.end(); } catch {} }
});

const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
server.on('upgrade', async (req, socket, head) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname !== BASE + '/ws') return socket.destroy();
  if (ORIGINS.length && !ORIGINS.includes(req.headers.origin)) return socket.destroy();
  const id = await identify(req);
  wss.handleUpgrade(req, socket, head, ws => {
    Object.assign(ws, { identity: id.identity, authed: id.authed, name: id.name, matchId: null, seat: null, tokens: 30, last: now() });
    ws.on('message', data => {
      const t = now(); ws.tokens = Math.min(30, ws.tokens + (t - ws.last) / 66); ws.last = t;      // ~15 msg/s sustained, burst 30
      if (ws.tokens < 1) return send(ws, { error: 'Slow down, captain.' }); ws.tokens--;
      try { handle(ws, data); } catch (e) { console.error('handle', e); send(ws, { error: 'Something went wrong. Try again.' }); }
    });
    ws.on('close', () => { demoStop(ws); detach(ws); });
    send(ws, { type: 'CONNECTED', build: BUILD });
  });
});
setInterval(() => { for (const ws of wss.clients) if (ws.readyState === 1) ws.ping(); }, 30e3);
// keep "opponent went dark" counters fresh for anyone watching a match with an absent player
setInterval(() => { for (const [id] of sockets) { const m = matches.get(id); if (m && m.phase === 'playing' && m.seats.some(s => s && !s.ai && !s.connected)) broadcast(m, 'PRESENCE'); } }, 60e3);

// one-time import of v1 leaderboard rows (if mounted read-only at /import/scores.json)
try { if (!fs.existsSync(RESULTS) && fs.existsSync('/import/scores.json')) { const rows = JSON.parse(fs.readFileSync('/import/scores.json', 'utf8')); fs.writeFileSync(RESULTS, rows.map(r => JSON.stringify({ ...r, size: 10 })).join('\n') + (rows.length ? '\n' : '')); console.log(`imported ${rows.length} v1 scores`); } } catch (e) { console.error('import', e.message); }
if (process.argv[2] === '--check-data') {           // dry run: no writes, no deletes, no network
  const r = readMatches(path.resolve(process.argv[3] || MDIR));
  console.log(JSON.stringify({ schema: SCHEMA, ...r }, null, 1));
  process.exit(r.failed.length ? 1 : 0);
}
load();
server.listen(PORT, () => console.log(`whaleship2 listening on ${PORT}`));
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => {
  for (const [id, t] of saveTimers) { clearTimeout(t); const m = matches.get(id); if (m) try { fs.writeFileSync(path.join(MDIR, id + '.json'), JSON.stringify(m)); } catch {} }
  process.exit(0);
});
