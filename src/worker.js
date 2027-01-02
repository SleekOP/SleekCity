// Sleek City Online - Cloudflare Worker entry + Durable Objects.
// Free-plan friendly: only SQLite-backed Durable Objects, no KV/D1/R2, no paid bindings.
//
//   GET  /api/lobbies           -> public lobbies and how many players are inside
//   GET  /api/create            -> a fresh private room code
//   GET  /api/board?key=c1      -> global top 10 for a route (c1..c3, r1:3 ...)
//   WS   /ws/public[?exclude=pub-1,pub-2][&room=pub-3]   join a public lobby (auto-assigned)
//   WS   /ws/private/CODE[?create=1]                       create / join a private lobby
//
// Everything else is served as static files by the assets binding (free and unlimited).
import { Room } from './room.js';
import { Directory } from './directory.js';
import { handleApi, sessionUser, creditUser, badgeIcon, hasDevBadge, recordRace, recordProgress, levelForUid, tagsFor, crewTagFor, modStatus, noteRoom, noteOff, lastSeat, freeSeat, ownsGiftCar } from './api.js';

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,OPTIONS', 'access-control-allow-headers': '*' };
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS } });
const CODE_RE = /^[A-HJ-NP-Z2-9]{6}$/, PUB_RE = /^pub-\d{1,4}$/;
const ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I

function newCode() {
  const b = new Uint8Array(6); crypto.getRandomValues(b);
  return [...b].map(x => ALPHA[x % ALPHA.length]).join('');
}
const dirStub = (env) => env.DIRECTORY.get(env.DIRECTORY.idFromName('main'));
const usedUp = (e) => /exceeded allowed|free tier/i.test(String(e && e.message || e));   // the daily allowance of the free plan is used up (it starts again at 00:00 UTC)

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url), path = url.pathname;
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    // accounts, cloud saves, wallet, developer mode (needs the D1 binding "DB"; answers 503 when it is missing)
    if (path.startsWith('/api/')) {
      let res = null;
      try { res = await handleApi(request, env, url, ctx); } catch (e) { console.error('api ' + path + ': ' + String(e && e.stack || e).slice(0, 600)); return json({ error: 'server_error', message: 'The server was busy for a moment. Please try again.' }, 500); }   // the technical text goes to the log, never to the players
      if (res) {
        if (path === '/api/abuse' && request.method === 'POST' && res.status === 200) {
          const push = async () => {
            const view = await res.clone().json();
            const list = await dirStub(env).fetch('https://dir/list').then(r => r.json()).then(j => j.lobbies || []).catch(() => []);
            const rooms = [...new Set([...list.map(l => l.id), 'meet-1', 'meet-2', 'meet-3', view.room].filter(Boolean))];
            await Promise.allSettled(rooms.map(id => env.ROOM.get(env.ROOM.idFromName(id)).fetch('https://room/announce', { method: 'POST', body: JSON.stringify({ t: 'abuse', view }) })));
          };
          const job = push().catch(e => console.error('abuse push ' + e));
          if (ctx && ctx.waitUntil) ctx.waitUntil(job); else await job;
        }
        if ((path === '/api/dev/gift' || path === '/api/dev/gift-currency') && res.status === 200) {   // server-generated announcement: only this code path can create one
          try { const j = await res.clone().json(), room = j.announce && j.announce.room; if (/^(pub-\d{1,4}|meet-\d{1,2}|priv-[A-HJ-NP-Z2-9]{6})$/.test(room)) await env.ROOM.get(env.ROOM.idFromName(room)).fetch('https://room/announce', { method: 'POST', body: JSON.stringify(j.gift.amountText ? { t: 'gift', dev: j.gift.developer, rec: j.gift.recipient, cash: j.gift.amountText } : { t: 'gift', dev: j.gift.developer, rec: j.gift.recipient, car: j.gift.car, ci: j.gift.ci }) }); } catch (e) { /* announcement is best effort */ }
        }
        return res;
      }
    }
    if (path === '/api/lobbies') return dirStub(env).fetch('https://dir/list').then(r => r.json()).then(j => json(j)).catch(e => json({ error: usedUp(e) ? 'full_today' : 'directory_unavailable', lobbies: [] }, 503));   // a real error, not a fake empty list
    if (path === '/api/create') return json({ code: newCode() });
    if (path === '/api/board') return dirStub(env).fetch('https://dir/board?key=' + encodeURIComponent(url.searchParams.get('key') || '')).then(r => r.json()).then(j => json(j)).catch(() => json({ top: [] }));

    if (path === '/ws/public' || path === '/ws/meet' || path.startsWith('/ws/private/')) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected a WebSocket connection', { status: 426 });
      const allowed = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
      const origin = request.headers.get('Origin');
      if (allowed.length && origin && !allowed.includes(origin)) return new Response('Origin not allowed', { status: 403 });

      let roomName, kind, create = '';
      if (path === '/ws/public') {
        kind = 'public';
        const wanted = url.searchParams.get('room');
        if (wanted && PUB_RE.test(wanted)) roomName = wanted;
        else {
          const ex = (url.searchParams.get('exclude') || '').split(',').filter(x => PUB_RE.test(x)).slice(0, 12);
          const r = await dirStub(env).fetch('https://dir/assign?exclude=' + ex.join(',')).then(x => x.json());
          roomName = r.room;
        }
      } else if (path === '/ws/meet') {
        kind = 'meet';
        const wanted = url.searchParams.get('room');
        roomName = wanted && /^meet-\d{1,2}$/.test(wanted) ? wanted : 'meet-1';
      } else {
        kind = 'private';
        const code = path.slice('/ws/private/'.length).toUpperCase();
        if (!CODE_RE.test(code)) return new Response('Bad room code', { status: 400 });
        roomName = 'priv-' + code;
        if (url.searchParams.get('create') === '1') create = '1';
      }
      const u = new URL(request.url);
      for (const k of ['uid', 'uname', 'badge', 'dev', 'gift', 'lv', 'crew', 'mute', 'ban', 'banm', 'dupe']) u.searchParams.delete(k);   // never trust identity sent by the browser
      if (env.DB) { try { const au = await sessionUser(env, request); if (au) { u.searchParams.set('uid', au.user.id); u.searchParams.set('uname', au.user.username); const bi = badgeIcon(au.user.badge), id = au.user.id; if (bi) u.searchParams.set('badge', bi);
        const [db, lv, ct, ms, gc, seat] = await Promise.all([hasDevBadge(env, id), levelForUid(env, id), crewTagFor(env, id), modStatus(env, id), ownsGiftCar(env, id), lastSeat(env, id)]), sid = (/^[\w-]{8,64}$/.exec(url.searchParams.get('token') || '') || [''])[0];   // together, so joining is quick
        if (db) u.searchParams.set('dev', '1'); if (gc) u.searchParams.set('gift', '1'); u.searchParams.set('lv', String(lv)); if (ct) u.searchParams.set('crew', ct); if (ms.mute) u.searchParams.set('mute', String(ms.mute));
        if (ms.ban) { u.searchParams.set('ban', String(ms.ban)); u.searchParams.set('banm', ms.msg); }
        else if (url.searchParams.get('re') === '1' && seat.sid && seat.sid !== sid) u.searchParams.set('dupe', '1');   // an older device that reconnects by itself never pushes out the newer one
        else { if (seat.sid !== sid && seat.ws && seat.ws !== roomName) { const go = freeSeat(env, id, seat.ws).catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(go); } await noteRoom(env, id, roomName, sid, url.searchParams.get('car')); }   // the newest device stays, the one before is disconnected
        } } catch (e) { /* play as a nameless guest */ } }
      u.pathname = '/join'; u.searchParams.set('kind', kind); u.searchParams.set('room', roomName); u.searchParams.set('create', create);
      const stub = env.ROOM.get(env.ROOM.idFromName(roomName));
      return stub.fetch(new Request(u.toString(), request));
    }
    // anything else is a static file (normally never reaches the worker, see run_worker_first)
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('Not found', { status: 404 });
  },
};

// ---------------------------------------------------------------- Durable Object: one game lobby
export class RoomDO {
  constructor(state, env) {
    this.state = state; this.env = env; this.logic = null;
  }
  ensure(name) {
    if (!this.logic) {
      const env = this.env;
      this.logic = new Room(name, {
        credit: (uid, cents, kind, ref) => creditUser(env, uid, cents, kind, ref),
        raceDone: (uid, key, ms) => recordRace(env, uid, key, ms),
        progress: (uid, key, n) => recordProgress(env, uid, key, n),
        tags: (uids) => tagsFor(env, uids),
        offline: (uid, at, slack) => { noteOff(env, uid, at, name, slack).catch(() => {}); },
        report: (id, count) => { const go = () => dirStub(env).fetch('https://dir/report?room=' + id + '&n=' + count, { method: 'POST' }); go().catch(() => setTimeout(() => go().catch(() => {}), 1500)); },   // one retry; the room also re-reports every 15 s
        submitScore: (key, e) => dirStub(env).fetch('https://dir/submit?key=' + encodeURIComponent(key), { method: 'POST', body: JSON.stringify(e) }).then(r => r.json()).then(j => j.top),
      });
    }
    return this.logic;
  }
  async fetch(request) {
    if (new URL(request.url).pathname === '/announce' && request.method === 'POST') { try { if (this.logic) this.logic.all(JSON.parse(await request.text())); } catch (e) { /* */ } return new Response('ok'); }
    if (new URL(request.url).pathname === '/moderate' && request.method === 'POST') { let live = false; try { if (this.logic) live = this.logic.moderate(JSON.parse(await request.text())); } catch (e) { /* */ } return new Response(JSON.stringify({ live }), { headers: { 'content-type': 'application/json' } }); }   // only the Worker can call this (developer actions, already verified)
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected websocket', { status: 426 });
    const u = new URL(request.url), q = u.searchParams;
    const room = this.ensure(q.get('room'));
    const pair = new WebSocketPair(), client = pair[0], server = pair[1];
    server.accept();
    const h = { send: (s) => { try { server.send(s); } catch (e) { /* closed */ } }, close: (c, r) => { try { server.close(c, r); } catch (e) { /* closed */ } } };
    server.addEventListener('message', (ev) => { try { room.message(h, typeof ev.data === 'string' ? ev.data : ''); } catch (e) { console.error('message', e); } });
    server.addEventListener('close', (e) => room.close(h, e && e.code));
    server.addEventListener('error', () => room.close(h));
    room.join(h, { kind: q.get('kind'), code: q.get('room'), dupe: q.get('dupe') === '1', create: q.get('create') === '1', token: q.get('token'), name: q.get('name'), uid: q.get('uid'), uname: q.get('uname'), badge: q.get('badge'), dev: q.get('dev') === '1', gift: q.get('gift') === '1', lv: q.get('lv'), crew: q.get('crew'), mute: q.get('mute'), ban: q.get('ban'), banm: q.get('banm'), car: q.get('car'), col: q.get('col'), sc: q.get('sc'), rm: q.get('rm'), pl: q.get('pl'), ex: q.get('ex'), jk: q.get('jk'), pn: q.get('pn'), sk: q.get('sk') });
    return new Response(null, { status: 101, webSocket: client });
  }
}

// ---------------------------------------------------------------- Durable Object: lobby directory + global boards
export class DirectoryDO {
  constructor(state, env) {
    this.state = state; this.env = env; this.dir = new Directory();
    this.ready = state.blockConcurrencyWhile(async () => {
      const boards = await state.storage.get('boards');
      if (boards) this.dir.boards = boards;
    });
  }
  async fetch(request) {
    await this.ready;
    const u = new URL(request.url), p = u.pathname, q = u.searchParams, d = this.dir;
    const out = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
    if (p === '/assign') return out(d.assign((q.get('exclude') || '').split(',').filter(Boolean)));
    if (p === '/report') { d.report(q.get('room'), Number(q.get('n'))); return out({ ok: 1 }); }
    if (p === '/list') return out({ lobbies: d.list() });
    if (p === '/board') return out({ top: d.board(q.get('key') || '') });
    if (p === '/submit') {
      let e = {}; try { e = await request.json(); } catch (err) { /* */ }
      const top = d.submit(q.get('key') || '', e);
      if (d.dirty) { d.dirty = false; await this.state.storage.put('boards', d.boards); }
      return out({ top });
    }
    return new Response('?', { status: 404 });
  }
}
