// Admin abuse: a live event the developer starts. One row in D1, so it reaches every player in every lobby and ends by itself.
let cache = null, cacheAt = 0, made = false;
const table = async env => { if (!made) { await env.DB.prepare('CREATE TABLE IF NOT EXISTS abuse(id INTEGER PRIMARY KEY, data TEXT NOT NULL)').run(); made = true; } };
export async function readAbuse(env, fresh) {
  if (!env.DB) return {};
  if (!fresh && cache && Date.now() - cacheAt < 8000) return cache;
  await table(env);
  const r = await env.DB.prepare('SELECT data FROM abuse WHERE id=1').first();
  try { cache = r ? JSON.parse(r.data) : {}; } catch (e) { cache = {}; }
  cacheAt = Date.now(); return cache;
}
async function writeAbuse(env, a) { await table(env); await env.DB.prepare('INSERT INTO abuse(id,data) VALUES(1,?1) ON CONFLICT(id) DO UPDATE SET data=?1').bind(JSON.stringify(a)).run(); cache = a; cacheAt = Date.now(); }
export async function perks(env) {
  const a = await readAbuse(env), t = Date.now(), live = a.endsAt > t;
  return { off: live && a.offUntil > t, xp2: live && a.xpUntil > t, cash2: live && a.cashUntil > t };
}
export function abuseView(a) {
  const now = Date.now(), on = a.endsAt > now;
  return { now, on, id: a.id || 0, endsAt: a.endsAt || 0, offUntil: on ? a.offUntil || 0 : 0, xpUntil: on ? a.xpUntil || 0 : 0, cashUntil: on ? a.cashUntil || 0 : 0,
    weather: on ? a.weather : '', tune: on ? a.tune || 'party' : '', time: on ? a.time : '', room: on ? a.room || '' : '', kind: on ? a.kind || '' : '', msg: a.msg && now - a.msg.id < 45000 ? a.msg : null };
}
const mins = v => Math.max(0, Math.min(60, Number(v) || 0)) * 60000;
/** the caller must already have checked that this is the developer */
export async function abuseAct(env, b) {
  const now = Date.now(), a = { ...(await readAbuse(env, true)) }, live = a.endsAt > now;
  const room = /^(pub|meet)-\d{1,3}$/.test(String(b.room || '')) ? String(b.room) : '';
  if (b.act === 'start' || (b.act === 'update' && live)) {
    const oldEnd = a.endsAt, was = { off: a.offUntil, xp: a.xpUntil, cash: a.cashUntil };
    if (b.act === 'start') { if (!mins(b.minutes)) return abuseView(a); a.id = now; a.endsAt = now + mins(b.minutes); a.msg = null; }
    else if (mins(b.minutes)) a.endsAt = now + mins(b.minutes);
    // a perk that was given more time than the event makes the event last that long
    for (const [f, m] of [[b.off, b.offMin], [b.xp, b.xpMin], [b.cash, b.cashMin]]) if (f && mins(m)) a.endsAt = Math.max(a.endsAt, now + mins(m));
    const until = (onFlag, m, prev) => {
      if (!onFlag) return 0;
      if (mins(m)) return Math.min(a.endsAt, now + mins(m));
      return b.act === 'update' && prev > now && prev !== oldEnd ? Math.min(prev, a.endsAt) : a.endsAt;
    };
    a.offUntil = until(b.off, b.offMin, was.off); a.xpUntil = until(b.xp, b.xpMin, was.xp); a.cashUntil = until(b.cash, b.cashMin, was.cash);
    a.weather = ['rain', 'fog', 'clear'].includes(b.weather) ? b.weather : ''; a.time = ['day', 'night', 'dawn', 'evening'].includes(b.time) ? b.time : ''; a.tune = ['party', 'arcade', 'chill', 'funk', 'off'].includes(b.tune) ? b.tune : 'party';
    a.room = room; a.kind = room.slice(0, 4) === 'meet' ? 'meet' : room ? 'public' : '';
  } else if (b.act === 'stop') a.endsAt = 0;
  else if (b.act === 'say') {
    const text = String(b.text || '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 200);
    if (text) { a.msg = { id: now, text }; if (room) { a.room = room; a.kind = room.slice(0, 4) === 'meet' ? 'meet' : 'public'; } }
  } else if (b.act === 'room') { if (!live || a.room === room) return abuseView(a); a.room = room; a.kind = room.slice(0, 4) === 'meet' ? 'meet' : room ? 'public' : ''; }
  else return abuseView(a);
  await writeAbuse(env, a); return abuseView(a);
}
