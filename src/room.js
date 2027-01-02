// Sleek City Online - authoritative lobby logic.
// Pure JavaScript, no Cloudflare APIs: it runs inside a Durable Object in production and inside
// the Node dev server / test-suite locally. Sockets are opaque handles with send(str) / close(code, reason).
//
// WIRE PROTOCOL (JSON text frames)
//  client -> server
//   (snapshot rows: [id,x,z,y,v,f,w,ageMs,sideSpeed,turnSpeed])
//   s   {x,z,y,v,f,w}          my car state (position, yaw, forward speed, flags, steering)   ~2-10 Hz
//   p   {c}                    ping (c = client clock)                                         every 4 s
//   car {ci,col}               I changed car / colour
//   c                          I crashed (client side detection, the server also infers crashes)
//   cp_start {route}           start a timed checkpoint challenge
//   race_create {route,laps} / race_join {race} / race_leave / race_start     race lobby control
//   job_offer {depot} / job_accept {offer}                                      delivery jobs
//   act_leave                  quit my current activity
//   kick {id}                  host only
//  server -> client
//   w   welcome (you, lobby, players, data, spawn, races, boards, act)
//   n   snapshot {s,p:[[id,x,z,y,v,f,w,age,l,r],...]}                              20 Hz, changed cars only
//   q   pong {c,s}             join/leave/pl/host/races/rb(rollback)/err/kicked/dup
//   cb cp cd cf               challenge begin / checkpoint passed / done / failed
//   rg rgo rs rf rr           race grid / go / standings / finished / results
//   jo ja jp jd jf            job offers / accepted / progress / done / failed
//   gb                        global leaderboard for a route
import { CARS } from './cars.js';
import {
  LIMITS, CP_RADIUS, MAP_HALF, ROUTE_BY_ID, DEPOTS, ROAD_POINTS, JOB_DIFF, SPAWNS,
  gridSlot, clientData, maxSpeed, CAR_COUNT, MEET_BAYS,
} from './data.js';

const GIFT_IDX = CAR_COUNT - 1, DEV_IDX = CAR_COUNT - 2;   // last two cars in the list: Developer Car, Developer's Gift
const TICK_MS = 100;
// lobby events: every 15-20 min public lobbies get a "checkpoint dash", Car Meets get a "most liked" contest
const EV_MIN = 15 * 60000, EV_SPAN = 5 * 60000, DASH_MS = 120000, LIKES_MS = 8 * 60000, DASH_PRIZE = 2500, LIKES_PRIZE = 2000, DASH_R = 14;
const CD_RACE_MS = 6000;     // race: 2 s "get ready" + 3,2,1
const CD_SOLO_MS = 5000;
const RACE_TAIL_MS = 30000;  // after the first finisher, everyone else has 30 s
const RACE_FALSE_START_M = 6, RACE_PENALTY_S = 3;
const JOB_OFFER_TTL = 240000;

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const num = (v) => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
const r2 = (v) => Math.round(v * 100) / 100;
const dist = (ax, az, bx, bz) => Math.hypot(ax - bx, az - bz);
const man = (a, b) => Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]);

// closest distance between point (cx,cz) and segment A->B
function segDist(ax, az, bx, bz, cx, cz) {
  const dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
  if (l2 < 1e-9) return dist(ax, az, cx, cz);
  const t = clamp(((cx - ax) * dx + (cz - az) * dz) / l2, 0, 1);
  return dist(ax + t * dx, az + t * dz, cx, cz);
}

export function cleanName(s) {
  s = String(s ?? '').replace(/[\u0000-\u001f\u007f<>&"'`\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 16);
  return s || 'Player';
}

export class Room {
  constructor(id, env) {
    this.id = id;
    this.env = Object.assign({
      now: () => Date.now(),
      report: () => {},                 // (roomId, count) -> tell the directory how full we are (public lobbies)
      submitScore: async () => [],      // (key, {n,t}) -> global top list
      raceDone: () => {},               // (uid, routeKey, ms) -> leaderboards + challenges
      progress: () => {},               // (uid, challengeKey, amount)
      tags: null,                       // (uids) -> Map(uid -> {name, lv, badge, crew, dev}), fresh from the database
      offline: () => {},                // (uid, time, slack) -> friends see the player offline from that moment on
      random: Math.random,
    }, env || {});
    this.resetState();
  }

  resetState() {
    this.kind = null; this.code = null; this.max = 0; this.hostId = 0;
    this.players = new Map(); this.sockets = new Map();
    this.races = new Map(); this.raceSeq = 0; this.nextId = 1;
    this.board = {}; this.banned = new Set(); this.modOut = this.modOut || new Map();
    this.tickN = 0; this.lastReported = -1; this.ev = null; this.nextEv = 0; this.evSeq = 0;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get now() { return this.env.now(); }
  get count() { let n = 0; for (const p of this.players.values()) if (!p.gone) n++; return n; }
  get connected() { let n = 0; for (const p of this.players.values()) if (p.handle) n++; return n; }

  // ------------------------------------------------------------------ transport helpers
  tx(h, obj) { if (!h) return; try { h.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (e) { /* socket gone */ } }
  to(p, obj) { if (p && p.handle) this.tx(p.handle, obj); }
  all(obj, exceptId) { const s = JSON.stringify(obj); for (const p of this.players.values()) if (p.handle && p.id !== exceptId) this.tx(p.handle, s); }
  reject(h, code, extra) { this.tx(h, { t: 'err', code, room: this.id, ...(extra || {}) }); try { h.close(4000, code); } catch (e) { /* */ } return { ok: false, code }; }

  pub(p) { return { id: p.id, n: p.name, c: p.car, k: p.col, o: p.out, s: p.score, a: p.handle ? 0 : 1, m: p.mods || [-1, -1, ''], l: p.likes || 0, b: p.hideB ? '' : p.badge || '', d: p.dev ? 1 : 0, lv: p.lv || 0, cr: p.hideC ? '' : p.crew || '', pt: p.plot === undefined || p.plot === null ? -1 : p.plot, vo: p.voice || 0, u: p.uid ? p.uname || '' : '' }; }
  outVal(o) { const f = (c, d) => { c = Number(c); return Number.isInteger(c) && c >= 0 && c <= 0xffffff ? c : d; }; o = o || {}; return [f(o.jk, 0x3a86ff), f(o.pn, 0x222233), f(o.sk, 0xc68642)]; }
  info() { return { id: this.id, kind: this.kind, max: this.max, code: this.code, host: this.hostId, n: this.count }; }

  // ------------------------------------------------------------------ join / leave
  /** q = { kind:'public'|'private', code, create, token, name, car, col } */
  join(h, q) {
    q = q || {};
    if (Number(q.ban) > this.now) return this.reject(h, 'modban', { until: Number(q.ban), why: q.banm || '' });   // suspended by the developer (checked by the Worker)
    if (q.dupe) { this.tx(h, { t: 'dup' }); try { h.close(4002, 'replaced'); } catch (e) { /* */ } return { ok: false, code: 'dup' }; }
    if (q.uid && this.modOut.get(q.uid) > this.now) return this.reject(h, 'modkick', { until: this.modOut.get(q.uid) });
    if (!this.kind) {
      if (q.kind === 'private') {
        if (!q.create) return this.reject(h, 'nolobby');
        this.kind = 'private'; this.max = LIMITS.PRIVATE_MAX; this.code = this.id.replace(/^priv-/, '');
      } else if (q.kind === 'public') {
        this.kind = 'public'; this.max = LIMITS.PUBLIC_MAX;
      } else if (q.kind === 'meet') {   // Car Meet: a relaxed room for showing off cars, no races / challenges / jobs
        this.kind = 'meet'; this.max = LIMITS.PUBLIC_MAX;
      } else return this.reject(h, 'bad');
    } else {
      if (q.create) return this.reject(h, 'exists');
      if (q.kind !== this.kind) return this.reject(h, 'bad');
    }
    const token = /^[A-Za-z0-9_-]{8,64}$/.test(q.token || '') ? q.token : null;
    if (token && this.banned.has(token)) return this.reject(h, 'banned');

    let p = token ? [...this.players.values()].find(x => x.token === token) : null, resume = false;
    if (p) {
      // same identity connecting again: the newest connection wins, the old one is closed
      if (p.handle && p.handle !== h) {
        const old = p.handle; this.sockets.delete(old); p.handle = null;
        this.tx(old, { t: 'dup' }); try { old.close(4002, 'replaced'); } catch (e) { /* */ }
      }
      resume = true;
      const nm = cleanName(q.uname || q.name), had = p.uname || p.wanted || p.name;   // renamed since the last connection
      if ((q.uname || q.name) && nm !== had) { p.name = ''; p.name = this.uniqueName(nm); p.wanted = nm; if (q.uname) p.uname = nm; }
      if (q.uid) { p.badge = q.badge ? String(q.badge).slice(0, 8) : null; p.dev = !!q.dev; p.lv = Math.max(0, Math.min(999, Number(q.lv) || 0)); p.crew = q.crew ? String(q.crew).replace(/[^A-Z0-9]/g, '').slice(0, 4) : ''; }   // badge / developer tag may have changed since the last connection
    } else {
      // the same account joining again from another tab or device replaces its old session (keeps the name and frees the garage plot)
      if (q.uid) for (const o of [...this.players.values()]) if (o.uid && o.uid === q.uid) { if (o.handle) { const old = o.handle; this.sockets.delete(old); o.handle = null; this.tx(old, { t: 'dup' }); try { old.close(4002, 'replaced'); } catch (e) { /* */ } } this.removePlayer(o, 'left'); }
      if (this.count >= this.max) return this.reject(h, 'full');
      p = {
        id: this.nextId++, token, uid: q.uid || null, badge: q.badge ? String(q.badge).slice(0, 8) : null, dev: !!q.dev, lv: Math.max(0, Math.min(999, Number(q.lv) || 0)), crew: q.crew ? String(q.crew).replace(/[^A-Z0-9]/g, '').slice(0, 4) : '', evLikes: 0, wanted: cleanName(q.uname || q.name), name: this.uniqueName(cleanName(q.uname || q.name)), uname: q.uname ? cleanName(q.uname) : '', gift: !!q.gift, car: this.carIdx(q.car, q), col: this.colVal(q.col), out: this.outVal(q), mods: this.modsFrom([q.sc, q.rm, q.pl].concat(String(q.ex || '').split(',').slice(0, 7))), likes: 0, likedBy: new Set(),
        chatAt: 0, lastChat: '', handle: null, lastSeen: 0, ghostUntil: 0, score: 0, jobs: 0, joinedAt: this.now,
        x: 0, z: 0, y: 0, v: 0, f: 0, w: 0, lastT: 0, lastStateAt: 0, hadState: false, pendingTp: null, strikes: 0,
        act: null, offers: null, lastCrash: 0, msgTokens: 30, msgAt: this.now,
      };
      const sp = this.pickSpawn();
      Object.assign(p, { x: sp.x, z: sp.z, y: sp.y, spawnIdx: sp.i });
      p.pendingTp = { x: sp.x, z: sp.z, until: this.now + 4000 };
      p.spawn = { x: sp.x, z: sp.z, y: sp.y };
      this.players.set(p.id, p);
    }
    if (q.uid) p.muteUntil = Number(q.mute) || 0;
    // back after a lost connection: the car kept driving meanwhile, so it may be that much further away
    p.bud = resume && p.lastT ? maxSpeed(p.car) * Math.min(60, (this.now - p.lastT) / 1000) + 40 : 40;
    p.handle = h; p.lastSeen = this.now; p.lastT = this.now; this.sockets.set(h, p);
    if (!this.hostId || !this.players.has(this.hostId)) this.hostId = p.id;
    if (!resume) p.joinedAt = this.now;

    this.tx(h, {
      t: 'w', you: p.id, resume, lobby: this.info(), players: [...this.players.values()].filter(x => !x.gone || x === p).map(x => this.pub(x)),
      data: clientData(), spawn: p.spawn || { x: p.x, z: p.z, y: p.y }, s: this.now, races: this.raceList(),
      boards: this.board, act: this.actSummary(p),
    });
    this.snapAll = true;
    if (p.gone) this.back(p); else if (!resume) this.all({ t: 'join', p: this.pub(p) }, p.id); else this.all({ t: 'pl', p: this.pub(p) }, p.id);
    if (this.ev) this.to(p, this.evMsg());
    this.reportCount();
    this.startTimer();
    return { ok: true, id: p.id, resume };
  }

  carIdx(c, p) { c = Number(c); if (!(Number.isInteger(c) && c >= 0 && c < CAR_COUNT) || (c === DEV_IDX && !p.dev) || (c === GIFT_IDX && !p.dev && !p.gift)) return 0; return c; }   // the Developer Car and the secret gift car only for accounts that really have them
  // paint / rim: -1 = stock. Plate: 8 chars max, letters, digits, space, dash.
  modVal(c) { c = Number(c); return Number.isInteger(c) && c >= 0 && c <= 0xffffff ? c : -1; }
  plateVal(t) { return String(t || '').toUpperCase().replace(/[^A-Z0-9 -]/g, '').slice(0, 8); }
  modsFrom(m) { m = Array.isArray(m) ? m : []; const n = (v, mx) => { v = Math.floor(Number(v) || 0); return v >= 0 && v <= mx ? v : 0; };
    return [this.modVal(m[0]), this.modVal(m[1]), this.plateVal(m[2]), n(m[3], 3), n(m[4], 4), n(m[5], 3), (d => (d > 4 && d < 11 ? (d === 5 ? 5 : 0) : d))(n(m[6], 22)), this.modVal(m[7]), n(m[8], 100), n(m[9], 7)]; }
  colVal(c) { c = Number(c); return Number.isInteger(c) && c >= 0 && c <= 0xffffff ? c : 0xff0818; }
  uniqueName(n) {
    const used = new Set([...this.players.values()].map(p => p.name.toLowerCase()));
    if (!used.has(n.toLowerCase())) return n;
    for (let i = 2; i < 100; i++) { const c = (n.slice(0, 13) + ' ' + i); if (!used.has(c.toLowerCase())) return c; }
    return n.slice(0, 10) + Math.floor(this.env.random() * 1000);
  }
  pickSpawn() {
    const list = this.kind === 'meet' ? MEET_BAYS : SPAWNS, taken = new Set([...this.players.values()].map(p => p.spawnIdx));
    let i = 0; while (taken.has(i) && i < list.length - 1) i++;
    return { ...list[i % list.length], i };
  }

  /** socket closed: keep the identity for a grace period so the player can reconnect */
  close(h, code) {
    const p = this.sockets.get(h); if (!p) return;
    this.sockets.delete(h);
    if (p.handle === h) { p.handle = null; p.awayAt = this.now; p.ghostUntil = this.now + (code === 1001 ? LIMITS.SHUT_MS : LIMITS.GHOST_MS); if (!p.gone) this.all({ t: 'pl', p: this.pub(p) }); }   // 1001 = the page itself was closed
  }
  /** nothing heard for a few seconds: the others see the player leave at once, but his place is kept until ghostUntil, so he can come straight back */
  away(p, since) {
    p.gone = true; this.all({ t: 'leave', id: p.id, why: 'away' }, p.id); this.reportCount(); this.noteOff(p, since, p.handle ? 5000 : 300);
    if (this.hostId === p.id && [...this.players.values()].some(q => q.handle && !q.gone)) { p.wasHost = true; this.migrateHost(); }
  }
  back(p) {
    p.gone = false; this.all({ t: 'join', p: this.pub(p), re: 1 }, p.id); this.reportCount(); this.snapAll = true;
    if (p.wasHost) { p.wasHost = false; if (this.kind === 'private') { this.hostId = p.id; this.all({ t: 'host', id: p.id }); } }
  }
  /** friends see it too. slack: how much later than the last sign of life here the last report of the game may have come */
  noteOff(p, since, slack) { if (p.uid) { try { this.env.offline(p.uid, since, slack); } catch (e) { /* */ } } }

  // ------------------------------------------------------------------ name, level, badge and crew tag over the cars
  /** asks the database again and tells everybody what changed, so nobody has to leave and come back. Browsers can only ask for it, never say what stands there */
  async refreshTags(list) {
    const ps = list.filter(p => p.uid && this.players.get(p.id) === p); if (!this.env.tags || this.rfBusy || !ps.length) return;
    this.rfBusy = true; for (const p of ps) { p.rfWant = false; p.rfAt = this.now; }
    try {
      const got = await this.env.tags(ps.map(p => p.uid));
      for (const p of ps) {
        const g = got && got.get(p.uid); if (!g || this.players.get(p.id) !== p) continue;
        const lv = Math.max(0, Math.min(999, Number(g.lv) || 0)), badge = g.badge ? String(g.badge).slice(0, 8) : null, crew = String(g.crew || '').replace(/[^A-Z0-9]/g, '').slice(0, 4), un = g.name ? cleanName(g.name) : p.uname;
        if (lv === (p.lv || 0) && badge === (p.badge || null) && crew === (p.crew || '') && un === p.uname && !!g.dev === !!p.dev) continue;
        p.lv = lv; p.badge = badge; p.crew = crew; p.dev = !!g.dev; if (un !== p.uname) { p.uname = un; p.name = this.uniqueName(un); }
        if (!p.gone) this.all({ t: 'pl', p: this.pub(p) });
      }
    } catch (e) { /* the next look brings it */ } finally { this.rfBusy = false; }
  }
  /** something that gives XP was just written for this player */
  wantTags(p) { if (p) p.rfWant = true; }

  drop(h, reason) { const p = this.sockets.get(h); this.close(h); try { h.close(4003, reason || 'timeout'); } catch (e) { /* */ } return p; }

  removePlayer(p, why) {
    this.leaveActivity(p, 'left');
    this.players.delete(p.id);
    if (p.handle) { this.sockets.delete(p.handle); }
    if (!p.gone) this.all({ t: 'leave', id: p.id, why: why || 'left' });
    if (this.hostId === p.id) this.migrateHost();
    this.reportCount();
    if (this.players.size === 0) this.resetState();
  }

  migrateHost() {
    const next = [...this.players.values()].filter(p => p.handle && !p.gone).sort((a, b) => a.joinedAt - b.joinedAt || a.id - b.id)[0]
      || [...this.players.values()][0];
    this.hostId = next ? next.id : 0;
    if (next) this.all({ t: 'host', id: next.id });
  }

  reportCount() {
    if (this.kind !== 'public') return;
    if (this.lastReported === this.count && this.count !== 0) return;
    this.lastReported = this.count;
    try { this.env.report(this.id, this.count); } catch (e) { /* */ }
  }

  // ------------------------------------------------------------------ incoming messages
  message(h, raw) {
    const p = this.sockets.get(h); if (!p) return;
    if (typeof raw !== 'string' || raw.length > 8192) return;
    let m; try { m = JSON.parse(raw); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    if (m.t !== 'vs' && raw.length > 2048) return;
    const t = this.now; p.lastSeen = t; if (m.t === 'bye') { this.removePlayer(p, 'left'); try { h.close(1000, 'bye'); } catch (e) { /* */ } return; }   // left on purpose: gone at once
    if (m.t === 'hid') { p.hid = Number(m.m) === 2 ? 2 : Number(m.m) === 1 ? 1 : 0; p.hidAt = t; if (!p.hid && p.gone) this.back(p); return; }   // the page is in the background: 2 = a phone was put away, 1 = another tab or window on a computer
    if (m.t === 's' && p.hid) p.hid = 0; if (p.gone && !p.hid) this.back(p);
    if (m.t === 'vs') {   // voice chat hand-shake: its own allowance (a few dozen small messages per connection)
      p.vsTokens = Math.min(80, (p.vsTokens === undefined ? 80 : p.vsTokens) + (t - (p.vsAt || t)) / 1000 * 25); p.vsAt = t;
      if (p.vsTokens < 1) return; p.vsTokens--;
      const tg = this.players.get(Number(m.to)); if (!tg || tg === p || !p.voice || !m.d || typeof m.d !== 'object') return;
      const k = m.d.k; if (k !== 'o' && k !== 'a' && k !== 'i' && k !== 'x' && k !== 'r' && k !== 'w') return;
      if (k !== 'x' && k !== 'r' && !tg.voice) return;
      if (k === 'o' && p.voice !== 1 && tg.voice !== 1) return;   // two listeners have nothing to send each other
      return this.to(tg, { t: 'vs', from: p.id, d: m.d });
    }
    if (m.t === 'va') {   // voice through the lobby: only for pairs whose networks do not allow a direct connection. Near players only, never while muted
      p.vaTokens = Math.min(24, (p.vaTokens === undefined ? 24 : p.vaTokens) + (t - (p.vaAt || t)) / 1000 * 15); p.vaAt = t;
      if (p.vaTokens < 1 || p.voice !== 1 || p.muteUntil > t || typeof m.d !== 'string' || m.d.length > 1600 || !Array.isArray(m.to)) return; p.vaTokens--;
      for (const id of m.to.slice(0, 8)) { const q = this.players.get(Number(id)); if (q && q !== p && q.handle && q.voice && dist(p.x, p.z, q.x, q.z) < 120) this.to(q, { t: 'va', from: p.id, d: m.d }); }
      return;
    }
    if (m.t !== 's') { // token bucket for everything except the position stream
      p.msgTokens = Math.min(30, p.msgTokens + (t - p.msgAt) / 1000 * 12); p.msgAt = t;
      if (p.msgTokens < 1) return; p.msgTokens--;
    }
    if (this.kind === 'meet' && /^(cp_start|race_create|race_join|race_leave|race_start|job_offer|job_accept)$/.test(m.t)) { if (m.t !== 'job_offer') this.err(p, 'meet', 'Races and jobs are not part of the Car Meet'); return; }
    switch (m.t) {
      case 's': return this.onState(p, m);
      case 'p': return this.to(p, { t: 'q', c: num(m.c), s: t });
      case 'rsp': {   // the player pressed "respawn on road": accept a short hop WITHOUT failing the activity or touching progress
        const x = num(m.x), z = num(m.z);
        if (x === null || z === null || Math.abs(x) > MAP_HALF || Math.abs(z) > MAP_HALF) return;
        if (this.now - (p.lastRsp || 0) < 1000 || (p.act && dist(x, z, p.x, p.z) > 80)) return;
        if (dist(x, z, p.x, p.z) > 80) p.jumpAt = this.now;
        p.lastRsp = this.now; p.x = r2(x); p.z = r2(z); p.v = 0; p.pendingTp = null; return;
      }
      case 'like': {   // Car Meet: like another player's car (once per player)
        if (this.kind !== 'meet') return;
        const t = this.players.get(Number(m.id)); if (!t || t === p || t.likedBy.has(p.id)) return;
        t.likedBy.add(p.id); t.likes = t.likedBy.size; if (this.ev && this.ev.kind === 'likes') t.evLikes++; if (t.uid) Promise.resolve(this.env.progress(t.uid, 'likes', 1)).catch(() => {});
        return this.all({ t: 'lk', id: t.id, n: t.likes, by: p.name });
      }
      case 'photo': {   // Car Meet: call a photo moment for everybody (45 s cooldown per room)
        if (this.kind !== 'meet' || this.now - (this.lastPhoto || 0) < 45000) return;
        this.lastPhoto = this.now; return this.all({ t: 'phs', n: p.name });
      }
      case 'car': p.mods = this.modsFrom(m.m); p.car = this.carIdx(m.ci, p); p.col = this.colVal(m.col); p.out = this.outVal(m); return this.all({ t: 'pl', p: this.pub(p) });
      case 'vis': { const a = !!m.b, b = !!m.c; if (a === !!p.hideB && b === !!p.hideC) return; p.hideB = a; p.hideC = b; return this.all({ t: 'pl', p: this.pub(p) }); }   // the player chose to hide the badge / crew tag
      case 'chat': return this.onChat(p, m);
      case 'gar': if (this.now - (p.garAt || 0) < 1500) return; p.garAt = this.now; return this.all({ t: 'gar', id: p.id }, p.id);
      case 'rf': p.rfWant = true; if (this.now - (p.rfAt || 0) > 1200) this.refreshTags([p]); return;   // the game noticed a new level, badge or crew: look it up now
      case 'vo': { let v = m.on === 2 ? 2 : m.on ? 1 : 0; if (v === 1 && p.muteUntil > this.now) { this.mutedErr(p); v = 2; } if (v === (p.voice || 0)) return; p.voice = v; /* 1 = talking (mic on), 2 = listening only */ return this.all({ t: 'pl', p: this.pub(p) }); }
      case 'plot': {   // Car Meet: claim one of the 16 garages (or -1 to give yours back)
        if (this.kind !== 'meet') return;
        const i = Math.floor(Number(m.i));
        if (i === -1) { p.plot = null; return this.all({ t: 'pl', p: this.pub(p) }); }
        if (!(i >= 0 && i < 16)) return;
        for (const o of this.players.values()) if (o !== p && o.plot === i) return this.err(p, 'taken', 'That garage was just claimed by ' + o.name);
        p.plot = i; return this.all({ t: 'pl', p: this.pub(p) });
      }
      case 'ev_now': if (p.dev && !this.ev && this.kind !== 'private') this.startEvent(this.now); return;   // verified developer can start an event right away
      case 'c': return this.registerCrash(p);
      case 'cp_start': return this.cpStart(p, m);
      case 'act_leave': return this.leaveActivity(p, 'quit');
      case 'race_create': return this.raceCreate(p, m);
      case 'race_join': return this.raceJoin(p, m);
      case 'race_leave': return this.leaveActivity(p, 'quit');
      case 'race_start': return this.raceStart(p);
      case 'race_cancel': return this.raceCancel(p);
      case 'job_offer': return this.jobOffer(p, m);
      case 'job_accept': return this.jobAccept(p, m);
      case 'kick': return this.kick(p, m);
    }
  }

  err(p, code, msg) { this.to(p, { t: 'err', code, msg }); }

  // ------------------------------------------------------------------ text chat (relayed to everyone in the lobby, sender included)
  onChat(p, m) {
    if (typeof m.m !== 'string') return;
    // strip control / zero-width / bidi-override characters, collapse spaces, cap length
    const txt = m.m.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!txt) return;
    if (p.muteUntil > this.now) return this.mutedErr(p);
    const clean = cleanChat(txt), t = this.now;
    if (t - p.chatAt < 700) return this.err(p, 'slow', 'Slow down a little');
    if (txt === p.lastChat && t - p.chatAt < 4000) return;
    p.chatAt = t; p.lastChat = txt;
    this.all({ t: 'chat', id: p.id, n: p.name, k: p.col, m: clean, b: p.hideB ? '' : p.badge || '', d: p.dev ? 1 : 0, cr: p.hideC ? '' : p.crew || '' });
  }

  // ------------------------------------------------------------------ position validation
  onState(p, m) {
    const t = this.now;
    const x = num(m.x), z = num(m.z), y0 = num(m.y), v = num(m.v);
    if (x === null || z === null || y0 === null || v === null) return;
    // rate limit: 15 a second on average. A bunch that lag delivers all at once is accepted, so the newest position always counts
    p.rl = Math.max(p.rl || 0, t - 1500) + 66; if (p.rl > t + 100) { p.rl -= 66; return; }
    const y = Math.atan2(Math.sin(y0), Math.cos(y0));   // a heading is an angle, however many times the car has turned round
    const strict = !!p.act;   // positions are only corrected while something is at stake (race, challenge, job); free driving and the Car Meet are never pulled back
    if (Math.abs(x) > MAP_HALF || Math.abs(z) > MAP_HALF) { if (strict) return this.rollback(p, 'bounds'); return; }

    // a server ordered teleport is in flight: ignore stale positions until the client arrives
    let arrived = false;
    if (p.pendingTp) {
      const tp = p.pendingTp;
      if (dist(x, z, tp.x, tp.z) < 25) { p.pendingTp = null; arrived = true; }
      else if (t < tp.until) { p.lastStateAt = t; return; }
      else { p.pendingTp = null; if (strict) return this.rollback(p, 'teleport'); arrived = true; p.jumpAt = t; }
    }
    // distance allowance: it grows with real time at the car's top speed and is spent by driving. Lag that delays messages and then
    // delivers them all at once is fine (the average is what counts), moving faster than the car can is not.
    const vm = maxSpeed(p.car), bank = vm * 8 + 40, d = dist(x, z, p.x, p.z);
    p.bud = Math.max(p.bud || 0, Math.min(bank, (p.bud || 0) + vm * Math.max(0, t - p.lastT) / 1000)); p.lastT = t;
    if (!arrived && p.hadState && d > p.bud + 12) {
      p.strikes++;
      if (strict) { this.failActivity(p, 'invalid movement'); return this.rollback(p, 'speed'); }
      p.jumpAt = t;
    }
    p.bud = arrived ? 40 : Math.max(0, Math.min(bank, p.bud) - d);
    const prevX = p.x, prevZ = p.z, prevV = p.v;
    p.hadState = true; p.lastStateAt = t; p.lastT = t;
    p.x = r2(x); p.z = r2(z); p.y = Math.round(y * 1000) / 1000; p.l = r2(clamp(num(m.l) ?? 0, -40, 40)); p.r = r2(clamp(num(m.r) ?? 0, -5, 5));
    { let c = num(m.c); if (c === null || c > t + 250 || c < t - 4000) c = t; c = Math.round(c); p.st = p.st && c <= p.st ? p.st + 1 : c; p.dn = true; }   // the moment it happened, by the sender's synced clock
    p.v = r2(clamp(v, -40, maxSpeed(p.car)));
    p.f = (m.f | 0) & 15; p.w = r2(clamp(num(m.w) ?? 0, -1, 1));
    // crash inferred from a sudden loss of speed (so the "no crash" bonus cannot be claimed by simply not reporting)
    if (prevV - p.v > 15 && prevV > 8) this.registerCrash(p);
    this.progress(p, prevX, prevZ);
    if (this.ev && this.ev.kind === 'dash' && this.now >= this.ev.goAt && dist(p.x, p.z, this.ev.x, this.ev.z) < DASH_R && !(p.jumpAt >= this.ev.goAt - 5000)) this.endEvent(p);   // a car that jumped during the dash cannot win it
  }

  rollback(p, why) {
    this.to(p, { t: 'rb', why, x: p.x, z: p.z, y: p.y });
    p.pendingTp = { x: p.x, z: p.z, until: this.now + 2000 };
  }

  teleport(p, g) {
    p.x = g.x; p.z = g.z; p.y = g.y; p.v = p.l = p.r = 0; p.hadState = true; p.bud = 40; p.st = Math.max((p.st || 0) + 1, Math.round(this.now)); p.dn = true;
    p.pendingTp = { x: g.x, z: g.z, until: this.now + 3000 };
  }

  registerCrash(p) {
    const t = this.now; if (t - p.lastCrash < 1500) return; p.lastCrash = t;
    if (p.act && p.act.type === 'job') { p.act.crashes = (p.act.crashes || 0) + 1; this.to(p, { t: 'jp', crashes: p.act.crashes }); }
  }

  // ------------------------------------------------------------------ activities (generic)
  actSummary(p) {
    const a = p.act; if (!a) return null;
    if (a.type === 'cp') return { type: 'cp', route: a.route, idx: a.idx, state: a.state, goAt: a.goAt, limit: a.limit };
    if (a.type === 'race') { const r = this.races.get(a.id); return r ? { type: 'race', race: r.id, route: r.route, state: r.state, goAt: r.goAt } : null; }
    if (a.type === 'job') return { type: 'job', job: this.jobView(a) };
    return null;
  }

  leaveActivity(p, why) {
    const a = p.act; if (!a) return;
    if (a.type === 'race') {
      const r = this.races.get(a.id);
      if (r) this.raceMemberLeft(r, p, why);
    } else if (a.type === 'cp') {
      this.to(p, { t: 'cf', route: a.route, why: why === 'quit' ? 'quit' : why });
    } else if (a.type === 'job') {
      this.to(p, { t: 'jf', why: why === 'quit' ? 'cancelled' : why });
    }
    p.act = null; p.offers = null;
  }

  failActivity(p, why) {
    const a = p.act; if (!a) return;
    if (a.type === 'cp') { this.to(p, { t: 'cf', route: a.route, why }); p.act = null; }
    else if (a.type === 'job') { this.to(p, { t: 'jf', why }); p.act = null; }
    else if (a.type === 'race') { const r = this.races.get(a.id); if (r && r.state !== 'open') this.raceMemberLeft(r, p, why); }
  }

  /** per accepted state update: checkpoints, finish lines, pickups, drop-offs */
  progress(p, px, pz) {
    const a = p.act; if (!a) return;
    const t = this.now;
    if (a.type === 'cp') this.cpProgress(p, a, px, pz, t);
    else if (a.type === 'race') this.raceProgress(p, px, pz, t);
    else if (a.type === 'job') this.jobProgress(p, a, t);
  }

  // ------------------------------------------------------------------ boards
  boardAdd(key, name, time) {
    const b = this.board[key] || (this.board[key] = []);
    const i = b.findIndex(e => e.n === name);
    if (i >= 0) { if (b[i].t <= time) return { rank: i + 1, pb: false }; b.splice(i, 1); }
    b.push({ n: name, t: time }); b.sort((a, c) => a.t - c.t); if (b.length > 10) b.length = 10;
    return { rank: b.findIndex(e => e.n === name) + 1, pb: true };
  }
  boardRank(key, name) { const b = this.board[key] || []; return b.findIndex(e => e.n === name) + 1; }
  submitGlobal(p, key, time) {
    Promise.resolve(this.env.submitScore(key, { n: p.name, t: time })).then(top => {
      if (Array.isArray(top)) this.to(p, { t: 'gb', key, top });
    }).catch(() => {});
  }

  // ------------------------------------------------------------------ timed checkpoint challenges
  cpStart(p, m) {
    const r = ROUTE_BY_ID[m.route]; if (!r || r.type !== 'challenge') return this.err(p, 'bad', 'Unknown challenge');
    if (p.act && p.act.type !== 'job') return this.err(p, 'busy', 'Finish or leave your current activity first');
    if (p.act) this.leaveActivity(p, 'cancelled');
    const t = this.now, g = gridSlot(r, 0);
    p.act = { type: 'cp', route: r.id, idx: 0, state: 'cd', goAt: t + CD_SOLO_MS, t0: 0, limit: r.limit * 1000 };
    this.teleport(p, g);
    this.to(p, { t: 'cb', route: r.id, start: g, goAt: p.act.goAt, limit: r.limit, s: t });
  }

  cpProgress(p, a, px, pz, t) {
    const r = ROUTE_BY_ID[a.route];
    if (a.state === 'cd') {
      if (t < a.goAt) return;
      a.state = 'run'; a.t0 = a.goAt;
    }
    if (t - a.t0 > a.limit) return this.failActivity(p, 'time');
    for (let guard = 0; guard < 2 && a.idx < r.cps.length; guard++) {
      const c = r.cps[a.idx];
      if (segDist(px, pz, p.x, p.z, c[0], c[1]) > CP_RADIUS) break;
      a.idx++;
      this.to(p, { t: 'cp', idx: a.idx, el: t - a.t0 });
    }
    if (a.idx >= r.cps.length) {
      const time = t - a.t0, key = r.id;
      const { rank, pb } = this.boardAdd(key, p.name, time);
      this.to(p, { t: 'cd', route: r.id, time, rank, pb, top: this.board[key], limit: a.limit });
      this.submitGlobal(p, key, time);
      p.score += 10 * r.diff; this.all({ t: 'pl', p: this.pub(p) });
      p.act = null;
    }
  }

  // ------------------------------------------------------------------ races
  raceList() {
    return [...this.races.values()].map(r => {
      const h = this.players.get(r.host);
      return { id: r.id, route: r.route, laps: r.laps, state: r.state, host: r.host, hn: h ? h.name : '?', n: r.members.length, max: LIMITS.RACE_MAX };
    });
  }
  pushRaces() { this.all({ t: 'races', list: this.raceList() }); }

  raceCreate(p, m) {
    const rt = ROUTE_BY_ID[m.route]; if (!rt || rt.type !== 'race') return this.err(p, 'bad', 'Unknown race route');
    if (this.kind === 'private' && p.id !== this.hostId) return this.err(p, 'hostonly', 'Only the lobby host can create races here');
    if (p.act) return this.err(p, 'busy', p.act.type === 'job' ? 'Finish your delivery first' : 'Finish or leave your current activity first');
    const laps = rt.circuit ? clamp(Math.round(Number(m.laps) || rt.laps), 1, rt.maxLaps) : 1;
    const r = { id: 'r' + (++this.raceSeq), route: rt.id, laps, host: p.id, state: 'open', members: [], goAt: 0, t0: 0, endsAt: 0, finished: 0 };
    this.races.set(r.id, r);
    this.raceAdd(r, p);
    this.pushRaces();
  }

  raceAdd(r, p) {
    r.members.push({ pid: p.id, slot: r.members.length, idx: 0, lap: 1, fin: null, dnf: false, pen: 0, jump: false, grid: null });
    p.act = { type: 'race', id: r.id };
    this.to(p, { t: 'rj', race: r.id, route: r.route, laps: r.laps, host: r.host });
  }

  raceJoin(p, m) {
    const r = this.races.get(m.race); if (!r) return this.err(p, 'gone', 'That race no longer exists');
    if (r.state !== 'open') return this.err(p, 'started', 'That race has already started');
    if (r.members.length >= LIMITS.RACE_MAX) return this.err(p, 'full', 'Race is full (8 drivers)');
    if (p.act) { if (p.act.type === 'race' && p.act.id === r.id) return; return this.err(p, 'busy', p.act.type === 'job' ? 'Finish your delivery first' : 'Finish or leave your current activity first'); }
    this.raceAdd(r, p);
    this.raceNote(r, { t: 'rm', race: r.id, members: this.raceMembers(r) });
    this.pushRaces();
  }

  raceMembers(r) { return r.members.map(m => { const q = this.players.get(m.pid); return { id: m.pid, n: q ? q.name : '?' }; }); }
  raceNote(r, obj) { const s = JSON.stringify(obj); for (const m of r.members) { const q = this.players.get(m.pid); if (q && q.handle) this.tx(q.handle, s); } }

  raceStart(p) {
    const a = p.act; const r = a && a.type === 'race' ? this.races.get(a.id) : null;
    if (!r) return this.err(p, 'bad', 'You are not in a race lobby');
    if (r.host !== p.id && !(this.kind === 'private' && p.id === this.hostId)) return this.err(p, 'hostonly', 'Only the race host can start it');
    if (r.state !== 'open') return;
    const rt = ROUTE_BY_ID[r.route], t = this.now;
    r.state = 'cd'; r.goAt = t + CD_RACE_MS;
    for (const m of r.members) {
      const q = this.players.get(m.pid); if (!q) continue;
      m.grid = gridSlot(rt, m.slot);
      this.teleport(q, m.grid);
      this.to(q, { t: 'rg', race: r.id, route: r.route, laps: r.laps, slot: m.slot, pos: m.grid, goAt: r.goAt, s: t, members: this.raceMembers(r) });
    }
    this.pushRaces();
  }

  /** the host calls the race off before the start: everybody who joined goes back to free roam */
  raceCancel(p) {
    const r = p.act && p.act.type === 'race' ? this.races.get(p.act.id) : null;
    if (!r || r.state !== 'open') return this.err(p, 'gone', 'There is no open race to cancel');
    if (r.host !== p.id && !(this.kind === 'private' && p.id === this.hostId)) return this.err(p, 'hostonly', 'Only the race host can cancel it');
    for (const m of r.members) { const q = this.players.get(m.pid); if (q && q.act && q.act.type === 'race' && q.act.id === r.id) { q.act = null; this.to(q, { t: 'rl', race: r.id, why: 'cancelled', by: p.name }); } }
    this.races.delete(r.id); this.pushRaces();
  }

  raceMemberLeft(r, p, why) {
    const m = r.members.find(x => x.pid === p.id); if (!m) return;
    if (r.state === 'open') {
      r.members.splice(r.members.indexOf(m), 1);
      r.members.forEach((x, i) => { x.slot = i; });
      if (r.members.length === 0) { this.races.delete(r.id); }
      else {
        if (r.host === p.id) r.host = r.members[0].pid;
        this.raceNote(r, { t: 'rm', race: r.id, members: this.raceMembers(r), host: r.host });
      }
      this.to(p, { t: 'rl', race: r.id, why });
      this.pushRaces();
    } else if (!m.fin) {
      m.dnf = true; this.to(p, { t: 'rl', race: r.id, why });
      p.act = null;
      this.raceCheckDone(r);
    }
  }

  raceProgress(p, px, pz, t) {
    const r = this.races.get(p.act.id); if (!r) return;
    const m = r.members.find(x => x.pid === p.id); if (!m) return;
    if (r.state === 'cd') {
      if (m.grid && !m.jump && dist(p.x, p.z, m.grid.x, m.grid.z) > RACE_FALSE_START_M && t < r.goAt) {
        m.jump = true; m.pen += RACE_PENALTY_S; this.to(p, { t: 'fs', pen: RACE_PENALTY_S });
      }
      return;
    }
    if (r.state !== 'run' || m.fin !== null || m.dnf) return;
    const rt = ROUTE_BY_ID[r.route], n = rt.cps.length;
    for (let guard = 0; guard < 2; guard++) {
      const c = rt.cps[m.idx];
      if (segDist(px, pz, p.x, p.z, c[0], c[1]) > CP_RADIUS) break;
      m.idx++;
      if (m.idx >= n) {
        if (m.lap >= r.laps) { return this.raceFinish(r, m, p, t); }
        m.lap++; m.idx = 0;
      }
    }
  }

  raceFinish(r, m, p, t) {
    m.fin = (t - r.t0) + m.pen * 1000;
    r.finished++;
    const place = r.finished;
    if (r.finished === 1) r.endsAt = t + RACE_TAIL_MS;
    const key = r.route + ':' + r.laps;
    const { pb } = this.boardAdd(key, p.name, m.fin);
    this.submitGlobal(p, key, m.fin);
    if (p.uid) Promise.resolve(this.env.raceDone(p.uid, key, m.fin)).then(() => this.wantTags(p)).catch(() => {});
    p.score += [30, 20, 15, 10, 8, 6, 5, 4][place - 1] || 3; this.all({ t: 'pl', p: this.pub(p) });
    this.raceNote(r, { t: 'rf', race: r.id, id: p.id, n: p.name, time: m.fin, place, pb });
    this.raceCheckDone(r);
  }

  raceOrder(r) {
    const rt = ROUTE_BY_ID[r.route];
    const key = (m) => {
      const q = this.players.get(m.pid);
      const c = rt.cps[Math.min(m.idx, rt.cps.length - 1)];
      return { m, q, d: q ? man([q.x, q.z], c) : 1e9 };
    };
    return r.members.map(key).sort((A, B) => {
      const a = A.m, b = B.m;
      if ((a.fin !== null) !== (b.fin !== null)) return a.fin !== null ? -1 : 1;
      if (a.fin !== null) return a.fin - b.fin;
      if (a.dnf !== b.dnf) return a.dnf ? 1 : -1;
      if (a.lap !== b.lap) return b.lap - a.lap;
      if (a.idx !== b.idx) return b.idx - a.idx;
      return A.d - B.d;
    });
  }

  raceCheckDone(r) {
    if (r.state !== 'run' && r.state !== 'cd') return;
    if (r.members.some(m => m.fin === null && !m.dnf)) return;
    this.raceResults(r);
  }

  raceResults(r) {
    const order = this.raceOrder(r);
    const res = order.map((o, i) => ({ id: o.m.pid, n: o.q ? o.q.name : '?', pos: i + 1, time: o.m.fin, dnf: o.m.fin === null, pen: o.m.pen }));
    const key = r.route + ':' + r.laps;
    this.raceNote(r, { t: 'rr', race: r.id, route: r.route, laps: r.laps, res, top: this.board[key] || [] });
    for (const m of r.members) { const q = this.players.get(m.pid); if (q && q.act && q.act.type === 'race' && q.act.id === r.id) q.act = null; }
    this.races.delete(r.id);
    this.pushRaces();
  }

  raceTick(r, t) {
    if (r.state === 'cd' && t >= r.goAt) {
      r.state = 'run'; r.t0 = r.goAt;
      this.raceNote(r, { t: 'rgo', race: r.id, s: t });
      this.pushRaces();
    }
    if (r.state === 'run') {
      if (r.endsAt && t > r.endsAt) { for (const m of r.members) if (m.fin === null) m.dnf = true; this.raceResults(r); return; }
      if (this.tickN % 2 === 0) {
        const o = this.raceOrder(r);
        this.raceNote(r, { t: 'rs', race: r.id, o: o.map(x => [x.m.pid, x.m.lap, x.m.idx, x.m.fin === null ? 0 : Math.round(x.m.fin), x.m.dnf ? 1 : 0]) });
      }
    }
    // a lobby whose members all vanished
    if (r.state === 'open' && r.members.length === 0) { this.races.delete(r.id); this.pushRaces(); }
  }

  // ------------------------------------------------------------------ delivery jobs
  jobOffer(p, m) {
    const d = DEPOTS.find(x => x.id === m.depot); if (!d) return this.err(p, 'bad', 'Unknown depot');
    if (dist(p.x, p.z, d.x, d.z) > 18) return this.err(p, 'far', 'Drive into the depot slowly to see jobs');
    if (p.act && p.act.type !== 'job') return this.err(p, 'busy', 'Finish or leave your current activity first');
    if (p.act) return this.to(p, { t: 'jo', depot: d.id, offers: [], active: this.jobView(p.act) });
    const offers = JOB_DIFF.map(df => this.makeOffer(d, df, p.car));
    p.offers = { depot: d.id, at: this.now, list: offers };
    this.to(p, { t: 'jo', depot: d.id, offers: offers.map(o => this.offerView(o)) });
  }

  makeOffer(depot, df, car) {
    const rnd = this.env.random;
    const pickAt = (pred) => { const c = ROAD_POINTS.filter(pred); return c.length ? c[Math.floor(rnd() * c.length)] : ROAD_POINTS[0]; };
    const pu = pickAt(q => { const d = man([depot.x, depot.z], q); return d >= 40 && d <= 150; });
    const dr = pickAt(q => { const d = man(pu, q); return d >= df.min && d <= df.max && man([depot.x, depot.z], q) > 60; });
    const dd = man(pu, dr);
    const pace = df.speed * Math.sqrt(((CARS[car] || CARS[0]).top || 150) / 150);   // a faster car gets less time
    const limit = Math.ceil(dd / pace + df.slack);   // includes the 2 seconds of unloading
    const base = Math.round((60 + dd * 0.9) * df.mult * 0.8);
    return { id: 'o' + Math.floor(rnd() * 1e9).toString(36), diff: df.id, dn: df.name, pu: { x: pu[0], z: pu[1] }, dr: { x: dr[0], z: dr[1] }, dist: dd, limit, base, bonus: df.bonus, mult: df.mult };
  }
  offerView(o) { return { id: o.id, diff: o.diff, dn: o.dn, pu: o.pu, dr: o.dr, dist: o.dist, limit: o.limit, base: o.base, bonus: o.bonus }; }
  jobView(a) { return { id: a.id, diff: a.diff, dn: a.dn, pu: a.pu, dr: a.dr, dist: a.dist, limit: a.limit, base: a.base, bonus: a.bonus, state: a.state, goAt: a.t0, crashes: a.crashes || 0 }; }

  jobAccept(p, m) {
    const of = p.offers; if (!of || this.now - of.at > JOB_OFFER_TTL) return this.err(p, 'gone', 'That offer expired');
    const o = of.list.find(x => x.id === m.offer); if (!o) return this.err(p, 'gone', 'That offer expired');
    if (p.act) return this.err(p, 'busy', 'Finish or leave your current activity first');
    p.act = { type: 'job', ...o, state: 'pickup', t0: 0, crashes: 0, acceptedAt: this.now };
    p.offers = null;
    this.to(p, { t: 'ja', job: this.jobView(p.act), s: this.now });
  }

  /** true once the car has stood still on the pad for 2 seconds */
  padHeld(p, a, at, t) {
    if (!(dist(p.x, p.z, at.x, at.z) < 10 && Math.abs(p.v) < 2)) { a.since = 0; return false; }
    if (!a.since) { a.since = t; this.to(p, { t: 'jp', hold: 1 }); }
    if (t - a.since < 2000) return false;
    a.since = 0; return true;
  }

  jobProgress(p, a, t) {
    if (a.state === 'pickup') {
      if (t - a.acceptedAt > JOB_OFFER_TTL) return this.failActivity(p, 'time');
      if (this.padHeld(p, a, a.pu, t)) {
        a.state = 'deliver'; a.t0 = t;
        this.to(p, { t: 'jp', state: 'deliver', goAt: t, s: t });
      }
    } else if (a.state === 'deliver') {
      const el = t - a.t0;
      if (el > a.limit * 1000) return this.failActivity(p, 'time');
      if (this.padHeld(p, a, a.dr, t)) {
        const frac = clamp(1 - el / (a.limit * 1000), 0, 1);
        const timeBonus = Math.round(a.base * 0.5 * frac), noCrash = a.crashes === 0 ? Math.round(a.bonus) : 0;
        const reward = a.base + timeBonus + noCrash;
        p.score += Math.round(reward / 10); p.jobs++;
        this.all({ t: 'pl', p: this.pub(p) });
        this.to(p, { t: 'jd', reward, base: a.base, timeBonus, noCrash, time: el, limit: a.limit * 1000, crashes: a.crashes, diff: a.diff, dn: a.dn });
        // signed-in players are paid by the server (D1 wallet), not by the browser
        if (p.uid && this.env.credit) Promise.resolve(this.env.credit(p.uid, Math.round(reward * 100), 'job', 'job:' + p.uid + ':' + this.now + ':' + p.jobs)).then(bal => { this.wantTags(p); if (bal !== null && bal !== undefined) this.to(p, { t: 'wal', cents: bal }); }).catch(() => { /* */ });
        p.act = null;
      }
    }
  }

  // ------------------------------------------------------------------ developer moderation: called only by the Worker after it verified the developer
  moderate(d) {
    let live = false; if (!d || !d.uid) return live;
    for (const p of [...this.players.values()]) {
      if (p.uid !== d.uid) continue; if (p.handle) live = true;
      if (d.act === 'replace') { const h = p.handle; if (h) { this.sockets.delete(h); p.handle = null; this.tx(h, { t: 'dup' }); try { h.close(4002, 'replaced'); } catch (e) { /* */ } } this.removePlayer(p, 'left'); continue; }   // joined with another device
      if (d.act === 'giftcar') { p.gift = true; continue; }   // bought the secret car while driving in this lobby
      this.to(p, { t: 'mod', k: d.act, id: d.id || 0, m: d.m || '', until: d.until || 0 });
      if (d.act === 'mute') { p.muteUntil = d.until; if (p.voice === 1) { p.voice = 2; this.all({ t: 'pl', p: this.pub(p) }); } }
      else if (d.act === 'unmute') p.muteUntil = 0;
      else if (d.act === 'kick' || d.act === 'ban') { const h = p.handle; if (d.act === 'kick') this.modOut.set(d.uid, this.now + 600000); this.removePlayer(p, 'kicked'); if (h) { this.sockets.delete(h); try { h.close(4004, 'kicked'); } catch (e) { /* */ } } }
    }
    return live;
  }
  mutedErr(p) { const m = Math.ceil((p.muteUntil - this.now) / 60000); return this.err(p, 'muted', 'You are muted by the developer' + (m > 527000 ? '.' : m > 2880 ? ' for ' + Math.ceil(m / 1440) + ' more days.' : m > 90 ? ' for ' + Math.ceil(m / 60) + ' more hours.' : ' for ' + m + ' more minute' + (m === 1 ? '.' : 's.'))); }

  // ------------------------------------------------------------------ host tools
  kick(p, m) {
    if (this.kind !== 'private') return this.err(p, 'nokick', 'Players cannot be removed from public lobbies or Car Meets');   // authoritative: public rooms never allow kicking, whoever asks
    if (p.id !== this.hostId) return this.err(p, 'hostonly', 'Only the host can do that');
    const q = this.players.get(Number(m.id)); if (!q || q.id === p.id) return;
    if (q.token) this.banned.add(q.token);
    const h = q.handle; this.tx(h, { t: 'kicked' });
    this.removePlayer(q, 'kicked');
    if (h) { this.sockets.delete(h); try { h.close(4004, 'kicked'); } catch (e) { /* */ } }
  }

  // ------------------------------------------------------------------ clock
  startTimer() { if (!this.timer && !this.env.noTimer) this.timer = setInterval(() => { try { if ((this.half = !this.half)) this.snap(false); else this.tick(); } catch (e) { console.error('tick', e); } }, TICK_MS / 2); }

  // positions: twenty times a second, only the cars that sent something new; everybody once a second
  snap(all) {
    if (!(this.connected > 0)) return; const t = this.now, rows = []; if (all) this.snapAll = false;
    for (const p of this.players.values()) if (p.handle && !p.gone && p.hadState && (all || p.dn)) { p.dn = false; rows.push([p.id, p.x, p.z, p.y, p.v, p.f, p.w, t - (p.st || p.lastStateAt), p.l || 0, p.r || 0]); }
    if (rows.length) this.all({ t: 'n', s: t, p: rows });
  }
  tick() {
    const t = this.now; this.tickN++;
    for (const p of [...this.players.values()]) {
      if (p.handle && t - p.lastSeen > LIMITS.ZOMBIE_MS) this.drop(p.handle, 'timeout');
      else if (!p.handle && t > p.ghostUntil) { if (!p.gone) this.noteOff(p, p.awayAt || t, 300); this.removePlayer(p, 'timeout'); continue; }
      if (!p.gone && !p.act) {   // somebody in a race or on a job keeps his car on the road a little longer
        const since = !p.handle ? p.awayAt || t : p.hid === 2 ? p.hidAt : p.lastSeen, lim = !p.handle || p.hid === 2 ? LIMITS.AWAY_MS : p.hid ? LIMITS.ZOMBIE_MS : LIMITS.QUIET_MS;
        if (t - since > lim) this.away(p, since);
      }
    }
    if (this.players.size === 0) return;
    for (const r of [...this.races.values()]) this.raceTick(r, t);
    for (const p of this.players.values()) {
      const a = p.act;
      if (!a) continue;
      if (a.type === 'cp') {
        if (a.state === 'cd' && t >= a.goAt) { a.state = 'run'; a.t0 = a.goAt; }
        if (a.state === 'run' && t - a.t0 > a.limit) this.failActivity(p, 'time');
      } else if (a.type === 'job' && a.state === 'deliver' && t - a.t0 > a.limit * 1000) this.failActivity(p, 'time');
    }
    this.snap(this.tickN % 10 === 0 || this.snapAll);
    if (this.tickN % 150 === 0 && this.kind === 'public') { this.lastReported = -1; this.reportCount(); }
    if (this.tickN % 5 === 0) { const all = this.tickN % 450 === 0, l = [...this.players.values()].filter(p => p.uid && p.handle && (all || (p.rfWant && t - (p.rfAt || 0) > 1200))); if (l.length) this.refreshTags(l); }   // asked for: at once; everybody: about once a minute
    if (this.tickN % 10 === 0) this.eventTick(t);
  }

  // ------------------------------------------------------------------ lobby events
  evMsg() { const e = this.ev; return { t: 'ev', id: e.id, kind: e.kind, x: e.x, z: e.z, goAt: e.goAt, ends: e.ends, prize: e.prize, s: this.now }; }
  eventTick(t) {
    if (this.kind === 'private') return;
    if (!this.ev) { if (!this.nextEv) this.nextEv = t + EV_MIN + this.env.random() * EV_SPAN; if (t >= this.nextEv && this.connected > 0) this.startEvent(t); return; }
    if (t > this.ev.ends) {
      if (this.ev.kind === 'likes') { let best = null; for (const p of this.players.values()) if (p.evLikes > 0 && (!best || p.evLikes > best.evLikes)) best = p; this.endEvent(best); }
      else this.endEvent(null);
    }
  }
  startEvent(t) {
    const id = ++this.evSeq;
    if (this.kind === 'meet') { for (const p of this.players.values()) p.evLikes = 0; this.ev = { id, kind: 'likes', x: 0, z: 0, goAt: t, ends: t + LIKES_MS, prize: LIKES_PRIZE }; }
    else { const pt = ROAD_POINTS[Math.floor(this.env.random() * ROAD_POINTS.length)]; this.ev = { id, kind: 'dash', x: pt[0], z: pt[1], goAt: t + 5000, ends: t + 5000 + DASH_MS, prize: DASH_PRIZE }; }
    this.all(this.evMsg());
  }
  endEvent(winner) {
    const e = this.ev; if (!e) return; this.ev = null; this.nextEv = this.now + EV_MIN + this.env.random() * EV_SPAN;
    if (!winner) return this.all({ t: 'eve', id: e.id, kind: e.kind });
    this.all({ t: 'evw', id: e.id, kind: e.kind, wid: winner.id, n: winner.name, prize: e.prize, likes: winner.evLikes || 0 });
    winner.score += 25; this.all({ t: 'pl', p: this.pub(winner) });
    if (winner.uid && this.env.credit) {
      Promise.resolve(this.env.credit(winner.uid, e.prize * 100, 'event', 'ev:' + this.id + ':' + e.id + ':' + this.now + ':' + winner.uid)).then(bal => { this.wantTags(winner); if (bal !== null && bal !== undefined) this.to(winner, { t: 'wal', cents: bal }); }).catch(() => {});
      Promise.resolve(this.env.progress(winner.uid, 'event', 1)).catch(() => {});
    }
  }

  /** stop timers (used by the test-suite and when the platform tears the room down) */
  dispose() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}

// family-friendly chat: common swear words are masked (the rest of the message is kept)
const BAD = ['fuck', 'shit', 'bitch', 'cunt', 'dick', 'pussy', 'asshole', 'bastard', 'slut', 'whore', 'nigger', 'nigga', 'faggot', 'retard', 'motherfucker', 'wanker', 'twat', 'cock', 'porn', 'rape'];
const BAD_RE = new RegExp('(' + BAD.map(w => w.split('').join('[^a-z0-9]{0,2}')).join('|') + ')', 'gi');
export function cleanChat(t) { return String(t).replace(BAD_RE, m => m[0] + '*'.repeat(Math.max(2, m.length - 1))); }
