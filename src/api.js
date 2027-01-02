// Sleek City Online - accounts, cloud saves, server-authoritative wallet, developer mode (Cloudflare Worker + D1).
// Money is stored as INTEGER CENTS (1 currency = 100 cents) so there are never floating-point errors.
// Nothing here trusts the client for balances: prices, rewards and ownership are all decided in this file.
import { readAbuse, abuseView, abuseAct, perks } from './abuse.js';
import { ROUTES } from './data.js';
import { CARS } from './cars.js';
import { cleanChat } from './room.js';

const enc = new TextEncoder();
const JSONH = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const out = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { ...JSONH, ...extra } });
const err = (code, status = 400, msg = '') => out({ error: code, message: msg }, status);
const MODP = { pri: 25000, sec: 20000, rim: 15000, plate: 10000 };           // cents
const FUEL = { petrol: 89, diesel: 82, ev: 35 };                              // cents per unit
const RESERVED = /^(admin|administrator|moderator|mod|staff|support|system|server|developer|dev|owner|official|sleekcity|sleekop|root|null|undefined|guest)$/i;
const shortMoney = (function(n){var a=Math.abs(n),u=[[1e12,'T'],[1e9,'B'],[1e6,'M'],[1e3,'K']];if(a<100000)return null;for(var i=0;i<u.length;i++)if(a>=u[i][0]){var v=n/u[i][0],t=Math.abs(v)>=100?Math.floor(v*1)/1:Math.floor(v*10)/10;return (t%1?t.toFixed(1):String(t))+u[i][1]}return null});
export const fmtMoney = c => shortMoney(c / 100) || (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });   // $100K and up shown short

// ---------------------------------------------------------------- schema (repeatable: CREATE ... IF NOT EXISTS, runs once per Worker start)
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL, username_lc TEXT NOT NULL UNIQUE, email TEXT, email_lc TEXT UNIQUE, pass_hash TEXT, pass_salt TEXT, type TEXT NOT NULL DEFAULT 'guest', role TEXT NOT NULL DEFAULT 'player', badge TEXT, created_at INTEGER NOT NULL, last_name_change INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS identities (provider TEXT NOT NULL, subject TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (provider, subject))`,
  `CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, dev_until INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)`,
  `CREATE TABLE IF NOT EXISTS wallets (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, cents INTEGER NOT NULL DEFAULT 0 CHECK (cents >= 0), last_tick INTEGER NOT NULL DEFAULT 0, last_seq INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS profiles (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL DEFAULT '{}', version INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS vehicles (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, car_id INTEGER NOT NULL, ref TEXT, acquired_at INTEGER NOT NULL, PRIMARY KEY (user_id, car_id))`,
  `CREATE TABLE IF NOT EXISTS vehicle_mods (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, car_id INTEGER NOT NULL, pri INTEGER, sec INTEGER, rim INTEGER, plate TEXT NOT NULL DEFAULT '', PRIMARY KEY (user_id, car_id))`,
  `CREATE TABLE IF NOT EXISTS transactions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, amount_cents INTEGER NOT NULL, balance_after INTEGER, ref TEXT UNIQUE, created_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS idx_tx_user ON transactions(user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS stats (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, k TEXT NOT NULL, v INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, k))`,
  `CREATE TABLE IF NOT EXISTS achievements (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, key TEXT NOT NULL, unlocked_at INTEGER NOT NULL, PRIMARY KEY (user_id, key))`,
  `CREATE TABLE IF NOT EXISTS badges (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, key TEXT NOT NULL, unlocked_at INTEGER NOT NULL, PRIMARY KEY (user_id, key))`,
  `CREATE TABLE IF NOT EXISTS developer_records (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, reward_claimed_at INTEGER)`,
  `CREATE TABLE IF NOT EXISTS developer_gifts (id TEXT PRIMARY KEY, developer_id TEXT NOT NULL, recipient_id TEXT NOT NULL, car_id INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS rate_limits (k TEXT PRIMARY KEY, n INTEGER NOT NULL, reset_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS developer_currency_gifts (id TEXT PRIMARY KEY, developer_id TEXT NOT NULL, recipient_id TEXT NOT NULL, amount_cents INTEGER NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS challenge_progress (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, period TEXT NOT NULL, key TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0, claimed INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (user_id, period, key))`,
  `CREATE TABLE IF NOT EXISTS race_times (route TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, period TEXT NOT NULL, ms INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (route, user_id, period))`,
  `CREATE INDEX IF NOT EXISTS idx_race_board ON race_times(route, period, ms)`,
  `CREATE INDEX IF NOT EXISTS idx_stats_board ON stats(k, v)`,
  `CREATE TABLE IF NOT EXISTS friends (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, friend_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (user_id, friend_id))`,
  `CREATE TABLE IF NOT EXISTS crews (id TEXT PRIMARY KEY, name TEXT NOT NULL, name_lc TEXT NOT NULL UNIQUE, tag TEXT NOT NULL UNIQUE, color INTEGER NOT NULL DEFAULT 16765992, owner TEXT NOT NULL, created_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS crew_members (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, crew_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', joined_at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS crew_members_crew ON crew_members(crew_id)`,
  `CREATE TABLE IF NOT EXISTS crew_invites (crew_id TEXT NOT NULL, user_id TEXT NOT NULL, by_name TEXT, at INTEGER NOT NULL, PRIMARY KEY (crew_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS crew_chat (id INTEGER PRIMARY KEY AUTOINCREMENT, crew_id TEXT NOT NULL, user_id TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS crew_chat_crew ON crew_chat(crew_id, id)`,
  `CREATE TABLE IF NOT EXISTS crew_requests (crew_id TEXT NOT NULL, user_id TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (crew_id, user_id))`,
  `CREATE TABLE IF NOT EXISTS garages (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, data TEXT NOT NULL DEFAULT '{}', updated_at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS reports (id INTEGER PRIMARY KEY AUTOINCREMENT, reporter TEXT NOT NULL, target TEXT NOT NULL, reason TEXT NOT NULL, ctx TEXT, at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS bug_reports (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT, name TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, info TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS client_errors (sig TEXT PRIMARY KEY, msg TEXT NOT NULL, src TEXT, n INTEGER NOT NULL DEFAULT 1, last INTEGER NOT NULL, ua TEXT)`,
  `CREATE TABLE IF NOT EXISTS presence (user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, room TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS moderation (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, kind TEXT NOT NULL, msg TEXT NOT NULL DEFAULT '', until INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL, seen INTEGER NOT NULL DEFAULT 0, lifted INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS idx_moderation_user ON moderation(user_id, at)`,
];
let schemaOk = false;   // only a yes/no is remembered between requests. A shared promise must never be kept here: it belongs to the request that started it, and when that request ends early everybody else would wait for ever
const CREW_MAX = 8;   // players in one crew
const SCHEMA_VER = 9;   // raise this by 1 whenever a table or column is added below
export async function ensureSchema(env) {
  if (schemaOk) return;
  try { const r = await env.DB.prepare("SELECT n FROM rate_limits WHERE k='schema_ver'").first(); if (r && r.n >= SCHEMA_VER) { schemaOk = true; return; } } catch (e) { /* brand-new database */ }
  await env.DB.batch(SCHEMA.map(s => env.DB.prepare(s)));
  let ok = true;
  await Promise.all(['ALTER TABLE crews ADD COLUMN open INTEGER NOT NULL DEFAULT 1', 'ALTER TABLE crews ADD COLUMN minlv INTEGER NOT NULL DEFAULT 0', "ALTER TABLE vehicle_mods ADD COLUMN extra TEXT NOT NULL DEFAULT '{}'", "ALTER TABLE reports ADD COLUMN note TEXT NOT NULL DEFAULT ''", "ALTER TABLE crews ADD COLUMN about TEXT NOT NULL DEFAULT ''", "ALTER TABLE presence ADD COLUMN ws TEXT NOT NULL DEFAULT ''", "ALTER TABLE crews ADD COLUMN logo TEXT NOT NULL DEFAULT ''", "ALTER TABLE presence ADD COLUMN sid TEXT NOT NULL DEFAULT ''", 'ALTER TABLE presence ADD COLUMN car INTEGER', 'ALTER TABLE presence ADD COLUMN off INTEGER NOT NULL DEFAULT 0'].map(q => env.DB.prepare(q).run().catch(e => { if (!/duplicate column/i.test(String(e && e.message))) ok = false; })));   // already there: fine
  if (ok) await env.DB.prepare("INSERT OR REPLACE INTO rate_limits(k,n,reset_at) VALUES('schema_ver',?,?)").bind(SCHEMA_VER, 9e15).run();
  schemaOk = ok;
}

// ---------------------------------------------------------------- helpers
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const b64u = b => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const rnd = n => crypto.getRandomValues(new Uint8Array(n));
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
async function safeEq(a, b) { const x = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(a)))), y = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(String(b)))); let d = 0; for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i]; return d === 0; }
async function hashPw(pw, saltHex) {
  const salt = saltHex ? Uint8Array.from(saltHex.match(/../g).map(h => parseInt(h, 16))) : rnd(16);
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  return { hash: hex(bits), salt: hex(salt) };
}
const cookie = (req, name) => { const m = (req.headers.get('cookie') || '').match(new RegExp('(?:^|; )' + name + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : null; };
const setCookie = (url, name, v, maxAge) => `${name}=${encodeURIComponent(v)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}` + (url.protocol === 'https:' ? '; Secure' : '');
async function rate(env, key, max, windowSec) {
  const now = Date.now(), r = await env.DB.prepare('SELECT n, reset_at FROM rate_limits WHERE k=?').bind(key).first();
  if (!r || r.reset_at < now) { await env.DB.prepare('INSERT OR REPLACE INTO rate_limits(k,n,reset_at) VALUES(?,?,?)').bind(key, 1, now + windowSec * 1000).run(); return true; }
  if (r.n >= max) return false; await env.DB.prepare('UPDATE rate_limits SET n=n+1 WHERE k=?').bind(key).run(); return true;
}
const clientIp = req => req.headers.get('cf-connecting-ip') || 'local';
const crewLogo = v => /^\d{1,2}-\d{1,2}-\d{1,8}$/.test(String(v || '')) ? String(v) : '';   // shape-symbol-symbol colour
const newId = p => p + '_' + hex(rnd(8));
const cleanUser = u => String(u || '').trim();
const validUser = u => /^[A-Za-z0-9_]{3,16}$/.test(u) && !RESERVED.test(u);

export async function sessionUser(env, request) {
  if (!env.DB) return null; await ensureSchema(env);
  const tok = cookie(request, 'sc_session'); if (!tok) return null;
  const row = await env.DB.prepare('SELECT s.token_hash, s.dev_until, s.expires_at sess_exp, (SELECT 1 FROM developer_records d WHERE d.user_id = u.id) dev_rec, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash=? AND s.expires_at>?').bind(await sha(tok), Date.now()).first();
  if (!row) return null;
  const isDevAcc = !!env.DEVELOPER_USER_ID && row.id === env.DEVELOPER_USER_ID;   // only the configured developer account, signed in with its password
  const dev = isDevAcc && (row.dev_until > Date.now() || !!row.dev_rec); delete row.dev_rec;   // activated once with the secret -> stays on, on every device
  const exp = row.sess_exp; delete row.sess_exp;
  return { user: row, dev, th: row.token_hash, tok, exp };
}
async function startSession(env, url, uid) {
  const tok = b64u(rnd(32)), now = Date.now();
  // The configured developer account that already activated once (code + id) gets Developer Mode again after a normal password login; everybody else never does.
  let dev = 0; if (env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID && await env.DB.prepare('SELECT 1 FROM developer_records WHERE user_id=?').bind(uid).first()) dev = now + 7 * 86400e3;
  await env.DB.prepare('INSERT INTO sessions(token_hash,user_id,expires_at,dev_until,created_at) VALUES(?,?,?,?,?)').bind(await sha(tok), uid, now + 30 * 86400e3, dev, now).run();
  return setCookie(url, 'sc_session', tok, 30 * 86400);
}
async function newUserRows(env, { id, username, email, hash, salt, type }) {
  const now = Date.now();
  return [
    env.DB.prepare('INSERT INTO users(id,username,username_lc,email,email_lc,pass_hash,pass_salt,type,role,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)').bind(id, username, username.toLowerCase(), email || null, email ? email.toLowerCase() : null, hash || null, salt || null, type, 'player', now),
    env.DB.prepare('INSERT INTO wallets(user_id,cents) VALUES(?,50000)').bind(id),
    env.DB.prepare('INSERT INTO profiles(user_id) VALUES(?)').bind(id),
    env.DB.prepare('INSERT INTO vehicles(user_id,car_id,ref,acquired_at) VALUES(?,0,?,?)').bind(id, 'starter', now),   // everybody starts with the Sleek City hatchback
  ];
}
async function uniqueGuestName(env) { for (let i = 0; i < 10; i++) { const n = 'Guest' + (1000 + Math.floor(Math.random() * 89000)); if (!(await env.DB.prepare('SELECT 1 FROM users WHERE username_lc=?').bind(n.toLowerCase()).first())) return n; } return 'Guest' + Date.now().toString().slice(-8); }

// badge key (stored) -> emoji shown in game; '' when none or unknown
export function badgeIcon(key) { return key && ACH[key] ? ACH[key].badge : ''; }
// the developer badge is permanent once the configured developer account has activated Developer Mode one time
export async function hasDevBadge(env, uid) { return !!(env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID && await env.DB.prepare('SELECT 1 FROM developer_records WHERE user_id=?').bind(uid).first()); }

// ---------------------------------------------------------------- moderation (developer only): warnings, mutes, kicks, suspensions
const MOD_ACTS = { warn: 1, mute: 1, unmute: 1, kick: 1, ban: 1, unban: 1 }, FOREVER = 9e15;
// notices this player has not confirmed yet + a mute that is still running (sent with /api/me and the presence heartbeat, so offline players get them later)
async function modNotices(env, uid, now) {
  return noticeView((await env.DB.prepare("SELECT id,kind,msg,until,at,seen,lifted FROM moderation WHERE user_id=? AND ((seen=0 AND at>?) OR (kind='mute' AND lifted=0 AND until>?)) ORDER BY at LIMIT 20").bind(uid, now - 60 * 86400e3, now).all()).results || [], now);
}
function noticeView(r, now) {
  const mute = r.filter(x => x.kind === 'mute' && !x.lifted && x.until > now).reduce((a, x) => Math.max(a, x.until), 0);
  return { list: r.filter(x => !x.seen && !x.lifted).map(x => ({ id: x.id, k: x.kind, m: x.msg, until: x.until, at: x.at })), mute };
}
// used by the lobby door (worker.js): is this account suspended or muted right now?
export async function modStatus(env, uid) {
  const now = Date.now(), r = (await env.DB.prepare("SELECT kind,msg,until FROM moderation WHERE user_id=? AND kind IN('mute','ban') AND lifted=0 AND until>? ORDER BY until").bind(uid, now).all()).results || [], o = { mute: 0, ban: 0, msg: '' };
  for (const x of r) { o[x.kind] = x.until; if (x.kind === 'ban') o.msg = x.msg; } return o;
}
const carNo = c => { const n = Number(c); return c !== null && c !== undefined && c !== '' && Number.isInteger(n) && CARS[n] ? n : null; };   // the car somebody says they drive; the profile card only shows it when they own it
// online = the game reported within the last LIVE_MS (it does so every 50 s). When somebody closes the game, 'at' is set back at once, so everybody sees it in the same moment, and 'off' keeps the real time
const LIVE_MS = 90000, isOn = (p, now) => !!(p && p.at && now - p.at < LIVE_MS), seenAt = p => (p ? Math.max(p.at || 0, p.off || 0) : 0);
export async function noteOff(env, uid, at, room, slack) { await env.DB.prepare('UPDATE presence SET room=\'\', off=?, at=? WHERE user_id=?' + (room ? ' AND ws=? AND at<=?' : '')).bind(...[at, at - LIVE_MS - 1, uid, ...(room ? [room, at + (slack || 0)] : [])]).run(); }
export async function noteRoom(env, uid, room, sid, car) { const now = Date.now(); await env.DB.prepare('INSERT INTO presence(user_id,room,at,ws,sid,car) VALUES(?,?,?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET room=excluded.room, at=excluded.at, ws=excluded.ws, sid=excluded.sid, car=COALESCE(excluded.car,car)').bind(uid, room, now, room, sid || '', carNo(car)).run(); }
// one account = one device in the lobbies: where this account joined last, and from which device
export async function lastSeat(env, uid) { try { return (await env.DB.prepare('SELECT ws, sid FROM presence WHERE user_id=?').bind(uid).first()) || {}; } catch (e) { return {}; } }
export async function freeSeat(env, uid, room) { if (room && /^(pub-\d{1,4}|meet-\d{1,2}|priv-[A-HJ-NP-Z2-9]{6})$/.test(room)) await env.ROOM.get(env.ROOM.idFromName(room)).fetch('https://room/moderate', { method: 'POST', body: JSON.stringify({ uid, act: 'replace' }) }); }
// tell the lobby the player is in (the room name comes from our own records, never from the player)
async function tellRoom(env, uid, m) {
  const p = await env.DB.prepare('SELECT room, ws FROM presence WHERE user_id=?').bind(uid).first(); if (!p || !env.ROOM) return false; let live = false;
  for (const room of new Set([p.ws, p.room])) if (room && /^(pub-\d{1,4}|meet-\d{1,2}|priv-[A-HJ-NP-Z2-9]{6})$/.test(room)) { try { const j = await env.ROOM.get(env.ROOM.idFromName(room)).fetch('https://room/moderate', { method: 'POST', body: JSON.stringify({ uid, ...m }) }).then(r => r.json()); if (j.live) live = true; } catch (e) { /* the notice is stored, the player sees it at the next visit */ } }
  return live;
}

// ---------------------------------------------------------------- full player state sent to the game
async function state(env, user, sess) {
  const uid = user.id, isDevAcc = !!env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID, fix = isDevAcc ? [env.DB.prepare("UPDATE stats SET v=? WHERE user_id=? AND k='xp' AND v<? AND EXISTS(SELECT 1 FROM developer_records WHERE user_id=?)").bind(DEV_XP, uid, DEV_XP, uid)] : [];
  const [res, devBadge, crew] = await Promise.all([env.DB.batch([...fix,
    env.DB.prepare('SELECT cents FROM wallets WHERE user_id=?').bind(uid), env.DB.prepare('SELECT car_id FROM vehicles WHERE user_id=? ORDER BY car_id').bind(uid),
    env.DB.prepare('SELECT car_id,pri,sec,rim,plate,extra FROM vehicle_mods WHERE user_id=?').bind(uid), env.DB.prepare('SELECT key,unlocked_at FROM achievements WHERE user_id=?').bind(uid),
    env.DB.prepare('SELECT key FROM badges WHERE user_id=?').bind(uid), env.DB.prepare('SELECT data,version FROM profiles WHERE user_id=?').bind(uid), env.DB.prepare("SELECT k,v FROM stats WHERE user_id=?1 UNION SELECT 'school',1 FROM transactions WHERE ref='tutorial:'||?1").bind(uid)]), hasDevBadge(env, uid), crewOf(env, uid)]);   // the driving school payout also counts as school done
  return stateView(env, user, sess, res.slice(fix.length), devBadge, crew);
}
function stateView(env, user, sess, rows, devBadge, crew) {
  const uid = user.id, [w, v, m, a, b, p, st] = rows;
  const mods = {}; for (const r of m.results) { let x = {}; try { x = JSON.parse(r.extra || '{}'); } catch (e) { /* */ } mods[r.car_id] = { pri: r.pri, sec: r.sec, rim: r.rim, plate: r.plate || '', x }; }
  const cents = w.results[0] ? w.results[0].cents : 0, stats = {}; for (const r of st.results) stats[r.k] = r.v;
  return { user: { id: uid, username: user.username, type: user.type, role: user.role, badge: user.badge || null, badgeIcon: badgeIcon(user.badge), email: user.email || null, dev: devBadge },
    isDeveloperAccount: !!env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID, devActive: !!(sess && sess.dev),
    wallet: cents, walletText: fmtMoney(cents), owned: v.results.map(r => r.car_id), mods, achievements: a.results.map(r => r.key), badges: b.results.map(r => r.key),
    xp: stats.xp || 0, level: levelOf(stats.xp || 0), levelXp: xpForLevel(levelOf(stats.xp || 0)), nextXp: xpForLevel(levelOf(stats.xp || 0) + 1), carLevels: CARS.map(c => carLevel(c.pr)), extraPrices: EXTRA,
    season: { key: seasonKey(), ...SEASON_THEME(), tiers: SEASON_TIERS }, career: careerRank(stats.deliveries || 0), crew, mastery: MASTERY,
    stats, profile: { data: JSON.parse(p.results[0] ? p.results[0].data : '{}'), version: p.results[0] ? p.results[0].version : 0 } };
}

// ---------------------------------------------------------------- achievements + badges (decided from server data only)
export const ACH = {
  first_car: { name: 'First Ride', desc: 'Buy your first car at the dealership', badge: '\u{1F698}' },
  collector5: { name: 'Collector', desc: 'Own 5 dealership cars (season, event and developer cars do not count)', badge: '\u{1F3C1}' },
  all_cars: { name: 'Full Garage', desc: 'Own every car the dealership sells (season, event and developer cars do not count)', badge: '\u{1F451}' },
  custom_full: { name: 'Fully Customised', desc: 'Set primary, secondary, rim colour and a plate on one car', badge: '\u{1F3A8}' },
  earn_10k: { name: 'Getting Paid', desc: 'Earn $10,000 in total', badge: '\u{1F4B5}' },
  spend_100k: { name: 'Big Spender', desc: 'Spend $100,000 in total', badge: '\u{1F4B8}' },
  earn_1m: { name: 'Millionaire', desc: 'Earn $1,000,000 in total', badge: '\u{1F48E}' },
  job_value_50k: { name: 'Delivery Pro', desc: 'Deliver goods worth $50,000', badge: '\u{1F4E6}' },
};
const SHOP_CARS = new Set(CARS.map((c, i) => i).filter(i => !CARS[i].dev && !CARS[i].season && !CARS[i].rare));   // only cars that can be bought count for the car achievements
async function checkAch(env, uid) {
  const [v, m, s, a] = await env.DB.batch([env.DB.prepare('SELECT car_id FROM vehicles WHERE user_id=?').bind(uid), env.DB.prepare('SELECT COUNT(*) c FROM vehicle_mods WHERE user_id=? AND pri IS NOT NULL AND sec IS NOT NULL AND rim IS NOT NULL AND plate<>\'\'').bind(uid), env.DB.prepare('SELECT k,v FROM stats WHERE user_id=?').bind(uid), env.DB.prepare('SELECT key FROM achievements WHERE user_id=?').bind(uid)]);
  const st = {}; for (const r of s.results) st[r.k] = r.v; const have = new Set(a.results.map(r => r.key)), cars = v.results.filter(r => SHOP_CARS.has(r.car_id)).length, want = [];
  if (cars >= 2) want.push('first_car'); if (cars >= 5) want.push('collector5'); if (cars >= SHOP_CARS.size) want.push('all_cars'); if (m.results[0].c > 0) want.push('custom_full');
  if ((st.earned || 0) >= 1000000) want.push('earn_10k'); if ((st.spent || 0) >= 10000000) want.push('spend_100k'); if ((st.earned || 0) >= 100000000) want.push('earn_1m'); if ((st.job_value || 0) >= 5000000) want.push('job_value_50k');
  const fresh = want.filter(k => !have.has(k)); if (!fresh.length) return [];
  const now = Date.now(); await env.DB.batch(fresh.flatMap(k => [env.DB.prepare('INSERT OR IGNORE INTO achievements(user_id,key,unlocked_at) VALUES(?,?,?)').bind(uid, k, now), env.DB.prepare('INSERT OR IGNORE INTO badges(user_id,key,unlocked_at) VALUES(?,?,?)').bind(uid, k, now)]));
  return fresh;
}

// ---------------------------------------------------------------- money: every change is one atomic batch, guarded so it can never run twice or overdraw
const bump = (env, uid, k, v) => env.DB.prepare('INSERT INTO stats(user_id,k,v) VALUES(?,?,?) ON CONFLICT(user_id,k) DO UPDATE SET v=v+excluded.v').bind(uid, k, v);
/** credit: idempotent by ref (a repeated ref changes nothing) */
// Developer reward: $10,000,000,000.00 once. If the old $5,000,000.00 reward was already paid, only the difference is added (once, guarded by its ref).
const DEV_BONUS2 = 10000000000000;   // +$100,000,000,000.00, once
const DEV_REWARD = 1000000000000, DEV_REWARD_OLD = 500000000;
async function ensureDevReward(env, uid) {
  if (!env.DEVELOPER_USER_ID || uid !== env.DEVELOPER_USER_ID) return false;
  const rec = await env.DB.prepare("SELECT reward_claimed_at, (SELECT v FROM stats WHERE user_id=?1 AND k='dev_setup') done FROM developer_records WHERE user_id=?1").bind(uid).first(); if (!rec) return false;
  const mark = devMark(); if (rec.done === mark) return false;   // everything is already granted for this season
  { const now = Date.now(), st = [];   // the developer owns every car and has every achievement / badge
    for (let i = 0; i < CARS.length; i++) st.push(env.DB.prepare('INSERT OR IGNORE INTO vehicles(user_id,car_id,ref,acquired_at) VALUES(?,?,?,?)').bind(uid, i, 'developer', now));
    for (const k of Object.keys(ACH)) { st.push(env.DB.prepare('INSERT OR IGNORE INTO achievements(user_id,key,unlocked_at) VALUES(?,?,?)').bind(uid, k, now)); st.push(env.DB.prepare('INSERT OR IGNORE INTO badges(user_id,key,unlocked_at) VALUES(?,?,?)').bind(uid, k, now)); }
    const mx = (k, v) => env.DB.prepare('INSERT INTO stats(user_id,k,v) VALUES(?,?,?) ON CONFLICT(user_id,k) DO UPDATE SET v=MAX(v,excluded.v)').bind(uid, k, v);
    await env.DB.batch(st); st.length = 0; st.push(env.DB.prepare('INSERT INTO stats(user_id,k,v) VALUES(?,?,?) ON CONFLICT(user_id,k) DO UPDATE SET v=MAX(v,excluded.v)').bind(uid, 'xp', DEV_XP), mx('season_livery', 1), mx('events_won', RARE_EVENTS), mx('sxp:' + seasonKey(now), 15000)); for (let i = 0; i < CARS.length; i++) st.push(mx('km:' + i, 100000));
    await env.DB.batch(st); }
  await creditUser(env, uid, 29200000000, 'developer_reward', 'dev-bonus-292m:' + uid, 'dev_reward');   // +$292,000,000.00 once (the ref makes it one-time)
  await creditUser(env, uid, DEV_BONUS2, 'developer_reward', 'dev-bonus-100b:' + uid, 'dev_reward');
  const old = await env.DB.prepare('SELECT 1 FROM transactions WHERE ref=?').bind('dev-reward:' + uid).first();
  const r = old ? await creditUser(env, uid, DEV_REWARD - DEV_REWARD_OLD, 'developer_reward', 'dev-reward-10b:' + uid, 'dev_reward')
    : await creditUser(env, uid, DEV_REWARD, 'developer_reward', 'dev-reward-10b:' + uid, 'dev_reward');
  if (r !== null && !rec.reward_claimed_at) await env.DB.prepare('UPDATE developer_records SET reward_claimed_at=? WHERE user_id=?').bind(Date.now(), uid).run();
  await env.DB.prepare("INSERT INTO stats(user_id,k,v) VALUES(?,'dev_setup',?) ON CONFLICT(user_id,k) DO UPDATE SET v=excluded.v").bind(uid, mark).run();
  return r !== null;
}
export async function creditUser(env, uid, cents, kind, ref, statKey = 'earned') {
  if (!env.DB || !uid || !(cents > 0)) return null; await ensureSchema(env);
  const txid = newId('tx'), now = Date.now(), base = cents, boost = statKey === 'earned' ? await perks(env) : {};
  if (boost.cash2) cents *= 2;
  const r = await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO transactions(id,user_id,kind,amount_cents,ref,created_at) VALUES(?,?,?,?,?,?)').bind(txid, uid, kind, cents, ref, now),
    env.DB.prepare('UPDATE wallets SET cents=cents+? WHERE user_id=? AND EXISTS(SELECT 1 FROM transactions WHERE id=?)').bind(cents, uid, txid),
    env.DB.prepare('UPDATE transactions SET balance_after=(SELECT cents FROM wallets WHERE user_id=?) WHERE id=?').bind(uid, txid),
    env.DB.prepare('INSERT INTO stats(user_id,k,v) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM transactions WHERE id=?) ON CONFLICT(user_id,k) DO UPDATE SET v=v+excluded.v').bind(uid, statKey, cents, txid)]);
  if (!r[0].meta.changes) return null;   // duplicate ref: nothing happened
  if (kind === 'job') await bump(env, uid, 'job_value', cents).run();
  if (kind === 'job' && !String(ref).startsWith('cb:')) { const d = await env.DB.prepare("SELECT v FROM stats WHERE user_id=? AND k='deliveries'").bind(uid).first(), rk = careerRank(d ? d.v : 0); if (rk.i > 0) await creditUser(env, uid, Math.round(base * rk.bonus), 'career_bonus', 'cb:' + ref); }
  await afterCredit(env, uid, cents, kind, statKey);
  await checkAch(env, uid); const w = await env.DB.prepare('SELECT cents FROM wallets WHERE user_id=?').bind(uid).first(); return w ? w.cents : null;
}
/** spend: charges only if the balance covers it; effect statements run in the same batch and only if the charge happened */
async function spendUser(env, uid, cents, kind, ref, effects) {
  const txid = newId('tx'), now = Date.now(), g = 'EXISTS(SELECT 1 FROM transactions WHERE id=?)';
  const stmts = [
    env.DB.prepare('INSERT INTO transactions(id,user_id,kind,amount_cents,ref,created_at) SELECT ?,?,?,?,?,? WHERE (SELECT cents FROM wallets WHERE user_id=?)>=?').bind(txid, uid, kind, -cents, ref || null, now, uid, cents),
    env.DB.prepare('UPDATE wallets SET cents=cents-? WHERE user_id=? AND ' + g).bind(cents, uid, txid),
    env.DB.prepare('UPDATE transactions SET balance_after=(SELECT cents FROM wallets WHERE user_id=?) WHERE id=?').bind(uid, txid),
    env.DB.prepare('INSERT INTO stats(user_id,k,v) SELECT ?,\'spent\',? WHERE ' + g + ' ON CONFLICT(user_id,k) DO UPDATE SET v=v+excluded.v').bind(uid, cents, txid)];
  for (const e of effects(g, txid)) stmts.push(e);
  const r = await env.DB.batch(stmts); return r[0].meta.changes === 1;
}
const gHold = (sql, binds, txid) => ({ sql: sql + ' AND EXISTS(SELECT 1 FROM transactions WHERE id=?)', binds: [...binds, txid] });

// ---------------------------------------------------------------- router
// the page start: session, account, cars, wallet, crew, developer status and notices in ONE database trip (every extra trip is a visible wait for players far from the database)
async function meFast(request, env, url, later) {
  const tok = cookie(request, 'sc_session'); if (!tok) return err('unauthenticated', 401);
  const now = Date.now(), th = await sha(tok), W = 'user_id=(SELECT user_id FROM sessions WHERE token_hash=?1 AND expires_at>?2)', q = t => env.DB.prepare(t).bind(th, now); let r;
  try { r = await env.DB.batch([env.DB.prepare("SELECT n FROM rate_limits WHERE k='schema_ver'"),
    q('SELECT s.token_hash, s.dev_until, s.expires_at sess_exp, (SELECT 1 FROM developer_records d WHERE d.user_id=u.id) dev_rec, u.* FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?1 AND s.expires_at>?2'),
    q('SELECT cents FROM wallets WHERE ' + W), q('SELECT car_id FROM vehicles WHERE ' + W + ' ORDER BY car_id'), q('SELECT car_id,pri,sec,rim,plate,extra FROM vehicle_mods WHERE ' + W), q('SELECT key,unlocked_at FROM achievements WHERE ' + W),
    q('SELECT key FROM badges WHERE ' + W), q('SELECT data,version FROM profiles WHERE ' + W), q('SELECT k,v FROM stats WHERE ' + W + " UNION SELECT 'school',1 FROM transactions WHERE ref='tutorial:'||(SELECT user_id FROM sessions WHERE token_hash=?1 AND expires_at>?2)"),
    q('SELECT c.id, c.name, c.tag, c.color, c.open, c.minlv, c.about, c.logo, m.role FROM crew_members m JOIN crews c ON c.id=m.crew_id WHERE m.' + W),
    q("SELECT id,kind,msg,until,at,seen,lifted FROM moderation WHERE " + W + " AND ((seen=0 AND at>?2-5184000000) OR (kind='mute' AND lifted=0 AND until>?2)) ORDER BY at LIMIT 20")]); }
  catch (e) { return null; }   // brand-new or older database: the normal way sets it up first
  const ver = r[0].results[0]; if (!ver || ver.n < SCHEMA_VER) return null;
  const row = r[1].results[0]; if (!row) return err('unauthenticated', 401);
  const isDevAcc = !!env.DEVELOPER_USER_ID && row.id === env.DEVELOPER_USER_ID, badge = isDevAcc && !!row.dev_rec, dev = isDevAcc && (row.dev_until > now || badge), exp = row.sess_exp; let hd, again = false;
  if (badge) { const xp = r[8].results.find(x => x.k === 'xp'), done = r[8].results.find(x => x.k === 'dev_setup'); again = !done || done.v !== devMark() || !xp; if (xp) xp.v = Math.max(xp.v, DEV_XP); later(ensureDevReward(env, row.id)); }   // the developer's extras are topped up in the background, the panel does not wait for them
  if (exp - now < 15 * 86400e3) { later(env.DB.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').bind(now + 30 * 86400e3, th).run()); hd = { 'set-cookie': setCookie(url, 'sc_session', tok, 30 * 86400) }; }
  const st = stateView(env, row, { dev }, r.slice(2, 9), badge, r[9].results[0] || null); st.mod = noticeView(r[10].results, now); if (again) st.again = 1; return out(st, 200, hd);
}
const devMark = () => Number(seasonKey(Date.now()).replace(/\D/g, '')) * 100000 + CARS.length * 100 + Object.keys(ACH).length + 1e9;
export async function handleApi(request, env, url, ctx) {
  const path = url.pathname, method = request.method;
  if (!path.startsWith('/api/') || !(/^\/api\/(auth|me|abuse|save|buy-car|mods|earn|spend-fuel|fine|reward|badge|username|achievements|dev|challenges|daily-bonus|bonus|leaderboard|presence|friends|profile|users|season|rare|mastery|crews|garage|report|bug|log|devx|mod)/.test(path))) return null;
  if (!env.DB) return err('no_database', 503, 'Cloud saves are not configured (D1 database missing).');
  const later = pr => { const x = Promise.resolve(pr).catch(() => {}); if (ctx && ctx.waitUntil) ctx.waitUntil(x); };
  if (path === '/api/abuse' && method === 'GET') return out(abuseView(await readAbuse(env)));
  if (path === '/api/me' && method === 'GET') { const r = await meFast(request, env, url, later); if (r) return r; }
  await ensureSchema(env);
  if (method === 'POST') { const o = request.headers.get('origin'); if (o && new URL(o).host !== url.host) return err('bad_origin', 403); }
  let body = {}; if (method === 'POST') { try { body = await request.json(); } catch (e) { body = {}; } }
  const ip = clientIp(request), now = Date.now();

  // ---- a bug report from the home menu: works with and without an account, goes to the developer's list
  if (path === '/api/bug' && method === 'POST') {
    if (!(await rate(env, 'bug:' + ip, 8, 3600))) return err('rate_limited', 429, 'You have sent a lot of reports. Try again in an hour.');
    const clean = (v, n) => String(v || '').replace(/\r/g, '').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\n{3,}/g, '\n\n').trim().slice(0, n), text = clean(body.text, 800);
    if (text.length < 5) return err('bad', 400, 'Please write a few words first.');
    const who = await sessionUser(env, request), kind = ['bug', 'graphics', 'slow', 'account', 'idea'].includes(body.kind) ? body.kind : 'bug';
    await env.DB.prepare('INSERT INTO bug_reports(user_id,name,kind,text,info,at) VALUES(?,?,?,?,?,?)').bind(who ? who.user.id : null, who ? who.user.username : 'Not signed in', kind, text, clean(body.info, 480).replace(/\n/g, ' '), now).run(); return out({ ok: true });
  }

  // ---- auth
  if (path === '/api/auth/guest' && method === 'POST') {
    if (!(await rate(env, 'guest:' + ip, 20, 3600))) return err('rate_limited', 429);
    const existing = await sessionUser(env, request); if (existing) return out(await state(env, existing.user, existing));
    const id = newId('user'), name = await uniqueGuestName(env); await env.DB.batch(await newUserRows(env, { id, username: name, type: 'guest' }));
    const ck = await startSession(env, url, id); return out(await state(env, { id, username: name, type: 'guest', role: 'player' }), 200, { 'set-cookie': ck });
  }
  if (path === '/api/auth/register' && method === 'POST') {
    if (!(await rate(env, 'reg:' + ip, 10, 3600))) return err('rate_limited', 429);
    const username = cleanUser(body.username), email = String(body.email || '').trim(), pw = String(body.password || '');
    if (!validUser(username)) return err('bad_username', 400, 'Username: 3-16 letters, numbers or _ (some names are reserved).');
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 120) return err('bad_email', 400, 'Enter a valid email address.');
    if (pw.length < 8 || pw.length > 100) return err('bad_password', 400, 'Password must be 8 to 100 characters.');
    if (pw !== String(body.confirm || '')) return err('password_mismatch', 400, 'Passwords do not match.');
    if (await env.DB.prepare('SELECT 1 FROM users WHERE username_lc=?').bind(username.toLowerCase()).first()) return err('username_taken', 409, 'That username is taken.');
    if (await env.DB.prepare('SELECT 1 FROM users WHERE email_lc=?').bind(email.toLowerCase()).first()) return err('email_taken', 409, 'An account with that email already exists.');
    const { hash, salt } = await hashPw(pw), cur = await sessionUser(env, request);
    try {
      if (cur && cur.user.type === 'guest') {   // guest -> registered: the SAME account, so all progress is kept (no duplicate progress / currency)
        await env.DB.prepare('UPDATE users SET username=?,username_lc=?,email=?,email_lc=?,pass_hash=?,pass_salt=?,type=\'registered\' WHERE id=? AND type=\'guest\'').bind(username, username.toLowerCase(), email, email.toLowerCase(), hash, salt, cur.user.id).run();
        const u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(cur.user.id).first(); return out(await state(env, u, cur));
      }
      const id = newId('user'); await env.DB.batch(await newUserRows(env, { id, username, email, hash, salt, type: 'registered' }));
      const ck = await startSession(env, url, id), u = await env.DB.prepare('SELECT * FROM users WHERE id=?').bind(id).first(); return out(await state(env, u, null), 200, { 'set-cookie': ck });
    } catch (e) { return err('conflict', 409, 'That username or email was just taken.'); }
  }
  if (path === '/api/auth/login' && method === 'POST') {
    const who = String(body.login || '').trim().toLowerCase(), pw = String(body.password || '');
    const [okA, okB, u] = await Promise.all([rate(env, 'login:' + ip, 20, 600), rate(env, 'loginu:' + who, 10, 600), env.DB.prepare('SELECT * FROM users WHERE (username_lc=? OR email_lc=?) AND pass_hash IS NOT NULL').bind(who, who).first()]);
    if (!okA || !okB) return err('rate_limited', 429, 'Too many attempts. Try again in a few minutes.');
    const dummy = '00'.repeat(16); const h = await hashPw(pw, u ? u.pass_salt : dummy);   // same work either way (no user enumeration by timing)
    if (!u || !(await safeEq(h.hash, u.pass_hash))) return err('bad_login', 401, 'Wrong username / email or password.');
    const [ck, st] = await Promise.all([startSession(env, url, u.id), state(env, u, null)]); st.devActive = st.isDeveloperAccount && st.user.dev;   // user.dev = this configured account has activated Developer Mode before (read from the database)
    if (st.devActive) { later(ensureDevReward(env, u.id)); st.again = 1; }
    return out(st, 200, { 'set-cookie': ck });
  }
  if (path === '/api/auth/logout' && method === 'POST') {
    const s = await sessionUser(env, request); if (s) { await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(s.th).run(); await noteOff(env, s.user.id, now); }   // also revokes developer privileges
    return out({ ok: true }, 200, { 'set-cookie': setCookie(url, 'sc_session', '', 0) });
  }
  // ---- everything below needs a session
  const s = await sessionUser(env, request); if (!s) return err('unauthenticated', 401);
  const uid = s.user.id;
  if (path === '/api/me') {
    if (s.dev) await ensureDevReward(env, s.user.id);
    let hd; if (s.exp - now < 15 * 86400e3) { await env.DB.prepare('UPDATE sessions SET expires_at=? WHERE token_hash=?').bind(now + 30 * 86400e3, s.th).run(); hd = { 'set-cookie': setCookie(url, 'sc_session', s.tok, 30 * 86400) }; }
    const [st, mod] = await Promise.all([state(env, s.user, s), modNotices(env, uid, now)]); st.mod = mod; return out(st, 200, hd);
  }
  if (path === '/api/save' && method === 'POST') {   // settings / look / friends only: the wallet, cars, mods and achievements can NOT be set from here
    const data = body.data && typeof body.data === 'object' ? body.data : {};
    if (data.cur !== undefined) { const c = Number(data.cur); if (!Number.isInteger(c) || !CARS[c] || !(await env.DB.prepare('SELECT 1 x FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, c).first())) delete data.cur; else data.cur = c; }   // the car shown on the profile must really be owned
    const str = JSON.stringify(data); if (str.length > 20000) return err('too_big', 413);
    const r = await env.DB.prepare('UPDATE profiles SET data=?, version=version+1, updated_at=? WHERE user_id=? AND version=?').bind(str, now, uid, Number(body.version) || 0).run();
    const p = await env.DB.prepare('SELECT data,version FROM profiles WHERE user_id=?').bind(uid).first();
    if (!r.meta.changes) return out({ error: 'stale', message: 'A newer save from another device exists.', profile: { data: JSON.parse(p.data), version: p.version } }, 409);
    return out({ ok: true, version: p.version });
  }
  if (path === '/api/username' && method === 'POST') {
    const u = cleanUser(body.username); if (!validUser(u)) return err('bad_username', 400, 'Username: 3-16 letters, numbers or _ (some names are reserved).');
    if (now - s.user.last_name_change < 60000) return err('too_fast', 429, 'Wait a minute before changing your name again.');
    try { const r = await env.DB.prepare('UPDATE users SET username=?, username_lc=?, last_name_change=? WHERE id=?').bind(u, u.toLowerCase(), now, uid).run(); return out({ ok: true, username: u }); } catch (e) { return err('username_taken', 409, 'That username is taken.'); }
  }
  if (path === '/api/abuse' && method === 'POST') {   // developer only, checked here on the server
    const who = await sessionUser(env, request); if (!who || !who.dev) return err('forbidden', 403);
    return out(await abuseAct(env, body));
  }
  if (path === '/api/buy-car' && method === 'POST') {
    const car = Number(body.car); if (!Number.isInteger(car) || car < 0 || car >= CARS.length) return err('bad_car', 400);
    if (CARS[car].rare) return err('exclusive', 403, 'The ' + CARS[car].n + ' cannot be bought: ' + (CARS[car].gift ? 'only the developer can give it.' : 'win it in the season or lobby events.'));
    if (await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, car).first()) return err('owned', 409, 'You already own this car.');
    { const need = carLevel(CARS[car].pr), lv = await levelForUid(env, uid); if (lv < need && !(env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID)) return err('level', 403, 'Reach level ' + need + ' to buy this car.'); }
    const price = Math.round(CARS[car].pr * ((await perks(env)).off ? .9 : 1)) * 100, ok = await spendUser(env, uid, price, 'car', null, (g, txid) => [env.DB.prepare('INSERT OR IGNORE INTO vehicles(user_id,car_id,ref,acquired_at) SELECT ?,?,?,? WHERE ' + g).bind(uid, car, txid, now, txid)]);
    if (!ok) return err('insufficient', 402, 'Not enough credits.'); await checkAch(env, uid); return out(await state(env, s.user, s));
  }
  if (path === '/api/mods' && method === 'POST') {
    const car = Number(body.car); if (!Number.isInteger(car) || car < 0 || car >= CARS.length) return err('bad_car', 400);
    if (!(await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, car).first())) return err('not_owned', 403, 'You do not own this car.');
    if (CARS[car].gift) return err('fixed', 403, 'This car stays exactly as it is.');
    const col = v => (v === null || v === undefined || v === -1) ? null : (Number.isInteger(v) && v >= 0 && v <= 0xffffff ? v : undefined);
    const nw = { pri: col(body.pri), sec: col(body.sec), rim: col(body.rim), plate: String(body.plate || '').toUpperCase().replace(/[^A-Z0-9 -]/g, '').slice(0, 8) };
    if (nw.pri === undefined || nw.sec === undefined || nw.rim === undefined) return err('bad_color', 400);
    const old = (await env.DB.prepare('SELECT pri,sec,rim,plate,extra FROM vehicle_mods WHERE user_id=? AND car_id=?').bind(uid, car).first()) || { pri: null, sec: null, rim: null, plate: '', extra: '{}' };
    let ox = {}; try { ox = JSON.parse(old.extra || '{}'); } catch (e) { /* */ }
    const bx = body.extra && typeof body.extra === 'object' ? body.extra : ox, nx = {}, lv = await levelForUid(env, uid), isDev = !!(env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID);
    let price = 0;
    const earned = { wheel: 4 }, LIV = 11, thisLiv = LIV + new Date(now).getUTCMonth();   // decals 11 to 22: the twelve season liveries, won together with that month's season car
    for (const k of ['spoiler', 'wheel', 'tint', 'decal', 'tyre']) { let v = Math.floor(Number(bx[k]) || 0); if (k === 'decal' && v === 5) v = thisLiv; if (k === 'decal' && CARS[car].dev) v = 0;   // the Developer Car keeps its own lettering
      if (v < 0 || v > EXTRA[k].max || (k === 'decal' && v > 4 && v < LIV)) return err('bad_extra', 400); nx[k] = v;
      if (k === 'decal' && v >= LIV) { if (!isDev && v !== ox.decal && !(ox.decal === 5 && v === thisLiv) && !(await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, SEASON_CAR0 + v - LIV).first())) return err('locked', 403, 'Finish tier 5 of ' + THEMES[v - LIV][0] + ' to win its livery.'); continue; }
      if (v && v === earned[k] && v !== (ox[k] || 0) && !isDev) { const sv = await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, 'km:' + car).first(); if (!sv || sv.v < 100000) return err('locked', 403, 'Drive this car 100 km to unlock Mastery wheels.'); continue; }
      if (v && v === earned[k]) continue;
      if (v && v !== (ox[k] || 0)) { if (lv < EXTRA[k].lvl && !isDev) return err('level', 403, 'Reach level ' + EXTRA[k].lvl + ' to unlock this.'); price += EXTRA[k].price; } }
    { const v = bx.neon === null || bx.neon === undefined || bx.neon === -1 ? null : Number(bx.neon); if (v !== null && !(Number.isInteger(v) && v >= 0 && v <= 0xffffff)) return err('bad_extra', 400); nx.neon = v; if (v !== null && v !== (ox.neon ?? null)) { if (lv < EXTRA.neon.lvl && !isDev) return err('level', 403, 'Reach level ' + EXTRA.neon.lvl + ' to unlock neon.'); price += EXTRA.neon.price; } }
    { const v = bx.num === null || bx.num === undefined || bx.num === '' ? null : Math.floor(Number(bx.num)); if (v !== null && !(v >= 0 && v <= 99)) return err('bad_extra', 400, 'Race numbers go from 0 to 99.'); if (v !== null && !CARS[car].dev) nx.num = v; }
    const nxs = JSON.stringify(nx); for (const k of ['pri', 'sec', 'rim']) if (nw[k] !== null && nw[k] !== old[k]) price += MODP[k]; if (nw.plate && nw.plate !== old.plate) price += MODP.plate;
    if (isDev) price = 0;   // every upgrade is unlocked and free for the developer
    const up = (g, txid) => [env.DB.prepare('INSERT INTO vehicle_mods(user_id,car_id,pri,sec,rim,plate,extra) SELECT ?,?,?,?,?,?,? WHERE ' + (price ? g : '1=1') + ' ON CONFLICT(user_id,car_id) DO UPDATE SET pri=excluded.pri, sec=excluded.sec, rim=excluded.rim, plate=excluded.plate, extra=excluded.extra').bind(uid, car, nw.pri, nw.sec, nw.rim, nw.plate, nxs, ...(price ? [txid] : []))];
    if (price) { if (!(await spendUser(env, uid, price, 'mods', null, up))) return err('insufficient', 402, 'Not enough credits.'); } else await env.DB.batch(up('', ''));
    await checkAch(env, uid); return out(await state(env, s.user, s));
  }
  if (path === '/api/earn' && method === 'POST') {   // 0.50 per second of real driving: the SERVER counts the time, the client only reports distance
    const w = await env.DB.prepare('SELECT last_tick,last_seq FROM wallets WHERE user_id=?').bind(uid).first(), seq = Number(body.seq) || 0, dist = Math.max(0, Math.min(5000, Number(body.dist) || 0));
    if (seq <= w.last_seq) return err('replay', 409); const gap = w.last_tick ? Math.min(20, (now - w.last_tick) / 1000) : 0;
    await env.DB.prepare('UPDATE wallets SET last_tick=?, last_seq=? WHERE user_id=?').bind(now, seq, uid).run();
    const active = Math.min(gap, Math.max(0, Number(body.ds) || 0)), speed = active > 0 ? dist / active : 0;   // seconds really driven (never more than the server-measured gap)
    if (active < 3 || speed < 1.5 || speed > 140 || body.paused || body.hidden) return out({ credited: 0, wallet: (await env.DB.prepare('SELECT cents FROM wallets WHERE user_id=?').bind(uid).first()).cents });
    const cents = Math.round(active * 50), bal = await creditUser(env, uid, cents, 'driving', 'drive:' + uid + ':' + seq); await addProgress(env, uid, 'drive', Math.min(dist, active * 70));
    { const car = Number(body.car); if (Number.isInteger(car) && car >= 0 && car < CARS.length && await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, car).first()) await bump(env, uid, 'km:' + car, Math.round(Math.min(dist, active * 70))).run(); }
    return out({ credited: cents, wallet: bal, walletText: fmtMoney(bal) });
  }
  if (path === '/api/fine' && method === 'POST') {   // crash fines in single-player pickup mode: capped, never below zero
    const cents = Math.min(20000, Math.round(Number(body.amount) * 100) || 0); if (cents <= 0) return err('bad_amount', 400); if (!(await rate(env, 'fine:' + uid, 12, 60))) return err('rate_limited', 429);
    await env.DB.batch([env.DB.prepare('UPDATE wallets SET cents=MAX(0,cents-?) WHERE user_id=?').bind(cents, uid), env.DB.prepare('INSERT INTO transactions(id,user_id,kind,amount_cents,balance_after,created_at) SELECT ?,?,\'fine\',?,cents,? FROM wallets WHERE user_id=?').bind(newId('tx'), uid, -cents, now, uid)]);
    const bal = (await env.DB.prepare('SELECT cents FROM wallets WHERE user_id=?').bind(uid).first()).cents; return out({ wallet: bal, walletText: fmtMoney(bal) });
  }
  if (path === '/api/spend-fuel' && method === 'POST') {
    const kind = String(body.kind), units = Math.max(0, Math.min(1000, Number(body.units) || 0)); if (!FUEL[kind] || !units) return err('bad_request', 400);
    const cents = Math.round(units * FUEL[kind]), ok = cents === 0 || await spendUser(env, uid, cents, 'fuel', null, () => []); const bal = (await env.DB.prepare('SELECT cents FROM wallets WHERE user_id=?').bind(uid).first()).cents;
    return out({ ok, wallet: bal, walletText: fmtMoney(bal) }, ok ? 200 : 402);
  }
  if (path === '/api/reward' && method === 'POST') {   // single-player pickup-mode drop-offs: amount and rate are capped (online job rewards are paid by the game server itself)
    const cents = Math.round(Number(body.amount) * 100); if (!(cents > 0) || cents > 30000) return err('bad_amount', 400);
    if (!(await rate(env, 'rw:' + uid, 8, 60))) return err('rate_limited', 429);
    const bal = await creditUser(env, uid, cents, 'pickup', 'pickup:' + uid + ':' + String(body.nonce || now)); return out({ wallet: bal, walletText: fmtMoney(bal || 0) });
  }
  if (path === '/api/badge' && method === 'POST') {
    const key = body.key ? String(body.key) : null; if (key && (!ACH[key] || !(await env.DB.prepare('SELECT 1 FROM badges WHERE user_id=? AND key=?').bind(uid, key).first()))) return err('not_unlocked', 403);
    await env.DB.prepare('UPDATE users SET badge=? WHERE id=?').bind(key, uid).run(); return out({ ok: true });
  }
  if (path === '/api/achievements') return out({ list: ACH });
  { body.__q = url.search.slice(1); const pr = await progressionRoutes(path, method, body, env, uid, s, now); if (pr) return pr; }

  // ---- developer mode (every check is server-side; the account id AND the secret code are both required)
  if (path === '/api/dev/check' && method === 'POST') {
    // Only the configured developer account is ever compared with the secret. Everybody else just gets match:false and nothing is sent anywhere else.
    if (!env.DEVELOPER_USER_ID || !env.DEVELOPER_SECRET || uid !== env.DEVELOPER_USER_ID) return out({ match: false });
    if (!(await rate(env, 'dev:' + uid, 10, 300))) return err('rate_limited', 429);
    if (!(await safeEq(String(body.text || '').trim(), env.DEVELOPER_SECRET))) return out({ match: false });
    await env.DB.batch([env.DB.prepare('UPDATE sessions SET dev_until=? WHERE token_hash=?').bind(now + 8 * 3600e3, s.th), env.DB.prepare('INSERT OR IGNORE INTO developer_records(user_id) VALUES(?)').bind(uid), env.DB.prepare('UPDATE users SET role=\'developer\' WHERE id=?').bind(uid)]);
    const reward = await ensureDevReward(env, uid);
    return out({ match: true, reward, ...(await state(env, { ...s.user, role: 'developer' }, { dev: true })) });
  }
  if (path === '/api/dev/gift' && method === 'POST') {
    if (!s.dev) return err('forbidden', 403);
    if (!(await rate(env, 'gift:' + uid, 30, 600))) return err('rate_limited', 429);
    const car = Number(body.car), name = cleanUser(body.username).toLowerCase(); if (!Number.isInteger(car) || car < 1 || car >= CARS.length || CARS[car].dev) return err('bad_car', 400, 'That vehicle cannot be gifted.');
    const rc = await env.DB.prepare('SELECT id,username FROM users WHERE username_lc=?').bind(name).first(); if (!rc) return err('no_player', 404, 'No player with that username.');
    const gid = newId('gift'), r = await env.DB.batch([env.DB.prepare('INSERT OR IGNORE INTO vehicles(user_id,car_id,ref,acquired_at) VALUES(?,?,?,?)').bind(rc.id, car, gid, now), env.DB.prepare('INSERT INTO developer_gifts(id,developer_id,recipient_id,car_id,created_at) SELECT ?,?,?,?,? WHERE EXISTS(SELECT 1 FROM vehicles WHERE user_id=? AND car_id=? AND ref=?)').bind(gid, uid, rc.id, car, now, rc.id, car, gid)]);
    if (!r[0].meta.changes) return err('already_owned', 409, rc.username + ' already owns this car.');
    if (CARS[car].gift) await tellRoom(env, rc.id, { act: 'giftcar' });   // drives in it at once, also in a running lobby
    await checkAch(env, rc.id); return out({ ok: true, gift: { id: gid, ci: car, recipient: rc.username, car: CARS[car].n, developer: s.user.username }, announce: { room: String(body.room || '') } });
  }
  if (path.startsWith('/api/dev/') && !['/api/dev/check', '/api/dev/gift'].includes(path)) {
    if (!s.dev) return err('forbidden', 403);   // every portal action is verified here, server-side
    if (path === '/api/dev/search') {
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16); if (!q) return out({ players: [] });
      const r = await env.DB.prepare('SELECT username,type FROM users WHERE username_lc LIKE ? ORDER BY username_lc LIMIT 10').bind(q + '%').all(); return out({ players: r.results });
    }
    if (path === '/api/dev/stats') {
      const [u, g, c, h] = await env.DB.batch([env.DB.prepare('SELECT COUNT(*) total, SUM(type=\'registered\') registered FROM users'), env.DB.prepare('SELECT COUNT(*) n FROM developer_gifts'), env.DB.prepare('SELECT COUNT(*) n, COALESCE(SUM(amount_cents),0) sum FROM developer_currency_gifts'), env.DB.prepare('SELECT 1')]);
      let online = null; try { const l = await (await env.DIRECTORY.get(env.DIRECTORY.idFromName('main')).fetch('https://dir/list')).json(); online = l.lobbies.reduce((a, x) => a + x.count, 0); } catch (e) { /* not available */ }
      return out({ verified: true, developer: s.user.username, totalPlayers: u.results[0].total, registered: u.results[0].registered || 0, online, vehicleGifts: g.results[0].n, currencyGifts: c.results[0].n, currencyGiftedCents: c.results[0].sum });
    }
    if (path === '/api/dev/history') {
      const r = await env.DB.batch([env.DB.prepare('SELECT g.created_at at, u.username recipient, g.car_id car FROM developer_gifts g JOIN users u ON u.id=g.recipient_id ORDER BY g.created_at DESC LIMIT 30'), env.DB.prepare('SELECT g.created_at at, u.username recipient, g.amount_cents cents FROM developer_currency_gifts g JOIN users u ON u.id=g.recipient_id ORDER BY g.created_at DESC LIMIT 30')]);
      const list = [...r[0].results.map(x => ({ kind: 'vehicle', at: x.at, recipient: x.recipient, detail: (CARS[x.car] || { n: 'Vehicle' }).n })), ...r[1].results.map(x => ({ kind: 'currency', at: x.at, recipient: x.recipient, detail: '$' + fmtMoney(x.cents) }))].sort((a, b) => b.at - a.at).slice(0, 40);
      return out({ history: list });
    }
    if (path === '/api/dev/gift-currency' && method === 'POST') {   // money only: no cars, no catalogue, a username and an amount
      if (!(await rate(env, 'gift:' + uid, 30, 600))) return err('rate_limited', 429);
      const cents = Math.round(Number(body.amount) * 100), name = cleanUser(body.username).toLowerCase();
      if (!Number.isFinite(cents) || cents < 1 || cents > 1000000000) return err('bad_amount', 400, 'Enter an amount between 0.01 and 10,000,000.00.');
      const rc = await env.DB.prepare('SELECT id,username FROM users WHERE username_lc=?').bind(name).first(); if (!rc) return err('no_player', 404, 'No player with that username.');
      const gid = newId('cgift'), bal = await creditUser(env, rc.id, cents, 'developer_gift', 'devcash:' + gid, 'gifted');
      if (bal === null) return err('failed', 500, 'The gift could not be applied.');
      await env.DB.prepare('INSERT INTO developer_currency_gifts(id,developer_id,recipient_id,amount_cents,created_at) VALUES(?,?,?,?,?)').bind(gid, uid, rc.id, cents, now).run();
      return out({ ok: true, gift: { id: gid, recipient: rc.username, amountCents: cents, amountText: fmtMoney(cents), developer: s.user.username }, announce: { room: String(body.room || '') } });
    }
    return err('not_found', 404);
  }
  return err('not_found', 404);
}

// ================================================================ progression: XP + levels, challenges, leaderboards, friends, profiles
export const DEV_LEVEL = 341;
export const levelOf = xp => Math.floor(Math.sqrt(Math.max(0, xp) / 100)) + 1;          // L2 = 100 xp, L5 = 1,600, L10 = 8,100
export const xpForLevel = l => (l - 1) * (l - 1) * 100;
export const DEV_XP = xpForLevel(DEV_LEVEL) + Math.round((xpForLevel(DEV_LEVEL + 1) - xpForLevel(DEV_LEVEL)) * .68);   // the developer starts inside his level and collects XP like everybody else
export const dayKey = (t = Date.now()) => new Date(t).toISOString().slice(0, 10);
export function weekKey(t = Date.now()) {   // ISO week, e.g. 2026-W51 (weeks start on Monday, UTC)
  const n = new Date(t), d = new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate())), dn = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dn); const ys = Date.UTC(d.getUTCFullYear(), 0, 1);
  return d.getUTCFullYear() + '-W' + String(Math.ceil(((d - ys) / 864e5 + 1) / 7)).padStart(2, '0');
}
// car level requirements (by price) + extra customisation prices / levels. The developer account is never level-locked.
export const carLevel = pr => pr <= 0 ? 1 : pr < 52800 ? 3 : pr < 92400 ? 6 : pr < 132000 ? 10 : pr < 198000 ? 14 : 18;
export const EXTRA = { spoiler: { max: 3, price: 40000, lvl: 2 }, wheel: { max: 4, price: 30000, lvl: 1 }, tint: { max: 3, price: 20000, lvl: 1 }, tyre: { max: 7, price: 5000, lvl: 1 }, decal: { max: 22, price: 35000, lvl: 3 }, neon: { price: 80000, lvl: 5 } };
export const DAILY = [
  { key: 'drive', name: 'Road Trip', desc: 'Drive 10 km', target: 10000, reward: 1500, xp: 120 },
  { key: 'drift', name: 'Sideways', desc: 'Score 15,000 drift points', target: 15000, reward: 2000, xp: 150 },
  { key: 'nearmiss', name: 'Close Call', desc: 'Get 10 near misses in traffic', target: 10, reward: 1500, xp: 120 },
  { key: 'deliver', name: 'Courier', desc: 'Complete 3 deliveries or pickup drops', target: 3, reward: 2500, xp: 150 },
  { key: 'race', name: 'Racer', desc: 'Finish an online race', target: 1, reward: 3000, xp: 200 },
  { key: 'earn', name: 'Payday', desc: 'Earn $5,000.00', target: 500000, reward: 1500, xp: 120 },
  { key: 'escape', name: 'Getaway', desc: 'Escape a police chase', target: 1, reward: 2500, xp: 180 },
  { key: 'likes', name: 'Show Off', desc: 'Get 3 likes at the Car Meet', target: 3, reward: 1500, xp: 120 },
  { key: 'event', name: 'Event Hunter', desc: 'Win a lobby event', target: 1, reward: 4000, xp: 250 },
];
export const WEEKLY = [
  { key: 'drive', name: 'Long Haul', desc: 'Drive 100 km this week', target: 100000, reward: 15000, xp: 800 },
  { key: 'race', name: 'Season Racer', desc: 'Finish 5 online races', target: 5, reward: 20000, xp: 1000 },
  { key: 'deliver', name: 'Logistics Boss', desc: 'Complete 20 deliveries', target: 20, reward: 20000, xp: 1000 },
  { key: 'drift', name: 'Drift King', desc: 'Score 200,000 drift points', target: 200000, reward: 15000, xp: 800 },
];
export function dailySet(day) {   // the same 3 challenges for everyone on a given day
  let h = 2166136261; for (const ch of day) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  const pool = DAILY.slice(), out = []; while (out.length < 3) { h = Math.imul(h ^ (h >>> 13), 2654435761) >>> 0; out.push(pool.splice(h % pool.length, 1)[0]); } return out;
}
async function getXp(env, uid) { const r = await env.DB.prepare("SELECT v FROM stats WHERE user_id=? AND k='xp'").bind(uid).first(); return r ? r.v : 0; }
export async function levelForUid(env, uid) { return levelOf(await getXp(env, uid)); }
/** what stands over a car (name, level, badge, crew tag, developer), fresh from the database for up to 40 players in one question */
export async function tagsFor(env, uids) {
  const ids = [...new Set(uids)].slice(0, 40), out = new Map(); if (!env.DB || !ids.length) return out; await ensureSchema(env);
  const rows = (await env.DB.prepare("SELECT u.id, u.username, u.badge, (SELECT s.v FROM stats s WHERE s.user_id=u.id AND s.k='xp') xp, (SELECT c.tag FROM crew_members m JOIN crews c ON c.id=m.crew_id WHERE m.user_id=u.id) tag FROM users u WHERE u.id IN (" + ids.map(() => '?').join(',') + ')').bind(...ids).all()).results;
  for (const r of rows) out.set(r.id, { name: r.username, lv: levelOf(r.xp || 0), badge: badgeIcon(r.badge) || null, crew: r.tag || '', dev: await hasDevBadge(env, r.id) });
  return out;
}
export async function addProgress(env, uid, key, amount) {
  amount = Math.floor(amount); if (!env.DB || !uid || !(amount > 0)) return;
  const now = Date.now(), st = [], put = (period, c) => st.push(env.DB.prepare('INSERT INTO challenge_progress(user_id,period,key,progress,claimed) VALUES(?,?,?,?,0) ON CONFLICT(user_id,period,key) DO UPDATE SET progress=MIN(?,progress+excluded.progress)').bind(uid, period, c.key, Math.min(c.target, amount), c.target));
  for (const c of dailySet(dayKey(now))) if (c.key === key) put('d:' + dayKey(now), c);
  for (const c of WEEKLY) if (c.key === key) put('w:' + weekKey(now), c);
  if (st.length) await env.DB.batch(st);
}
/** called after a successful credit: XP, weekly totals, delivery counts, challenge progress */
async function afterCredit(env, uid, cents, kind, statKey) {
  if (statKey !== 'earned') return;
  const wk = weekKey(), xg = Math.max(1, Math.floor(cents / 500 / ((await perks(env)).cash2 ? 2 : 1))) * ((await perks(env)).xp2 ? 2 : 1), st = [bump(env, uid, 'xp', xg), bump(env, uid, 'sxp:' + seasonKey(), xg), bump(env, uid, 'earned_w:' + wk, cents)];
  if (kind === 'job' || kind === 'pickup') st.push(bump(env, uid, 'deliveries', 1), bump(env, uid, 'deliveries_w:' + wk, 1));
  await env.DB.batch(st); await addProgress(env, uid, 'earn', cents); if (kind === 'job' || kind === 'pickup') await addProgress(env, uid, 'deliver', 1);
}
/** race finished on the game server (server-authoritative time) */
export async function recordRace(env, uid, route, ms) {
  if (!env.DB || !uid || !(ms > 0)) return; await ensureSchema(env); const wk = weekKey(), now = Date.now();
  const up = p => env.DB.prepare('INSERT INTO race_times(route,user_id,period,ms,at) VALUES(?,?,?,?,?) ON CONFLICT(route,user_id,period) DO UPDATE SET ms=MIN(ms,excluded.ms), at=CASE WHEN excluded.ms<ms THEN excluded.at ELSE at END').bind(String(route).slice(0, 24), uid, p, Math.round(ms), now);
  const raceXp = (await perks(env)).xp2 ? 200 : 100;
  await env.DB.batch([up('all'), up(wk), bump(env, uid, 'races', 1), bump(env, uid, 'races_w:' + wk, 1), bump(env, uid, 'xp', raceXp), bump(env, uid, 'sxp:' + seasonKey(), raceXp)]);
  await addProgress(env, uid, 'race', 1);
}
export async function recordProgress(env, uid, key, n) { if (!env.DB) return; await ensureSchema(env); await addProgress(env, uid, key, n); if (key === 'event') { await bump(env, uid, 'events_won', 1).run(); await env.DB.prepare("INSERT OR IGNORE INTO vehicles(user_id,car_id,ref,acquired_at) SELECT ?1,?2,'events',?3 WHERE (SELECT v FROM stats WHERE user_id=?1 AND k='events_won')>=?4").bind(uid, RARE_CAR, Date.now(), RARE_EVENTS).run(); } if (key === 'likes') await env.DB.batch([bump(env, uid, 'likes_w:' + weekKey(), n), bump(env, uid, 'likes', n)]); }
const ROOM_RE = /^(pub-\d{1,4}|meet-\d{1,2}|priv-[A-HJ-NP-Z2-9]{6})$/;
async function pubUser(env, u) {   // public bits of a player for lists
  const xp = await getXp(env, u.id); return { id: u.id, username: u.username, level: levelOf(xp), badge: badgeIcon(u.badge) };
}
async function progressionRoutes(path, method, body, env, uid, s, now) {
  // ---- challenges
  if (path === '/api/challenges') {
    const d = dayKey(now), w = weekKey(now), rows = (await env.DB.prepare('SELECT period,key,progress,claimed FROM challenge_progress WHERE user_id=? AND period IN (?,?)').bind(uid, 'd:' + d, 'w:' + w).all()).results;
    const get = (p, k) => rows.find(r => r.period === p && r.key === k) || { progress: 0, claimed: 0 };
    const DV = !!(env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID);
    const map = (list, p) => list.map(c => ({ ...c, period: p[0], progress: DV ? Math.max(get(p, c.key).progress, c.target || 1) : get(p, c.key).progress, claimed: DV || !!get(p, c.key).claimed }));
    const st = (await env.DB.prepare("SELECT k,v FROM stats WHERE user_id=? AND k IN ('streak','streak_day')").bind(uid).all()).results, sv = k => (st.find(r => r.k === k) || {}).v || 0;
    const today = +d.replace(/-/g, ''), yest = +dayKey(now - 864e5).replace(/-/g, ''), streak = sv('streak_day') === today || sv('streak_day') === yest ? sv('streak') : 0;
    const next = Math.min(7, (sv('streak_day') === yest ? streak : 0) + 1), midnight = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), new Date(now).getUTCDate() + 1);
    return out({ day: d, week: w, daily: map(dailySet(d), 'd:' + d), weekly: map(WEEKLY, 'w:' + w), streak, bonusReady: !DV && sv('streak_day') !== today, bonusNext: next * 500, resetIn: midnight - now });
  }
  if (path === '/api/challenges/claim' && method === 'POST') {
    const per = body.period === 'w' ? 'w:' + weekKey(now) : 'd:' + dayKey(now), list = body.period === 'w' ? WEEKLY : dailySet(dayKey(now)), c = list.find(x => x.key === String(body.key));
    if (!c) return err('bad_challenge', 400);
    const r = await env.DB.prepare('UPDATE challenge_progress SET claimed=1 WHERE user_id=? AND period=? AND key=? AND claimed=0 AND progress>=?').bind(uid, per, c.key, c.target).run();
    if (!r.meta.changes) return err('not_ready', 409, 'Not finished yet, or already claimed.');
    const bal = await creditUser(env, uid, c.reward * 100, 'challenge', 'ch:' + uid + ':' + per + ':' + c.key); await bump(env, uid, 'xp', c.xp * ((await perks(env)).xp2 ? 2 : 1)).run(); await bump(env, uid, 'challenges', 1).run();
    return out({ ok: true, reward: c.reward, xp: c.xp, wallet: bal, walletText: fmtMoney(bal || 0) });
  }
  if (path === '/api/daily-bonus' && method === 'POST') {   // log in each day: $500 x streak (max 7 days)
    const today = +dayKey(now).replace(/-/g, ''), yest = +dayKey(now - 864e5).replace(/-/g, '');
    const st = (await env.DB.prepare("SELECT k,v FROM stats WHERE user_id=? AND k IN ('streak','streak_day')").bind(uid).all()).results, sv = k => (st.find(r => r.k === k) || {}).v || 0;
    if (sv('streak_day') === today) return err('claimed', 409, 'Already claimed today.');
    const streak = sv('streak_day') === yest ? sv('streak') + 1 : 1, amt = 500 * Math.min(7, streak);
    const bal = await creditUser(env, uid, amt * 100, 'daily_bonus', 'daily:' + uid + ':' + today);
    if (bal === null) return err('claimed', 409, 'Already claimed today.');
    await env.DB.batch([env.DB.prepare("INSERT INTO stats(user_id,k,v) VALUES(?,'streak',?) ON CONFLICT(user_id,k) DO UPDATE SET v=excluded.v").bind(uid, streak), env.DB.prepare("INSERT INTO stats(user_id,k,v) VALUES(?,'streak_day',?) ON CONFLICT(user_id,k) DO UPDATE SET v=excluded.v").bind(uid, today), bump(env, uid, 'xp', 50 * Math.min(7, streak))]);
    return out({ ok: true, streak, reward: amt, wallet: bal, walletText: fmtMoney(bal) });
  }
  // ---- skill bonuses (drift combos, near misses, police escapes): amounts and rates are capped on the server
  if (path === '/api/bonus' && method === 'POST') {
    const kind = String(body.kind); let cents = 0, prog = 0;
    if (kind === 'drift') { const sc = Math.max(0, Math.min(60000, Math.floor(Number(body.score) || 0))); if (sc < 500) return err('too_small', 400); if (!(await rate(env, 'bd:' + uid, 10, 60))) return err('rate_limited', 429); cents = Math.min(40000, sc); prog = sc; }
    else if (kind === 'nearmiss') { const n = Math.max(1, Math.min(3, Math.floor(Number(body.count) || 1))); if (!(await rate(env, 'bn:' + uid, 20, 60))) return err('rate_limited', 429); cents = 2500 * n; prog = n; }
    else if (kind === 'escape') { const st = Math.max(1, Math.min(5, Math.floor(Number(body.stars) || 1))); if (!(await rate(env, 'be:' + uid, 3, 600))) return err('rate_limited', 429); cents = 30000 * st; prog = 1; }
    else if (kind === 'tutorial') { const bal = await creditUser(env, uid, 25000, 'tutorial', 'tutorial:' + uid); try { await env.DB.prepare("INSERT INTO stats(user_id,k,v) VALUES(?,'school',1) ON CONFLICT(user_id,k) DO UPDATE SET v=1").bind(uid).run(); } catch (e) { /* */ } return out({ ok: bal !== null, cents: bal !== null ? 25000 : 0, wallet: bal, walletText: fmtMoney(bal || 0) }); }
    else return err('bad_kind', 400);
    { const ck = 'bcap:' + dayKey(now) + ':' + kind, cap = { drift: 400000, nearmiss: 150000, escape: 300000 }[kind], used = ((await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, ck).first()) || {}).v || 0;
      cents = Math.min(cents, cap - used); if (cents <= 0) return out({ ok: false, capped: true, cents: 0 }); await bump(env, uid, ck, cents).run(); }
    const bal = await creditUser(env, uid, cents, kind, 'bonus:' + uid + ':' + kind + ':' + now + ':' + String(body.nonce || '').slice(0, 16)); await addProgress(env, uid, kind, prog);
    return out({ ok: true, cents, wallet: bal, walletText: fmtMoney(bal || 0) });
  }
  // ---- leaderboards (weekly or all-time; top 20 + your own rank)
  if (path === '/api/leaderboard') {
    const u = new URL('http://x' + path + '?' + (body.__q || '')), board = String(u.searchParams.get('board') || 'earned'), week = u.searchParams.get('period') !== 'all', wk = weekKey(now);
    const HIDE = '-';   // everyone (guests included) sees the same boards, the developer included
    if (board === 'earned' || board === 'deliveries' || board === 'races' || board === 'xp') {
      const k = board === 'xp' ? 'xp' : week ? board + '_w:' + wk : board;
      const top = (await env.DB.prepare('SELECT s.v, u.id, u.username, u.badge, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k=\'xp\') xp FROM stats s JOIN users u ON u.id=s.user_id WHERE s.k=? AND s.v>0 AND u.id<>? ORDER BY s.v DESC LIMIT 20').bind(k, HIDE).all()).results;
      const mine = await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, k).first();
      const rank = mine ? (await env.DB.prepare('SELECT COUNT(*) c FROM stats WHERE k=? AND v>? AND user_id<>?').bind(k, mine.v, HIDE).first()).c + 1 : null;
      return out({ board, period: board === 'xp' ? 'all' : week ? 'week' : 'all', week: wk, rows: top.map(r => ({ username: r.username, level: levelOf(r.xp || 0), badge: badgeIcon(r.badge), value: r.v, me: r.id === uid })), mine: mine ? { value: mine.v, rank } : null });
    }
    if (board === 'likes') {
      const k = week ? 'likes_w:' + wk : 'likes', top = (await env.DB.prepare('SELECT s.v, u.id, u.username, u.badge, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k=\'xp\') xp, (SELECT data FROM profiles p WHERE p.user_id=u.id) pd FROM stats s JOIN users u ON u.id=s.user_id WHERE s.k=? AND s.v>0 AND u.id<>? ORDER BY s.v DESC LIMIT 20').bind(k, HIDE).all()).results;
      return out({ board, period: week ? 'week' : 'all', week: wk, rows: top.map(r => { let car = 0; try { car = Number(JSON.parse(r.pd || '{}').cur) || 0; } catch (e) { /* */ } return { username: r.username, level: levelOf(r.xp || 0), badge: badgeIcon(r.badge), value: r.v, car, me: r.id === uid }; }), mine: await (async () => { const m = await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, k).first(); return m && m.v > 0 ? { value: m.v, rank: (await env.DB.prepare('SELECT COUNT(*) c FROM stats WHERE k=? AND v>? AND user_id<>?').bind(k, m.v, HIDE).first()).c + 1 } : null; })() });
    }
    if (board === 'crews') {
      const k = week ? 'earned_w:' + wk : 'earned', top = (await env.DB.prepare('SELECT c.name, c.tag, c.color, COUNT(m.user_id) n, COALESCE(SUM((SELECT v FROM stats s WHERE s.user_id=m.user_id AND s.k=?)),0) v FROM crews c JOIN crew_members m ON m.crew_id=c.id GROUP BY c.id ORDER BY v DESC LIMIT 20').bind(k).all()).results;
      const mine = await crewOf(env, uid);
      return out({ board, period: week ? 'week' : 'all', week: wk, rows: top.map(r => ({ username: '[' + r.tag + '] ' + r.name, level: r.n, badge: '', value: r.v, me: !!(mine && mine.tag === r.tag), crew: 1 })), mine: null });
    }
    if (board === 'race') {
      const races = ROUTES.filter(r => r.type === 'race').map(r => ({ id: r.id, name: r.name, laps: r.circuit ? Array.from({ length: r.maxLaps || r.laps || 1 }, (_, i) => i + 1) : [1], def: r.circuit ? r.laps : 1, circuit: !!r.circuit }));   // one board for every race and every number of laps
      const want = /^(r\d{1,2}):(\d)$/.exec(u.searchParams.get('route') || ''), rc = (want && races.find(r => r.id === want[1])) || races[0], lp = want && rc.id === want[1] && rc.laps.includes(+want[2]) ? +want[2] : rc.def, route = rc.id + ':' + lp, p = week ? wk : 'all';
      const top = (await env.DB.prepare('SELECT r.ms, u.id, u.username, u.badge, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k=\'xp\') xp FROM race_times r JOIN users u ON u.id=r.user_id WHERE r.route=? AND r.period=? AND u.id<>? ORDER BY r.ms ASC LIMIT 20').bind(route, p, HIDE).all()).results;
      const mine = await env.DB.prepare('SELECT ms FROM race_times WHERE route=? AND period=? AND user_id=?').bind(route, p, uid).first();
      const rank = mine ? (await env.DB.prepare('SELECT COUNT(*) c FROM race_times WHERE route=? AND period=? AND ms<? AND user_id<>?').bind(route, p, mine.ms, HIDE).first()).c + 1 : null;
      return out({ board, route, races, period: week ? 'week' : 'all', rows: top.map(r => ({ username: r.username, level: levelOf(r.xp || 0), badge: badgeIcon(r.badge), value: r.ms, me: r.id === uid })), mine: mine ? { value: mine.ms, rank } : null });
    }
    return err('bad_board', 400);
  }
  // ---- presence (which lobby you are in) + friends
  if (path === '/api/presence' && method === 'POST') {
    if (body.bye) { if (await rate(env, 'pb:' + uid, 30, 60)) await noteOff(env, uid, now); return out({ ok: true }); }   // the game was closed or the phone was put away
    const room = String(body.room || ''); if (room && !ROOM_RE.test(room)) return err('bad_room', 400); if (!(await rate(env, 'pr:' + uid, 20, 60))) return err('rate_limited', 429);
    await env.DB.prepare('INSERT INTO presence(user_id,room,at,car) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET room=excluded.room, at=excluded.at, car=COALESCE(excluded.car,car)').bind(uid, room, now, carNo(body.car)).run(); const [mod, cc] = await Promise.all([modNotices(env, uid, now), env.DB.prepare('SELECT MAX(id) i FROM crew_chat WHERE crew_id=(SELECT crew_id FROM crew_members WHERE user_id=?)').bind(uid).first()]); return out({ ok: true, mod, cc: (cc && cc.i) || 0 });
  }
  if (path === '/api/friends') {
    const rows = (await env.DB.prepare('SELECT f.friend_id, f.status, u.username, u.badge, p.room, p.at, p.off, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k=\'xp\') xp FROM friends f JOIN users u ON u.id=f.friend_id LEFT JOIN presence p ON p.user_id=f.friend_id WHERE f.user_id=? ORDER BY f.status, u.username_lc').bind(uid).all()).results;
    return out({ friends: rows.map(r => { const fr = r.status === 'ok', on = fr && isOn(r, now); return { id: r.friend_id, username: r.username, status: r.status, level: levelOf(r.xp || 0), badge: badgeIcon(r.badge), online: on, room: on ? r.room || '' : '', ...(fr && !on ? { seen: seenAt(r) } : {}) }; }) });
  }
  if (path === '/api/friends/add' && method === 'POST') {
    if (!(await rate(env, 'fa:' + uid, 20, 60))) return err('rate_limited', 429);
    const t = await env.DB.prepare('SELECT id, username FROM users WHERE username_lc=?').bind(cleanUser(body.username).toLowerCase()).first();
    if (!t) return err('not_found', 404, 'No player with that username.'); if (t.id === uid) return err('self', 400, 'That is you.');
    const ex = await env.DB.prepare('SELECT status FROM friends WHERE user_id=? AND friend_id=?').bind(uid, t.id).first();
    if (ex && ex.status === 'in') { await env.DB.batch([env.DB.prepare("UPDATE friends SET status='ok' WHERE user_id=? AND friend_id=?").bind(uid, t.id), env.DB.prepare("UPDATE friends SET status='ok' WHERE user_id=? AND friend_id=?").bind(t.id, uid)]); return out({ ok: true, status: 'ok', username: t.username }); }
    if (ex) return out({ ok: true, status: ex.status, username: t.username });
    if ((await env.DB.prepare('SELECT COUNT(*) c FROM friends WHERE user_id=?').bind(uid).first()).c >= 100) return err('too_many', 400, 'Friend list is full (100).');
    await env.DB.batch([env.DB.prepare("INSERT OR IGNORE INTO friends(user_id,friend_id,status,created_at) VALUES(?,?,'out',?)").bind(uid, t.id, now), env.DB.prepare("INSERT OR IGNORE INTO friends(user_id,friend_id,status,created_at) VALUES(?,?,'in',?)").bind(t.id, uid, now)]);
    return out({ ok: true, status: 'out', username: t.username });
  }
  if (path === '/api/friends/respond' && method === 'POST') {
    const id = String(body.id || ''), ex = await env.DB.prepare('SELECT status FROM friends WHERE user_id=? AND friend_id=?').bind(uid, id).first(); if (!ex || ex.status !== 'in') return err('no_request', 404);
    if (body.accept) await env.DB.batch([env.DB.prepare("UPDATE friends SET status='ok' WHERE user_id=? AND friend_id=?").bind(uid, id), env.DB.prepare("UPDATE friends SET status='ok' WHERE user_id=? AND friend_id=?").bind(id, uid)]);
    else await env.DB.batch([env.DB.prepare('DELETE FROM friends WHERE user_id=? AND friend_id=?').bind(uid, id), env.DB.prepare('DELETE FROM friends WHERE user_id=? AND friend_id=?').bind(id, uid)]);
    return out({ ok: true });
  }
  if (path === '/api/friends/remove' && method === 'POST') {
    let id = String(body.id || ''); if (!id && body.username) { const q = await env.DB.prepare('SELECT id FROM users WHERE username_lc=?').bind(cleanUser(body.username).toLowerCase()).first(); if (!q) return err('not_found', 404, 'No player with that username.'); id = q.id; }
    await env.DB.batch([env.DB.prepare('DELETE FROM friends WHERE user_id=? AND friend_id=?').bind(uid, id), env.DB.prepare('DELETE FROM friends WHERE user_id=? AND friend_id=?').bind(id, uid)]); return out({ ok: true });
  }
  // ---- public profile card (tap a name online)
  if (path === '/api/season') {
    const sx = ((await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, 'sxp:' + seasonKey(now)).first()) || {}).v || 0;
    const cl = (await env.DB.prepare("SELECT ref FROM transactions WHERE user_id=? AND ref LIKE ?").bind(uid, 'season:' + seasonKey(now) + ':%').all()).results.map(r => +r.ref.split(':')[2]);
    const ev = ((await env.DB.prepare("SELECT v FROM stats WHERE user_id=? AND k='events_won'").bind(uid).first()) || {}).v || 0, rare = !!(await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, RARE_CAR).first());
    const end = Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth() + 1, 1);
    const mast = (await env.DB.prepare("SELECT ref FROM transactions WHERE user_id=? AND kind='mastery'").bind(uid).all()).results.map(r => String(r.ref || '').split(':').slice(2).join(':'));   // "car:level" of every mastery reward this player already has
    return out({ mast, key: seasonKey(now), ...SEASON_THEME(now), sxp: sx, endsIn: end - now, tiers: SEASON_TIERS.map((t, i) => ({ ...t, label: t.label.replace('Season livery', 'Season livery (' + SEASON_THEME(now).name + ')'), tier: i + 1, claimed: cl.includes(i + 1) || !!(env.DEVELOPER_USER_ID && uid === env.DEVELOPER_USER_ID), ready: sx >= t.need })), eventsWon: ev, rareOwned: rare, rareCar: RARE_CAR, seasonCar: seasonCar(now), seasonCarOwned: !!(await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, seasonCar(now)).first()) });
  }
  if (path === '/api/season/claim' && method === 'POST') {
    const tier = Math.floor(Number(body.tier) || 0), T = SEASON_TIERS[tier - 1]; if (!T) return err('bad_tier', 400);
    const sx = ((await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, 'sxp:' + seasonKey(now)).first()) || {}).v || 0; if (sx < T.need) return err('not_yet', 403, 'Earn more season XP first.');
    const bal = await creditUser(env, uid, T.cash, 'season', 'season:' + seasonKey(now) + ':' + tier + ':' + uid, 'season_rewards'); if (bal === null) return err('claimed', 409, 'Already claimed.');
    if (tier === SEASON_TIERS.length) await env.DB.batch([bump(env, uid, 'season_livery', 1), env.DB.prepare('INSERT OR IGNORE INTO vehicles(user_id,car_id,ref,acquired_at) VALUES(?,?,?,?)').bind(uid, seasonCar(now), 'season', now)]);
    return out({ ok: true, wallet: bal, walletText: fmtMoney(bal), ...(await state(env, s.user, s)) });
  }
  if (path === '/api/rare/claim' && method === 'POST') {
    const ev = ((await env.DB.prepare("SELECT v FROM stats WHERE user_id=? AND k='events_won'").bind(uid).first()) || {}).v || 0; if (ev < RARE_EVENTS) return err('not_yet', 403, 'Win ' + RARE_EVENTS + ' lobby events to unlock the ' + CARS[RARE_CAR].n + '.');
    await env.DB.prepare('INSERT OR IGNORE INTO vehicles(user_id,car_id,ref,acquired_at) VALUES(?,?,?,?)').bind(uid, RARE_CAR, 'events', now).run(); return out(await state(env, s.user, s));
  }
  if (path === '/api/mastery/claim' && method === 'POST') {
    const car = Math.floor(Number(body.car)), lvl = Math.floor(Number(body.lvl)), L = MASTERY[lvl - 1]; if (!L || !(car >= 0 && car < CARS.length)) return err('bad', 400);
    const km = ((await env.DB.prepare('SELECT v FROM stats WHERE user_id=? AND k=?').bind(uid, 'km:' + car).first()) || {}).v || 0; if (km < L.m) return err('not_yet', 403, 'Drive this car further first.');
    const bal = await creditUser(env, uid, L.cash, 'mastery', 'mastery:' + uid + ':' + car + ':' + lvl, 'mastery'); if (bal === null) return err('claimed', 409, 'Already claimed.');
    return out({ ok: true, wallet: bal, walletText: fmtMoney(bal) });
  }
  if (path === '/api/crews/find') {   // anyone (in a crew or not) can search crews by name or tag
    if (!(await rate(env, 'cf:' + uid, 40, 60))) return err('rate_limited', 429);
    const q = String(body.q || new URLSearchParams(body.__q || '').get('q') || '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 20).toLowerCase(); if (q.length < 1) return out({ list: [] });
    const like = '%' + q.replace(/[\\%_]/g, c => '\\' + c) + '%';
    const list = (await env.DB.prepare("SELECT c.name, c.tag, c.color, c.open, c.minlv, c.about, c.logo, COUNT(m.user_id) n FROM crews c JOIN crew_members m ON m.crew_id=c.id WHERE lower(c.name) LIKE ? ESCAPE '\\' OR lower(c.tag) LIKE ? ESCAPE '\\' GROUP BY c.id ORDER BY (lower(c.tag)=?) DESC, n DESC LIMIT 12").bind(like, like, q).all()).results;
    return out({ list });
  }
  if (path === '/api/crews/view') {   // look at another crew's members without joining it
    const tag = String(body.tag || new URLSearchParams(body.__q || '').get('tag') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4); if (!tag) return err('bad', 400);
    const c = await env.DB.prepare('SELECT id, name, tag, color, open, minlv, about, logo FROM crews WHERE tag=?').bind(tag).first(); if (!c) return err('not_found', 404, 'Crew not found.');
    const mem = (await env.DB.prepare("SELECT u.username, m.role, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k='xp') xp FROM crew_members m JOIN users u ON u.id=m.user_id WHERE m.crew_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'officer' THEN 1 ELSE 2 END, xp DESC LIMIT 30").bind(c.id).all()).results;
    return out({ crew: { name: c.name, tag: c.tag, color: c.color, open: c.open, minlv: c.minlv, about: c.about, logo: c.logo }, members: mem.map(m => ({ username: m.username, role: m.role, level: levelOf(m.xp || 0) })) });
  }
  if (path === '/api/crews') {
    const mine = await crewOf(env, uid), members = mine ? (await env.DB.prepare("SELECT u.username, m.role, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k='xp') xp, (SELECT v FROM stats y WHERE y.user_id=u.id AND y.k=?) wk FROM crew_members m JOIN users u ON u.id=m.user_id WHERE m.crew_id=? ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'officer' THEN 1 ELSE 2 END, wk DESC").bind('earned_w:' + weekKey(now), mine.id).all()).results.map(r => ({ username: r.username, role: r.role, level: levelOf(r.xp || 0), week: r.wk || 0 })) : [];
    const top = (await env.DB.prepare('SELECT c.name, c.tag, c.color, c.open, c.minlv, c.about, c.logo, COUNT(m.user_id) n FROM crews c JOIN crew_members m ON m.crew_id=c.id GROUP BY c.id ORDER BY n DESC, c.created_at LIMIT 12').all()).results;
    const inv = (await env.DB.prepare('SELECT c.name, c.tag, c.color, c.logo, i.by_name FROM crew_invites i JOIN crews c ON c.id=i.crew_id WHERE i.user_id=? ORDER BY i.at DESC LIMIT 10').bind(uid).all()).results;
    const reqs = mine && (mine.role === 'owner' || mine.role === 'officer') ? (await env.DB.prepare("SELECT u.username, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k='xp') xp FROM crew_requests q JOIN users u ON u.id=q.user_id WHERE q.crew_id=? ORDER BY q.at DESC LIMIT 20").bind(mine.id).all()).results.map(x => ({ username: x.username, level: levelOf(x.xp || 0) })) : [];
    return out({ crew: mine, members, list: top, invites: inv, requests: reqs, price: 500000 });
  }
  if (path === '/api/crews/create' && method === 'POST') {
    if (s.user.type === 'guest') return err('account', 403, 'Create a free account to start a crew.');
    if (await crewOf(env, uid)) return err('in_crew', 409, 'Leave your crew first.');
    const name = String(body.name || '').replace(/[^A-Za-z0-9 _-]/g, '').replace(/\s+/g, ' ').trim().slice(0, 20), tag = String(body.tag || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4), color = Number(body.color);
    if (name.length < 3 || tag.length < 2) return err('bad_name', 400, 'Crew name: 3-20 letters. Tag: 2-4 letters or numbers.');
    if (/^(DEV|ADMIN|MOD|SLEEK)/.test(tag) || await env.DB.prepare('SELECT 1 FROM crews WHERE tag=? OR name_lc=?').bind(tag, name.toLowerCase()).first()) return err('taken', 409, 'That crew name or tag is taken.');
    const id = newId('crew'), col = Number.isInteger(color) && color >= 0 && color <= 0xffffff ? color : 0xffd23f, logo = crewLogo(body.logo);
    const rows = (g, txid) => [env.DB.prepare('INSERT INTO crews(id,name,name_lc,tag,color,owner,created_at,logo) SELECT ?,?,?,?,?,?,?,? WHERE ' + g).bind(id, name, name.toLowerCase(), tag, col, uid, now, logo, ...(txid ? [txid] : [])), env.DB.prepare("INSERT INTO crew_members(user_id,crew_id,role,joined_at) SELECT ?,?,'owner',? WHERE EXISTS(SELECT 1 FROM crews WHERE id=?)").bind(uid, id, now, id)];   // only if the payment went through
    if (!(await spendUser(env, uid, 500000, 'crew', null, rows))) return err('insufficient', 402, 'Starting a crew costs $5,000.00.');
    return out({ ok: true, crew: await crewOf(env, uid), ...(await state(env, s.user, s)) });
  }
  if (path === '/api/crews/join' && method === 'POST') {
    if (s.user.type === 'guest') return err('account', 403, 'Create a free account to join a crew.');
    if (await crewOf(env, uid)) return err('in_crew', 409, 'Leave your crew first.');
    const c = await env.DB.prepare('SELECT id, open, minlv FROM crews WHERE tag=?').bind(String(body.tag || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).first(); if (!c) return err('not_found', 404, 'No crew with that tag.');
    const invited = !!(await env.DB.prepare('SELECT 1 FROM crew_invites WHERE crew_id=? AND user_id=?').bind(c.id, uid).first());
    if (!c.open && !invited) return err('invite_only', 403, 'This crew is invite only. Ask its leader or a captain to invite you.');
    if (!invited && c.minlv > 0 && (await levelForUid(env, uid)) < c.minlv) return err('level', 403, 'This crew needs level ' + c.minlv + ' to join.');
    if ((await env.DB.prepare('SELECT COUNT(*) n FROM crew_members WHERE crew_id=?').bind(c.id).first()).n >= CREW_MAX) return err('full', 409, 'That crew is full (' + CREW_MAX + ' members).');
    await env.DB.batch([env.DB.prepare("INSERT INTO crew_members(user_id,crew_id,role,joined_at) VALUES(?,?,'member',?)").bind(uid, c.id, now), env.DB.prepare('DELETE FROM crew_invites WHERE user_id=?').bind(uid), env.DB.prepare('DELETE FROM crew_requests WHERE user_id=?').bind(uid)]); return out({ ok: true, crew: await crewOf(env, uid) });
  }
  if (path === '/api/crews/leave' && method === 'POST') {
    const c = await crewOf(env, uid); if (!c) return out({ ok: true });
    await env.DB.prepare('DELETE FROM crew_members WHERE user_id=?').bind(uid).run();
    if (c.role === 'owner') { const nx = await env.DB.prepare('SELECT user_id FROM crew_members WHERE crew_id=? ORDER BY joined_at LIMIT 1').bind(c.id).first(); if (nx) await env.DB.batch([env.DB.prepare("UPDATE crew_members SET role='owner' WHERE user_id=?").bind(nx.user_id), env.DB.prepare('UPDATE crews SET owner=? WHERE id=?').bind(nx.user_id, c.id)]); else await env.DB.prepare('DELETE FROM crew_chat WHERE crew_id=?').bind(c.id).run(), await env.DB.prepare('DELETE FROM crews WHERE id=?').bind(c.id).run(); }
    return out({ ok: true });
  }
  if (path === '/api/garage' && method === 'POST') {
    if (body.plotOnly) {   // just remember which Car Meet plot is mine (keeps the style and cars)
      const pl = Number(body.plot); if (!(Number.isInteger(pl) && pl >= -1 && pl < 16)) return err('bad_plot', 400);
      if (!(await rate(env, 'gp:' + uid, 60, 3600))) return err('rate_limited', 429);
      let g = {}; try { g = JSON.parse(((await env.DB.prepare('SELECT data FROM garages WHERE user_id=?').bind(uid).first()) || {}).data || '{}'); } catch (e) { g = {}; }
      g.plot = pl; await env.DB.prepare('INSERT INTO garages(user_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at').bind(uid, JSON.stringify(g), now).run();
      return out({ ok: true, garage: g });
    }
    const col = v => { v = Number(v); return Number.isInteger(v) && v >= 0 && v <= 0xffffff ? v : null; }, n = (v, mx) => { v = Math.floor(Number(v)); return v >= 0 && v <= mx ? v : 0; };
    const owned = (await env.DB.prepare('SELECT car_id FROM vehicles WHERE user_id=?').bind(uid).all()).results.map(r => r.car_id);
    const cars = (Array.isArray(body.cars) ? body.cars : []).map(Number).filter((c, i, a) => owned.includes(c) && a.indexOf(c) === i).slice(0, 7);
    const g = { glass: n(body.glass, 5), frame: col(body.frame), neon: body.neon === null || body.neon === -1 ? null : col(body.neon), floor: n(body.floor, 5), light: n(body.light, 3), wall: n(body.wall, 4), cars, plot: Number.isInteger(Number(body.plot)) && Number(body.plot) >= 0 && Number(body.plot) < 16 ? Number(body.plot) : -1 };
    if (!(await rate(env, 'gs:' + uid, 40, 3600))) return err('rate_limited', 429);
    await env.DB.prepare('INSERT INTO garages(user_id,data,updated_at) VALUES(?,?,?) ON CONFLICT(user_id) DO UPDATE SET data=excluded.data, updated_at=excluded.updated_at').bind(uid, JSON.stringify(g), now).run();
    return out({ ok: true, garage: g });
  }
  if (path === '/api/crews/chat') {   // private: the crew comes from the signed-in account on the server, never from the request
    const c = await crewOf(env, uid); if (!c) return err('no_crew', 403, 'Join a crew to use crew chat.');
    if (method === 'POST') {
      const text = cleanChat(String(body.text || '').replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)); if (!text) return err('empty', 400, 'Type a message first.');
      if (!(await rate(env, 'cc:' + uid, 15, 60))) return err('rate_limited', 429, 'Slow down a little.');
      if ((await modStatus(env, uid)).mute > now) return err('muted', 403, 'Your chat is muted right now.');
      await env.DB.batch([env.DB.prepare('INSERT INTO crew_chat(crew_id,user_id,name,text,at) VALUES(?,?,?,?,?)').bind(c.id, uid, s.user.username, text, now), env.DB.prepare('DELETE FROM crew_chat WHERE crew_id=?1 AND id<=(SELECT id FROM crew_chat WHERE crew_id=?1 ORDER BY id DESC LIMIT 1 OFFSET 100)').bind(c.id)]);
    }
    const after = Math.max(0, Math.floor(Number(method === 'POST' ? body.after : new URLSearchParams(body.__q || '').get('after')) || 0));
    const l = (await env.DB.prepare('SELECT id, user_id, name, text, at FROM crew_chat WHERE crew_id=? AND id>? ORDER BY id DESC LIMIT 60').bind(c.id, after).all()).results.reverse();
    return out({ tag: c.tag, list: l.map(m => ({ i: m.id, n: m.name, x: m.text, at: m.at, me: m.user_id === uid ? 1 : 0 })) });
  }
  if (path === '/api/crews/settings' && method === 'POST') {
    const c = await crewOf(env, uid); if (!c || c.role !== 'owner') return err('forbidden', 403, 'Only the crew leader can change this.');
    if (body.logo !== undefined) await env.DB.prepare('UPDATE crews SET logo=? WHERE id=?').bind(crewLogo(body.logo), c.id).run();
    if (body.color !== undefined) { const cc = Number(body.color); if (Number.isInteger(cc) && cc >= 0 && cc <= 0xffffff) await env.DB.prepare('UPDATE crews SET color=? WHERE id=?').bind(cc, c.id).run(); }
    if (body.open !== undefined) await env.DB.prepare('UPDATE crews SET open=? WHERE id=?').bind(body.open ? 1 : 0, c.id).run();
    if (body.about !== undefined) await env.DB.prepare('UPDATE crews SET about=? WHERE id=?').bind(String(body.about || '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, 140), c.id).run();
    if (body.minlv !== undefined) await env.DB.prepare('UPDATE crews SET minlv=? WHERE id=?').bind(Math.max(0, Math.min(DEV_LEVEL, Math.floor(Number(body.minlv) || 0))), c.id).run();
    return out({ ok: true });
  }
  if (path === '/api/crews/request' && method === 'POST') {
    if (s.user.type === 'guest') return err('account', 403, 'Create a free account to join a crew.');
    if (await crewOf(env, uid)) return err('in_crew', 409, 'Leave your crew first.');
    const c = await env.DB.prepare('SELECT id, name FROM crews WHERE tag=?').bind(String(body.tag || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).first(); if (!c) return err('not_found', 404, 'No crew with that tag.');
    if (!(await rate(env, 'cq:' + uid, 10, 3600))) return err('rate_limited', 429);
    await env.DB.prepare('INSERT OR REPLACE INTO crew_requests(crew_id,user_id,at) VALUES(?,?,?)').bind(c.id, uid, now).run(); return out({ ok: true, crew: c.name });
  }
  if ((path === '/api/crews/accept' || path === '/api/crews/reject') && method === 'POST') {
    const c = await crewOf(env, uid); if (!c || (c.role !== 'owner' && c.role !== 'officer')) return err('forbidden', 403, 'Only the leader and captains can do this.');
    const t = await env.DB.prepare('SELECT u.id, u.username FROM users u JOIN crew_requests q ON q.user_id=u.id WHERE u.username_lc=? AND q.crew_id=?').bind(cleanUser(body.username).toLowerCase(), c.id).first(); if (!t) return err('not_found', 404, 'That request is gone.');
    if (path === '/api/crews/reject') { await env.DB.prepare('DELETE FROM crew_requests WHERE crew_id=? AND user_id=?').bind(c.id, t.id).run(); return out({ ok: true }); }
    if (await crewOf(env, t.id)) { await env.DB.prepare('DELETE FROM crew_requests WHERE user_id=?').bind(t.id).run(); return err('in_crew', 409, t.username + ' already joined another crew.'); }
    if ((await env.DB.prepare('SELECT COUNT(*) n FROM crew_members WHERE crew_id=?').bind(c.id).first()).n >= CREW_MAX) return err('full', 409, 'Your crew is full (' + CREW_MAX + ' members).');
    await env.DB.batch([env.DB.prepare("INSERT INTO crew_members(user_id,crew_id,role,joined_at) VALUES(?,?,'member',?)").bind(t.id, c.id, now), env.DB.prepare('DELETE FROM crew_requests WHERE user_id=?').bind(t.id), env.DB.prepare('DELETE FROM crew_invites WHERE user_id=?').bind(t.id)]);
    return out({ ok: true });
  }
  if (path === '/api/crews/invite' && method === 'POST') {
    const c = await crewOf(env, uid); if (!c || (c.role !== 'owner' && c.role !== 'officer')) return err('forbidden', 403, 'Only the leader and captains can invite.');
    const t = await env.DB.prepare("SELECT id, username FROM users WHERE username_lc=? AND type='registered'").bind(cleanUser(body.username).toLowerCase()).first(); if (!t) return err('not_found', 404, 'No player with that name.');
    if (await crewOf(env, t.id)) return err('in_crew', 409, t.username + ' is already in a crew.');
    if (!(await rate(env, 'ci:' + uid, 30, 3600))) return err('rate_limited', 429);
    await env.DB.prepare('INSERT OR REPLACE INTO crew_invites(crew_id,user_id,by_name,at) VALUES(?,?,?,?)').bind(c.id, t.id, s.user.username, now).run(); return out({ ok: true, username: t.username });
  }
  if (path === '/api/crews/decline' && method === 'POST') {
    const c = await env.DB.prepare('SELECT id FROM crews WHERE tag=?').bind(String(body.tag || '').toUpperCase().replace(/[^A-Z0-9]/g, '')).first(); if (c) await env.DB.prepare('DELETE FROM crew_invites WHERE crew_id=? AND user_id=?').bind(c.id, uid).run(); return out({ ok: true });
  }
  if (path === '/api/crews/promote' && method === 'POST') {
    const c = await crewOf(env, uid); if (!c || c.role !== 'owner') return err('forbidden', 403, 'Only the crew leader can change roles.');
    const role = body.role === 'officer' ? 'officer' : body.role === 'owner' ? 'owner' : 'member';
    const t = await env.DB.prepare('SELECT u.id FROM users u JOIN crew_members m ON m.user_id=u.id WHERE u.username_lc=? AND m.crew_id=?').bind(cleanUser(body.username).toLowerCase(), c.id).first(); if (!t || t.id === uid) return err('not_found', 404);
    if (role === 'owner') await env.DB.batch([env.DB.prepare("UPDATE crew_members SET role='owner' WHERE user_id=?").bind(t.id), env.DB.prepare("UPDATE crew_members SET role='officer' WHERE user_id=?").bind(uid), env.DB.prepare('UPDATE crews SET owner=? WHERE id=?').bind(t.id, c.id)]);
    else await env.DB.prepare('UPDATE crew_members SET role=? WHERE user_id=?').bind(role, t.id).run();
    return out({ ok: true });
  }
  if (path === '/api/crews/kick' && method === 'POST') {
    const c = await crewOf(env, uid); if (!c || (c.role !== 'owner' && c.role !== 'officer')) return err('forbidden', 403);
    const t = await env.DB.prepare('SELECT u.id, m.role FROM users u JOIN crew_members m ON m.user_id=u.id WHERE u.username_lc=? AND m.crew_id=?').bind(cleanUser(body.username).toLowerCase(), c.id).first(); if (!t || t.id === uid) return err('not_found', 404);
    if (c.role === 'officer' && t.role !== 'member') return err('forbidden', 403, 'Captains can only remove members.');
    await env.DB.prepare('DELETE FROM crew_members WHERE user_id=?').bind(t.id).run(); return out({ ok: true });
  }
  if (path === '/api/report' && method === 'POST') {
    if (!(await rate(env, 'rep:' + uid, 10, 3600))) return err('rate_limited', 429, 'You have sent a lot of reports. Try again later.');
    const target = cleanUser(body.username).slice(0, 24), reason = String(body.reason || '').slice(0, 40), ctx = String(body.ctx || '').slice(0, 300), note = String(body.note || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300); if (!target || !reason) return err('bad', 400);
    if (target.toLowerCase() === String(s.user.username).toLowerCase()) return err('bad', 400, 'You cannot report yourself.');
    if (await env.DB.prepare('SELECT 1 FROM reports WHERE reporter=? AND target=? AND done=0 AND at>?').bind(s.user.username, target, now - 600000).first()) return out({ ok: true });   // one open report per player every 10 minutes is enough
    await env.DB.prepare('INSERT INTO reports(reporter,target,reason,ctx,at,note) VALUES(?,?,?,?,?,?)').bind(s.user.username, target, reason, ctx, now, note).run(); return out({ ok: true });
  }
  if (path === '/api/log' && method === 'POST') {
    if (!(await rate(env, 'log:' + uid, 20, 3600))) return out({ ok: true });
    const msg = String(body.msg || '').slice(0, 300), src = String(body.src || '').slice(0, 120); if (!msg) return out({ ok: true });
    console.error('client error', msg, src);   // also visible in Cloudflare's free Workers logs
    await env.DB.prepare('INSERT INTO client_errors(sig,msg,src,n,last,ua) VALUES(?,?,?,1,?,?) ON CONFLICT(sig) DO UPDATE SET n=n+1, last=excluded.last, ua=excluded.ua').bind((msg + '|' + src).slice(0, 200), msg, src, now, String(body.ua || '').slice(0, 160)).run();
    return out({ ok: true });
  }
  if (path === '/api/mod/ack' && method === 'POST') {   // the player pressed "I understand" on their own notice
    await env.DB.prepare('UPDATE moderation SET seen=? WHERE id=? AND user_id=? AND seen=0').bind(now, Number(body.id) || 0, uid).run(); return out({ ok: true });
  }
  if (path === '/api/devx/act' && method === 'POST') {
    if (!s.dev) return err('forbidden', 403);   // verified server-side: only the developer account in Developer Mode
    const act = String(body.act || ''); if (!MOD_ACTS[act] || !Object.prototype.hasOwnProperty.call(MOD_ACTS, act)) return err('bad', 400);
    const t = await env.DB.prepare('SELECT id, username FROM users WHERE username_lc=?').bind(cleanUser(body.username).toLowerCase()).first(); if (!t) return err('not_found', 404, 'No player with that name.');
    if (t.id === uid || t.id === env.DEVELOPER_USER_ID) return err('self', 400, 'Not on the developer account.');
    const msg = String(body.msg || '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240); if (act === 'warn' && !msg) return err('bad', 400, 'Write the warning first.');
    const mins = Math.floor(Number(body.mins) || 0), until = act === 'mute' || act === 'ban' ? (mins > 0 && mins <= 525600 ? now + mins * 60000 : FOREVER) : 0; let id = 0;
    if (act === 'unmute' || act === 'unban') await env.DB.prepare('UPDATE moderation SET lifted=? WHERE user_id=? AND kind=? AND lifted=0').bind(now, t.id, act === 'unmute' ? 'mute' : 'ban').run();
    else {
      if (act === 'mute' || act === 'ban') await env.DB.prepare('UPDATE moderation SET lifted=? WHERE user_id=? AND kind=? AND lifted=0').bind(now, t.id, act).run();   // a new one replaces the old one
      id = (await env.DB.prepare('INSERT INTO moderation(user_id,kind,msg,until,at) VALUES(?,?,?,?,?)').bind(t.id, act, msg, until, now).run()).meta.last_row_id;
    }
    const live = await tellRoom(env, t.id, { act, id, m: msg, until });
    if (Number(body.report) > 0) await env.DB.prepare('UPDATE reports SET done=1 WHERE id=?').bind(Number(body.report)).run();
    return out({ ok: true, username: t.username, live, until });
  }
  if ((path === '/api/devx/clear' || path === '/api/devx/wallet') && method === 'POST') {
    if (!s.dev) return err('forbidden', 403);
    const t = await env.DB.prepare('SELECT id, username FROM users WHERE username_lc=?').bind(cleanUser(body.username).toLowerCase()).first(); if (!t) return err('not_found', 404, 'No player with that name.');
    if (t.id === uid) return err('self', 400, 'Not on your own developer account.');
    if (path === '/api/devx/clear') { await env.DB.batch([env.DB.prepare('DELETE FROM stats WHERE user_id=?').bind(t.id), env.DB.prepare('DELETE FROM challenge_progress WHERE user_id=?').bind(t.id), env.DB.prepare('DELETE FROM race_times WHERE user_id=?').bind(t.id), env.DB.prepare('DELETE FROM achievements WHERE user_id=?').bind(t.id)]); return out({ ok: true, username: t.username }); }
    const c = Math.floor(Number(body.cents)); if (!(c >= 0 && c <= 1e13)) return err('bad_amount', 400);
    await env.DB.prepare('UPDATE wallets SET cents=? WHERE user_id=?').bind(c, t.id).run(); return out({ ok: true, username: t.username, wallet: c });
  }
  if (path === '/api/devx/overview' || path === '/api/devx/player') {
    if (!s.dev) return err('forbidden', 403);
    if (path === '/api/devx/player') {
      const t = await env.DB.prepare('SELECT id, username, type, created_at FROM users WHERE username_lc=?').bind(cleanUser(new URL('http://x/?' + (body.__q || '')).searchParams.get('u')).toLowerCase()).first(); if (!t) return err('not_found', 404, 'No player with that name.');
      const [w, v, st, pr, md, rp] = await env.DB.batch([env.DB.prepare('SELECT cents FROM wallets WHERE user_id=?').bind(t.id), env.DB.prepare('SELECT car_id FROM vehicles WHERE user_id=?').bind(t.id), env.DB.prepare("SELECT k,v FROM stats WHERE user_id=? AND k IN ('xp','earned','spent','races','deliveries','events_won')").bind(t.id), env.DB.prepare('SELECT room, at, off FROM presence WHERE user_id=?').bind(t.id), env.DB.prepare('SELECT id,kind,msg,until,at,seen,lifted FROM moderation WHERE user_id=? ORDER BY at DESC, id DESC LIMIT 12').bind(t.id), env.DB.prepare('SELECT COUNT(*) n FROM reports WHERE target=? COLLATE NOCASE').bind(t.username)]);
      const sv = {}; for (const r of st.results) sv[r.k] = r.v; const pp = pr.results[0];
      return out({ username: t.username, type: t.type, since: joinedAt(env, t.id, t.created_at), wallet: w.results[0] ? w.results[0].cents : 0, cars: v.results.map(r => r.car_id), level: levelOf(sv.xp || 0), stats: sv, online: isOn(pp, now), room: isOn(pp, now) ? pp.room : '', seen: seenAt(pp), crew: await crewOf(env, t.id), mods: md.results, reports: (rp.results[0] || {}).n || 0, me: t.id === uid });
    }
    const one = async q => ((await env.DB.prepare(q).first()) || {}).n || 0;
    const [users, guests, online, crews, openReports, errors, money, openBugs] = await Promise.all([one("SELECT COUNT(*) n FROM users WHERE type='registered'"), one("SELECT COUNT(*) n FROM users WHERE type='guest'"), env.DB.prepare('SELECT COUNT(*) n FROM presence WHERE at>?').bind(now - LIVE_MS).first().then(r => (r || {}).n || 0), one('SELECT COUNT(*) n FROM crews'), one('SELECT COUNT(*) n FROM reports WHERE done=0'), one('SELECT COUNT(*) n FROM client_errors'), one('SELECT SUM(cents) n FROM wallets'), one('SELECT COUNT(*) n FROM bug_reports WHERE done=0')]);
    const rich = (await env.DB.prepare("SELECT u.username, w.cents FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.id<>? ORDER BY w.cents DESC LIMIT 5").bind(uid).all()).results;
    const fresh = (await env.DB.prepare("SELECT username, created_at FROM users WHERE type='registered' ORDER BY created_at DESC LIMIT 5").all()).results;
    const live = (await env.DB.prepare('SELECT u.username, u.type, p.room FROM presence p JOIN users u ON u.id=p.user_id WHERE p.at>? ORDER BY u.type DESC, u.username_lc LIMIT 200').bind(now - LIVE_MS).all()).results;   // who is online right now and where
    return out({ users, guests, online, crews, openReports, openBugs, errors, money, rich, fresh, live });
  }
  if (path === '/api/devx/users') {   // everybody who ever played, registered or guest, online or not (developer only)
    if (!s.dev) return err('forbidden', 403);
    const q = new URLSearchParams(body.__q || ''), f = q.get('f'), so = q.get('s'), o = Math.max(0, Math.min(1e6, Math.floor(Number(q.get('o')) || 0))), nm = String(q.get('q') || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16), live = now - LIVE_MS, W = [], A = [];
    if (f === 'reg') W.push("u.type='registered'"); else if (f === 'guest') W.push("u.type='guest'"); else if (f === 'on') { W.push('p.at>?'); A.push(live); }
    if (nm) { W.push("u.username_lc LIKE ? ESCAPE '\\'"); A.push('%' + nm.replace(/_/g, '\\_') + '%'); }
    const ord = { new: 'u.created_at DESC', name: 'u.username_lc', level: 'xp DESC, u.username_lc' }[so] || 'last DESC';
    // last seen = the newest thing this player did: online, a save, signing in or money moving. So everybody has a time, also those who only drive alone
    const list = (await env.DB.prepare("SELECT u.id, u.username, u.type, u.created_at, p.at seen, p.room, MAX(u.created_at, COALESCE(p.at,0), COALESCE(p.off,0), COALESCE(pf.updated_at,0), COALESCE(se.at,0), COALESCE((SELECT t.created_at FROM transactions t WHERE t.user_id=u.id AND t.kind NOT LIKE '%gift%' ORDER BY t.created_at DESC LIMIT 1),0)) last, COALESCE((SELECT v FROM stats x WHERE x.user_id=u.id AND x.k='xp'),0) xp FROM users u LEFT JOIN presence p ON p.user_id=u.id LEFT JOIN profiles pf ON pf.user_id=u.id LEFT JOIN (SELECT user_id, MAX(created_at) at FROM sessions GROUP BY user_id) se ON se.user_id=u.id" + (W.length ? ' WHERE ' + W.join(' AND ') : '') + ' ORDER BY ' + ord + ' LIMIT 61 OFFSET ?').bind(...A, o).all()).results;
    const n = await env.DB.prepare("SELECT SUM(u.type='registered') reg, SUM(u.type='guest') guest, (SELECT COUNT(*) FROM presence WHERE at>?) onl FROM users u").bind(live).first() || {};
    return out({ more: list.length > 60, n: { reg: n.reg || 0, guest: n.guest || 0, on: n.onl || 0 }, list: list.slice(0, 60).map(r => ({ username: r.username, type: r.type, created_at: joinedAt(env, r.id, r.created_at), seen: r.last || r.seen || 0, on: (r.seen || 0) > live, room: (r.seen || 0) > live ? r.room || '' : '', level: levelOf(r.xp || 0) })) });
  }
  if (path === '/api/devx/bugs' || path === '/api/devx/bugdone') {
    if (!s.dev) return err('forbidden', 403);
    if (path === '/api/devx/bugdone') { if (method !== 'POST') return err('bad', 405); await env.DB.prepare('UPDATE bug_reports SET done=? WHERE id=?').bind(body.reopen ? 0 : 1, Number(body.id) || 0).run(); return out({ ok: true }); }
    const done = new URLSearchParams(body.__q || '').get('done') === '1' ? 1 : 0;
    return out({ list: (await env.DB.prepare('SELECT b.id, b.name, b.kind, b.text, b.info, b.at, u.username cur FROM bug_reports b LEFT JOIN users u ON u.id=b.user_id WHERE b.done=? ORDER BY b.at DESC LIMIT 100').bind(done).all()).results.map(r => ({ id: r.id, name: r.cur || r.name, known: !!r.cur, kind: r.kind, text: r.text, info: r.info, at: r.at })), open: ((await env.DB.prepare('SELECT COUNT(*) n FROM bug_reports WHERE done=0').first()) || {}).n || 0 });
  }
  if (path === '/api/devx/reports' || path === '/api/devx/errors' || path === '/api/devx/resolve') {
    if (!s.dev) return err('forbidden', 403);   // verified server-side: only the developer account in Developer Mode
    if (path === '/api/devx/resolve' && method === 'POST') { await env.DB.prepare('UPDATE reports SET done=? WHERE id=?').bind(body.reopen ? 0 : 1, Number(body.id) || 0).run(); return out({ ok: true }); }
    if (path === '/api/devx/reports') { const done = new URLSearchParams(body.__q || '').get('done') === '1' ? 1 : 0; return out({ list: (await env.DB.prepare('SELECT r.id,r.reporter,r.target,r.reason,r.ctx,r.note,r.at,r.done,(SELECT COUNT(*) FROM moderation m JOIN users u ON u.id=m.user_id WHERE u.username_lc=lower(r.target)) prior FROM reports r WHERE r.done=? ORDER BY r.at DESC LIMIT 100').bind(done).all()).results, open: ((await env.DB.prepare('SELECT COUNT(*) n FROM reports WHERE done=0').first()) || {}).n || 0 }); }
    return out({ list: (await env.DB.prepare('SELECT msg,src,n,last,ua FROM client_errors ORDER BY last DESC LIMIT 100').all()).results });
  }
  if (path === '/api/users/search') {
    const q = cleanUser(new URL('http://x/?' + (body.__q || '')).searchParams.get('q')).toLowerCase(); if (q.length < 2) return out({ users: [] });
    if (!(await rate(env, 'us:' + uid, 40, 60))) return err('rate_limited', 429);
    const rows = (await env.DB.prepare("SELECT u.id, u.username, u.badge, (SELECT v FROM stats x WHERE x.user_id=u.id AND x.k='xp') xp, (SELECT status FROM friends f WHERE f.user_id=? AND f.friend_id=u.id) fr FROM users u WHERE u.type='registered' AND u.username_lc LIKE ? ESCAPE '\\' ORDER BY (u.username_lc=?) DESC, length(u.username_lc) LIMIT 8").bind(uid, q.replace(/[\\%_]/g, c => '\\' + c) + '%', q).all()).results;
    return out({ users: rows.map(r => ({ username: r.username, level: levelOf(r.xp || 0), badge: badgeIcon(r.badge), me: r.id === uid, friend: r.fr || null })) });
  }
  if (path === '/api/profile') {
    const q0 = new URL('http://x/?' + (body.__q || '')).searchParams.get('u'), dv = q0 === '@dev' && env.DEVELOPER_USER_ID, name = cleanUser(q0).toLowerCase();   // '@dev' = the card of the configured developer account (the link on the Credits page)
    // everything in ONE trip to the database, so the card is there quickly (it used to be nine trips, one after the other)
    const key = dv ? env.DEVELOPER_USER_ID : name, U = '(SELECT id FROM users WHERE ' + (dv ? 'id' : 'username_lc') + '=?)', q1 = (sql, ...b) => env.DB.prepare(sql).bind(...b);
    const [us, st, b, v, pr, frR, psR, gaR, acR, crR, dvR] = await env.DB.batch([q1('SELECT id, username, badge, created_at FROM users WHERE id=' + U, key), q1("SELECT k,v FROM stats WHERE user_id=" + U + " AND k IN ('xp','earned','deliveries','races','challenges','likes')", key), q1('SELECT key FROM badges WHERE user_id=' + U, key), q1('SELECT COUNT(*) c FROM vehicles WHERE user_id=' + U, key), q1('SELECT data FROM profiles WHERE user_id=' + U, key),
      q1('SELECT status FROM friends WHERE user_id=? AND friend_id=' + U, uid, key), q1('SELECT room, at, off, car FROM presence WHERE user_id=' + U, key), q1('SELECT data FROM garages WHERE user_id=' + U, key), q1('SELECT v.car_id c, m.pri, m.sec, m.rim, m.plate, m.extra FROM vehicles v LEFT JOIN vehicle_mods m ON m.user_id=v.user_id AND m.car_id=v.car_id WHERE v.user_id=' + U, key), q1(CREW_OF + U, key), q1('SELECT 1 ok FROM developer_records WHERE user_id=' + U, key)]);
    const one = r => (r.results && r.results[0]) || null, t = one(us); if (!t) return err('not_found', 404, 'Player not found.');
    const sv = k => (st.results.find(r => r.k === k) || {}).v || 0; let cur = 0, paint = null; try { const pd = JSON.parse(pr.results[0] ? pr.results[0].data : '{}'); cur = Number(pd.cur) || 0; } catch (e) { /* */ }
    const fr = one(frR), pres = one(psR), online = isOn(pres, now), lvl = levelOf(sv('xp'));
    let gar = {}; try { gar = JSON.parse((one(gaR) || {}).data || '{}'); } catch (e) { gar = {}; }
    const pick = Array.isArray(gar.cars) ? gar.cars : null;
    const allCars = acR.results || [], look1 = r => { let x = {}; try { x = JSON.parse(r.extra || '{}'); } catch (e) { /* */ } return { c: r.c, pri: r.pri, sec: r.sec, rim: r.rim, plate: r.plate || '', x }; };
    if (pres && Number.isInteger(pres.car) && allCars.some(r => r.c === pres.car)) cur = pres.car;   // newest news first: what this player drives right now, or drove last
    const mineNow = allCars.find(r => r.c === cur), look = mineNow ? look1(mineNow) : null, showcase = allCars
      .filter(r => CARS[r.c] && (pick ? pick.includes(r.c) : r.c !== cur)).sort((a, b) => pick ? pick.indexOf(a.c) - pick.indexOf(b.c) : CARS[b.c].pr - CARS[a.c].pr).slice(0, 7).map(look1);
    return out({ look, paint, achievements: b.results.filter(r => ACH[r.key]).map(r => ({ key: r.key, name: ACH[r.key].name, desc: ACH[r.key].desc, badge: ACH[r.key].badge })), achTotal: Object.keys(ACH).length, levelXp: xpForLevel(lvl), nextXp: xpForLevel(lvl + 1), online, room: online && fr && fr.status === 'ok' ? pres.room || '' : '',
      crew: one(crR), career: careerRank(sv('deliveries')).name,
      username: t.username, level: lvl, xp: sv('xp'), badge: badgeIcon(t.badge), badges: b.results.map(r => badgeIcon(r.key)).filter(Boolean), cars: v.results[0].c, car: cur, showcase, garage: gar, earned: sv('earned'), likes: sv('likes'), deliveries: sv('deliveries'), races: sv('races'), challenges: sv('challenges'), since: joinedAt(env, t.id, t.created_at), me: t.id === uid, friend: fr ? fr.status : null, ...(!online && t.id !== uid && ((fr && fr.status === 'ok') || s.dev) ? { seen: seenAt(pres) } : {}), dev: !!(env.DEVELOPER_USER_ID && t.id === env.DEVELOPER_USER_ID && one(dvR)) });
  }
  return null;
}

// ---------------------------------------------------------------- seasons, careers, crews, mastery
export const RARE_EVENTS = 50;
// the developer's profile shows this joining date
const DEV_JOINED = Date.UTC(2026, 9, 11, 12);
const joinedAt = (env, id, at) => (env.DEVELOPER_USER_ID && id === env.DEVELOPER_USER_ID ? DEV_JOINED : at);
export const RARE_CAR = CARS.findIndex(c => c.rare);
export const SEASON_CAR0 = CARS.findIndex(c => c.season);
export const DEV_CAR = CARS.findIndex(c => c.dev), GIFT_CAR = CARS.findIndex(c => c.gift);
export async function ownsGiftCar(env, uid) { return !!(await env.DB.prepare('SELECT 1 FROM vehicles WHERE user_id=? AND car_id=?').bind(uid, GIFT_CAR).first()); }
export const seasonCar = (t = Date.now()) => SEASON_CAR0 + new Date(t).getUTCMonth();
export function seasonKey(t = Date.now()) { const d = new Date(t); return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0'); }
const THEMES = [['Frost Run', '#7fd8ff'], ['Heartbeat', '#ff4d6d'], ['Green Light', '#5cff8a'], ['Spring Sprint', '#ffd23f'], ['Neon Bloom', '#ff2bd6'], ['Summer Heat', '#ff8a3d'], ['Midnight Drive', '#7a5cff'], ['Sun Chaser', '#ffb703'], ['Back on Track', '#19e6d4'], ['Autumn Drift', '#ff6a00'], ['Ghost Roads', '#b8c4ff'], ['Neon Winter', '#00e5ff']];
export const SEASON_THEME = (t = Date.now()) => { const m = new Date(t).getUTCMonth(); return { name: THEMES[m][0], color: THEMES[m][1] }; };
export const SEASON_TIERS = [{ need: 1000, cash: 100000, label: '$1,000.00' }, { need: 3000, cash: 250000, label: '$2,500.00' }, { need: 6000, cash: 500000, label: '$5,000.00' }, { need: 10000, cash: 1000000, label: '$10,000.00' }, { need: 15000, cash: 1500000, label: '$15,000.00 + this month\'s season car + Season livery' }];
export const MASTERY = [{ m: 10000, cash: 50000, label: 'Bronze' }, { m: 50000, cash: 150000, label: 'Silver' }, { m: 100000, cash: 300000, label: 'Gold + Mastery wheels' }];
const RANKS = [[0, 'Courier'], [10, 'Driver'], [30, 'Pro Driver'], [75, 'Fleet Captain'], [150, 'Logistics Boss']];
export function careerRank(d) { let i = 0; for (let k = 0; k < RANKS.length; k++) if (d >= RANKS[k][0]) i = k; return { i, name: RANKS[i][1], bonus: i * .05, next: RANKS[i + 1] ? RANKS[i + 1][0] : null, nextName: RANKS[i + 1] ? RANKS[i + 1][1] : null, deliveries: d }; }
const CREW_OF = 'SELECT c.id, c.name, c.tag, c.color, c.open, c.minlv, c.about, c.logo, m.role FROM crew_members m JOIN crews c ON c.id=m.crew_id WHERE m.user_id=';
export async function crewOf(env, uid) { const r = await env.DB.prepare(CREW_OF + '?').bind(uid).first(); return r || null; }
export async function crewTagFor(env, uid) { try { await ensureSchema(env); const c = await crewOf(env, uid); return c ? c.tag : ''; } catch (e) { return ''; } }
