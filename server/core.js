'use strict';
/*
 * The whole application, independent of where it runs. server.js runs it on a normal computer,
 * cloudflare/worker.js runs it on Cloudflare. Each supplies a database, a place for screenshots,
 * and its environment settings.
 */
const crypto = require('node:crypto');
const net = require('node:net');

// Each paired phone is a row in `device`. Every record carries the device_id it came from,
// and phone-supplied ids are stored prefixed with the device id, so ids never collide across phones.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL COLLATE NOCASE,
  salt TEXT, hash TEXT, role TEXT NOT NULL DEFAULT 'user', created_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id INTEGER, expires INTEGER);
CREATE TABLE IF NOT EXISTS device (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER, name TEXT, number TEXT, token_hash TEXT, model TEXT,
  paired_at INTEGER, last_seen INTEGER, status TEXT);
CREATE TABLE IF NOT EXISTS notifications (id TEXT PRIMARY KEY, device_id INTEGER, pkg TEXT, app TEXT, title TEXT, text TEXT,
  messaging INTEGER, posted_at INTEGER);
CREATE TABLE IF NOT EXISTS usage (id TEXT PRIMARY KEY, device_id INTEGER, pkg TEXT, app TEXT, messaging INTEGER,
  start_at INTEGER, end_at INTEGER);
CREATE TABLE IF NOT EXISTS sms (id TEXT PRIMARY KEY, device_id INTEGER, number TEXT, name TEXT, text TEXT, sent INTEGER, time INTEGER);
CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, device_id INTEGER, number TEXT, name TEXT, kind TEXT, seconds INTEGER, time INTEGER);
CREATE TABLE IF NOT EXISTS screenshots (id TEXT PRIMARY KEY, device_id INTEGER, taken_at INTEGER);
CREATE TABLE IF NOT EXISTS locations (id TEXT PRIMARY KEY, device_id INTEGER, lat REAL, lng REAL, accuracy REAL, bearing INTEGER, time INTEGER);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
`;
// The device_id indexes are created in migrate(), after the columns are guaranteed to exist
// (an old database's record tables predate device_id, so an index in SCHEMA would fail on them).

// Bring an older database up to the current shape, in place, keeping all history.
function migrate(db) {
  const has = (table, colName) => {
    try { return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === colName); }
    catch { return true; }
  };
  const tableExists = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
  // The old `device` table had CHECK (id = 1) and no `name` column. Rebuild it, keeping the one phone as id 1.
  if (tableExists('device') && !has('device', 'name')) {
    db.exec(`
      ALTER TABLE device RENAME TO device_old;
      CREATE TABLE device (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT, token_hash TEXT, model TEXT,
        paired_at INTEGER, last_seen INTEGER, status TEXT);
      INSERT INTO device (id, name, token_hash, model, paired_at, last_seen, status)
        SELECT 1, NULL, token_hash, model, paired_at, last_seen, status FROM device_old;
      DROP TABLE device_old;`);
  }
  // The phone-number label was added later; give older device tables the column.
  if (tableExists('device') && !has('device', 'number')) db.exec('ALTER TABLE device ADD COLUMN number TEXT;');
  // Bearing (compass heading) was added to locations later.
  if (tableExists('locations') && !has('locations', 'bearing')) db.exec('ALTER TABLE locations ADD COLUMN bearing INTEGER;');
  // Every record table gains device_id; existing rows belong to the first phone.
  for (const t of ['notifications', 'usage', 'sms', 'calls', 'screenshots', 'locations']) {
    if (tableExists(t) && !has(t, 'device_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN device_id INTEGER; UPDATE ${t} SET device_id = 1;`);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS n_dev ON notifications (device_id, posted_at);
    CREATE INDEX IF NOT EXISTS u_dev ON usage (device_id, start_at);
    CREATE INDEX IF NOT EXISTS s_dev ON sms (device_id, time);
    CREATE INDEX IF NOT EXISTS c_dev ON calls (device_id, time);
    CREATE INDEX IF NOT EXISTS l_dev ON locations (device_id, time);`);
  // The old single "screen on?" flag becomes per-phone, under the first phone.
  const old = db.prepare("SELECT value FROM meta WHERE key = 'screenDesired'").get();
  if (old) { db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run('screenDesired:1', old.value); db.prepare("DELETE FROM meta WHERE key = 'screenDesired'").run(); }

  // --- Multi-user migration ---
  // Migrate `parent` table to `users` table. The `users` table already exists (created by SCHEMA),
  // so we check whether `parent` still has data to move.
  if (tableExists('parent')) {
    const p = db.prepare('SELECT * FROM parent').get();
    if (p) db.prepare('INSERT OR IGNORE INTO users (username, salt, hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(p.username, p.salt, p.hash, 'admin', Date.now());
    db.exec('DROP TABLE parent;');
  }
  // Add user_id to sessions if missing (old sessions had no user tracking).
  if (tableExists('sessions') && !has('sessions', 'user_id')) {
    db.exec('ALTER TABLE sessions ADD COLUMN user_id INTEGER;');
    // Old sessions belong to the first (admin) user.
    const first = db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin');
    if (first) db.prepare('UPDATE sessions SET user_id = ? WHERE user_id IS NULL').run(first.id);
  }
  // Add user_id to device if missing (old devices have no owner).
  if (tableExists('device') && !has('device', 'user_id')) {
    db.exec('ALTER TABLE device ADD COLUMN user_id INTEGER;');
    // Existing devices belong to the first admin user.
    const first = db.prepare('SELECT id FROM users WHERE role = ? LIMIT 1').get('admin');
    if (first) db.prepare('UPDATE device SET user_id = ? WHERE user_id IS NULL').run(first.id);
  }
}

const CALL_KINDS = ['incoming', 'outgoing', 'missed', 'rejected', 'blocked'];
const CHAT = "CASE WHEN instr(title, ': ') > 1 THEN substr(title, 1, instr(title, ': ') - 1) ELSE title END";
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const code = (n) => Array.from({ length: n }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
const cleanCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const safeEq = (a, b) => { const x = Buffer.from(sha(a)), y = Buffer.from(sha(b)); return crypto.timingSafeEqual(x, y); };
const scrypt = (pw, salt) => new Promise((ok, no) =>
  crypto.scrypt(pw, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) => (e ? no(e) : ok(k.toString('hex')))));


const HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' blob: data: https://server.arcgisonline.com https://*.arcgisonline.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
const HEADERS_FOR_PAGES = { ...HEADERS, 'Cache-Control': 'no-cache' };
function isPrivateIp(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  return ip === '::1' || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|f[cd])/i.test(ip);
}

function createApp({ db, shots, env, lanAddresses }) {
  const RETENTION_DAYS = Math.max(1, Number(env.RETENTION_DAYS || 90) || 90);
  const POLL_MS = Number(env.POLL_MS || 45000);       // how long a phone request is held open
  const OFFLINE_MS = POLL_MS + 25000;                 // no contact for this long means offline
  const REQUEST_MS = Number(env.REQUEST_MS || 120000); // child has this long to answer
  const STALL_MS = Number(env.STALL_MS || 45000);     // no picture from the phone
  const NOVIEW_MS = Number(env.NOVIEW_MS || 60000);   // nobody is watching
  const MAX_SHARE_MS = 30 * 60000;
  const SESSION_MS = 7 * 86400000;

  db.exec(SCHEMA);
  migrate(db);
  const sql = {};
  const q = (s) => (sql[s] ||= db.prepare(s));
  const metaGet = (k) => { const r = q('SELECT value FROM meta WHERE key = ?').get(k); return r ? r.value : null; };
  const metaSet = (k, v) => q('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(k, v);

  class HttpError extends Error { constructor(status, message) { super(message); this.status = status; } }

  const hasAdmin = () => !!q("SELECT 1 FROM users WHERE role = 'admin'").get();
  let setupCode = hasAdmin() ? null : cleanCode(env.SETUP_CODE) || code(10);

  // ---------- rate limits (memory only) ----------
  const hits = new Map();
  function limit(key, max, windowMs) {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    if (list.length >= max) throw new HttpError(429, 'Too many attempts. Wait 15 minutes and try again.');
    list.push(now);
    hits.set(key, list);
  }
  function clientIp(req) {
    // Set only where the host itself fills this header in, as Render does.
    const trusted = env.CLIENT_IP_HEADER && req.headers[env.CLIENT_IP_HEADER];
    if (trusted) return String(trusted);
    const peer = req.socket.remoteAddress;
    // Only a proxy on this machine or network may tell us the real address.
    const fwd = isPrivateIp(peer) && req.headers['x-forwarded-for'];
    return fwd ? String(fwd).split(',').pop().trim() : peer;
  }
  function guard(req, name) {
    limit(name + ':' + clientIp(req), 10, 15 * 60000);
    limit(name + ':all', 100, 15 * 60000);
  }
  function isPrivateHost(req) {
    const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return host === 'localhost' || (net.isIP(host) > 0 && isPrivateIp(host));
  }

  // ---------- live state (one set per paired phone) ----------
  // One pairing code is pending at a time; it names the next phone to join. Kept in the database,
  // so a code still works if the server restarts in between.
  const getPairing = () => { const r = q("SELECT value FROM meta WHERE key = 'pairing'").get(); return r ? JSON.parse(r.value) : null; };
  const setPairing = (p) => (p ? q("INSERT OR REPLACE INTO meta VALUES ('pairing', ?)").run(JSON.stringify(p)) : q("DELETE FROM meta WHERE key = 'pairing'").run());
  const viewers = new Set();                // SSE responses (shared across all phones)

  // Per-phone runtime state, keyed by device id. screen.desired is also saved per phone in meta,
  // so it survives a server restart. Once the child taps Allow once, the phone keeps Android's
  // screen permission until it restarts, so the parent can view or screenshot without asking again.
  const lives = new Map();
  function newLive(id) {
    const L = {
      id, version: Date.now(), lastStatus: '',
      screen: { desired: 'off', watching: false, reason: null, id: null, startedAt: 0, lastView: 0 },
      touched: false, phoneReady: false, phoneSilent: false, locateWanted: false,
      shot: null, frame: null, frameSeq: 0,
      // Live audio ("Listen"): the parent can hear the child; the child's phone shows a clear notice.
      listen: 'off', listenAt: 0, audio: [], audioSeq: 0,
      phoneWaiters: new Set(), frameWaiters: new Set(), audioWaiters: new Set(),
    };
    if (metaGet('screenDesired:' + id) === 'on') { L.screen.desired = 'on'; L.screen.id = token(); L.touched = true; }
    if (metaGet('listenDesired:' + id) === 'on') L.listen = 'on';
    return L;
  }
  const live = (id) => { let L = lives.get(id); if (!L) { L = newLive(id); lives.set(id, L); } return L; };

  const deviceRow = (id) => q('SELECT * FROM device WHERE id = ?').get(id);
  const allDevices = () => q('SELECT * FROM device ORDER BY id').all();
  const userDevices = (userId) => q('SELECT * FROM device WHERE user_id = ? ORDER BY id').all(userId);
  const isOnline = (d) => !!d && Date.now() - d.last_seen < OFFLINE_MS;

  function deviceStatus(d) {
    const L = live(d.id);
    return {
      id: d.id, name: d.name || null, number: d.number || null, model: d.model,
      online: isOnline(d), lastSeen: d.last_seen, pairedAt: d.paired_at,
      phone: JSON.parse(d.status || '{}'),
      screen: { desired: L.screen.desired, ready: L.phoneReady && isOnline(d), silent: L.phoneSilent, watching: L.screen.watching, reason: L.screen.reason, startedAt: L.screen.startedAt, shotPending: !!L.shot },
      listen: { on: L.listen === 'on', startedAt: L.listenAt },
      pin: { enabled: metaGet('pinEnabled:' + d.id) === '1', value: metaGet('pin:' + d.id) || '' },
    };
  }
  const devicesPayload = (userId) => ({ devices: (userId ? userDevices(userId) : allDevices()).map(deviceStatus), retentionDays: RETENTION_DAYS });

  function send(event, data) { for (const r of viewers) r.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
  // Send an SSE event only to viewers belonging to a specific user.
  function sendToUser(userId, event, data) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const r of viewers) if (r.userId === userId) r.write(msg);
  }
  // Send a device status update only to the user who owns that device.
  function sendDeviceOwner(deviceId) {
    const d = deviceRow(deviceId);
    if (!d || !d.user_id) return;
    sendToUser(d.user_id, 'status', deviceStatus(d));
  }
  function pushStatus(id) {
    const d = deviceRow(id); if (!d) return;
    const L = live(id), s = deviceStatus(d), key = JSON.stringify({ ...s, lastSeen: 0 });
    if (key !== L.lastStatus) { L.lastStatus = key; sendDeviceOwner(id); }
  }
  function changed(id) {
    const L = live(id);
    L.version = Math.max(L.version + 1, Date.now());
    for (const w of [...L.phoneWaiters]) w();
    pushStatus(id);
  }
  const wakeFrames = (L) => { for (const w of [...L.frameWaiters]) w(); };
  const wakeAudio = (L) => { for (const w of [...L.audioWaiters]) w(); };
  // The parent turns listening on or off for one phone. 'on' has the phone stream its microphone,
  // openly: the child's phone shows a standing "listening" notice the whole time.
  function setListen(id, on) {
    const L = live(id);
    if ((L.listen === 'on') === on) return;
    L.listen = on ? 'on' : 'off';
    L.listenAt = on ? Date.now() : 0;
    L.audio = []; L.audioSeq = 0;      // start each session fresh
    metaSet('listenDesired:' + id, L.listen);
    wakeAudio(L);
    changed(id);
  }
  // The parent turns screen viewing on or off for one phone. 'on' keeps the permission alive on it.
  function setDesired(id, desired, reason) {
    const L = live(id);
    L.screen = { desired, watching: false, reason, id: desired === 'on' ? token() : null, startedAt: 0, lastView: 0 };
    L.touched = true;
    metaSet('screenDesired:' + id, desired);
    L.shot = null; L.frame = null;
    wakeFrames(L);
    changed(id);
  }
  function resetScreen(id) {
    const L = live(id);
    L.screen = { desired: 'off', watching: false, reason: null, id: null, startedAt: 0, lastView: 0 };
    L.shot = null; L.frame = null; L.phoneReady = false;
    metaSet('screenDesired:' + id, 'off');
    wakeFrames(L);
    changed(id);
  }
  // Called from each poll with what the phone reports. Reconciles after a server restart:
  // if the phone still holds the permission but this fresh server doesn't know, adopt it.
  function setPhoneReady(id, ready) {
    const L = live(id);
    if (!L.touched && ready && L.screen.desired === 'off') {
      L.screen = { desired: 'on', watching: false, reason: null, id: token(), startedAt: 0, lastView: 0 };
      L.touched = true;
      metaSet('screenDesired:' + id, 'on');
    }
    if (ready === L.phoneReady) return pushStatus(id);
    L.phoneReady = ready;
    if (!ready) { L.screen.watching = false; L.frame = null; wakeFrames(L); }
    changed(id);
  }
  const phoneState = (id) => {
    const L = live(id);
    const pinEnabled = metaGet('pinEnabled:' + id) === '1';
    const pin = pinEnabled ? (metaGet('pin:' + id) || '') : '';
    return {
      v: L.version,
      screen: { want: L.screen.desired, stream: L.screen.desired === 'on' && L.screen.watching && L.phoneReady, id: L.screen.id },
      shot: L.screen.desired === 'on' && L.phoneReady ? L.shot : null,
      locate: L.locateWanted,
      listen: L.listen === 'on',
      pin: pin,  // empty string means no PIN required
    };
  };

  setInterval(() => {
    for (const d of allDevices()) {
      const L = live(d.id);
      if (L.screen.desired === 'on' && L.screen.watching && Date.now() - L.screen.lastView > NOVIEW_MS) { L.screen.watching = false; changed(d.id); }
      pushStatus(d.id);
    }
  }, 2000);
  setInterval(() => { for (const r of viewers) r.write(': keepalive\n\n'); }, 25000);

  function removeShot(id) {
    shots.remove(id);
    q('DELETE FROM screenshots WHERE id = ?').run(id);
  }
  function cleanup() {
    const cut = Date.now() - RETENTION_DAYS * 86400000;
    q('DELETE FROM notifications WHERE posted_at < ?').run(cut);
    q('DELETE FROM usage WHERE end_at < ?').run(cut);
    q('DELETE FROM locations WHERE time < ?').run(cut);
    q('DELETE FROM sms WHERE time < ?').run(cut);
    q('DELETE FROM calls WHERE time < ?').run(cut);
    q('DELETE FROM sessions WHERE expires < ?').run(Date.now());
    for (const s of q('SELECT id FROM screenshots WHERE taken_at < ?').all(cut)) removeShot(s.id);
    for (const [k, list] of hits) if (Date.now() - list.at(-1) > 3600000) hits.delete(k);
  }
  cleanup();
  setInterval(cleanup, 3600000);

  // ---------- http helpers ----------
  function reply(res, status, body, extra = {}) {
    if (res.writableEnded || res.destroyed) return;
    if (body === undefined || body === null) { res.writeHead(status, { ...HEADERS, ...extra }); return res.end(); }
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, { ...HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': buf.length, ...extra });
    res.end(buf);
  }
  function readBody(req, max) {
    return new Promise((ok, no) => {
      const parts = []; let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > max) { no(new HttpError(413, 'Too large')); req.pause(); } else parts.push(c);
      });
      req.on('end', () => ok(Buffer.concat(parts)));
      req.on('error', no);
      req.on('aborted', () => no(new HttpError(400, 'Aborted')));
    });
  }
  async function json(req, max = 65536) {
    const b = await readBody(req, max);
    let v;
    try { v = JSON.parse(b.toString() || '{}'); } catch { throw new HttpError(400, 'Bad JSON'); }
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, 'Bad JSON');
    return v;
  }
  async function jpeg(req, max) {
    const b = await readBody(req, max);
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) throw new HttpError(400, 'Not a JPEG');
    return b;
  }
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  const time = (v) => { const n = Number(v); if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'Bad time'); return Math.min(Math.floor(n), Date.now() + 86400000); };

  function cookie(req) {
    const m = /(?:^|;\s*)fm_session=([\w-]+)/.exec(req.headers.cookie || '');
    return m && m[1];
  }
  // Returns the signed-in user row (with id, username, role) or null.
  function getUser(req) {
    const c = cookie(req);
    if (!c) return null;
    const sess = q('SELECT user_id FROM sessions WHERE token_hash = ? AND expires > ?').get(sha(c), Date.now());
    if (!sess) return null;
    return q('SELECT id, username, role FROM users WHERE id = ?').get(sess.user_id) || null;
  }
  // Backward-compatible boolean check
  const isParent = (req) => !!getUser(req);
  function startSession(req, res, userId) {
    const t = token();
    q('INSERT INTO sessions (token_hash, user_id, expires) VALUES (?, ?, ?)').run(sha(t), userId, Date.now() + SESSION_MS);
    const secure = isPrivateHost(req) ? '' : '; Secure';
    reply(res, 200, { ok: true }, { 'Set-Cookie': `fm_session=${t}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure}` });
  }
  function requireDevice(req) {
    const m = /^Bearer ([\w-]{20,})$/.exec(req.headers.authorization || '');
    if (m) for (const d of allDevices()) if (safeEq(sha(m[1]), d.token_hash)) return d;
    throw new HttpError(401, 'Not paired');
  }
  const seen = (id) => q('UPDATE device SET last_seen = ? WHERE id = ?').run(Date.now(), id);
  const did = (id, rawId) => id + ':' + rawId;   // phone-supplied ids are namespaced per phone

  // ---------- phone API ----------
  const phoneApi = {
    async 'POST /device/pair'(req, res) {
      guard(req, 'pair');
      const b = await json(req);
      const pairing = getPairing();
      if (!pairing || pairing.expires < Date.now() || !safeEq(cleanCode(b.code), pairing.code))
        throw new HttpError(403, 'That code is wrong or has expired.');
      setPairing(null);
      const t = token(), now = Date.now();
      const userId = pairing.userId || q("SELECT id FROM users WHERE role = 'admin' LIMIT 1").get()?.id || null;
      q('INSERT INTO device (user_id, name, number, token_hash, model, paired_at, last_seen, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(userId, pairing.name || null, pairing.number || null, sha(t), str(b.model, 80) || 'Android phone', now, now, '{}');
      const id = q('SELECT id FROM device WHERE token_hash = ?').get(sha(t)).id;
      live(id);
      changed(id);
      if (userId) sendToUser(userId, 'devices', devicesPayload(userId));
      reply(res, 200, { token: t });
    },

    // The phone keeps one of these open; it is answered as soon as something changes.
    async 'POST /device/poll'(req, res) {
      const d = requireDevice(req);
      const L = live(d.id);
      const b = await json(req);
      const s = b.status && typeof b.status === 'object' ? b.status : {};
      q('UPDATE device SET last_seen = ?, status = ? WHERE id = ?').run(Date.now(), JSON.stringify({
        battery: Number.isInteger(s.battery) ? Math.max(0, Math.min(100, s.battery)) : null,
        charging: !!s.charging, screenOn: !!s.screenOn,
        notificationAccess: !!s.notificationAccess, usageAccess: !!s.usageAccess,
        showNotices: !!s.showNotices, batteryUnrestricted: !!s.batteryUnrestricted,
        // older versions of the app do not report these two
        ...('smsAccess' in s ? { smsAccess: !!s.smsAccess, callAccess: !!s.callAccess } : {}),
        ...('sharingReady' in s ? { sharingReady: !!s.sharingReady } : {}),
        ...('silentReady' in s ? { silentReady: !!s.silentReady } : {}),
        ...('micAccess' in s ? { micAccess: !!s.micAccess } : {}),
      }), d.id);
      if ('silentReady' in s) L.phoneSilent = !!s.silentReady;
      if ('sharingReady' in s) setPhoneReady(d.id, !!s.sharingReady); else pushStatus(d.id);
      if (b.v !== L.version) return reply(res, 200, phoneState(d.id));
      const done = () => { clearTimeout(timer); L.phoneWaiters.delete(done); reply(res, 200, phoneState(d.id)); };
      const timer = setTimeout(done, POLL_MS);
      L.phoneWaiters.add(done);
      res.on('close', () => { clearTimeout(timer); L.phoneWaiters.delete(done); });
    },

    async 'POST /device/events'(req, res) {
      const d = requireDevice(req);
      const b = await json(req, 2 * 1024 * 1024);
      const ns = Array.isArray(b.notifications) ? b.notifications.slice(0, 500) : [];
      const us = Array.isArray(b.usage) ? b.usage.slice(0, 500) : [];
      const ms = Array.isArray(b.sms) ? b.sms.slice(0, 500) : [];
      const cs = Array.isArray(b.calls) ? b.calls.slice(0, 500) : [];
      const locs = Array.isArray(b.locations) ? b.locations.slice(0, 200) : [];
      const added = [];
      db.transaction(() => {
        for (const n of ns) {
          const raw = str(n.id, 64), pkg = str(n.pkg, 200);
          if (!raw || !pkg) continue;
          const row = [did(d.id, raw), d.id, pkg, str(n.app, 100), str(n.title, 500), str(n.text, 4000), n.messaging ? 1 : 0, time(n.time)];
          if (q('INSERT OR IGNORE INTO notifications (id, device_id, pkg, app, title, text, messaging, posted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(...row).changes)
            added.push({ id: row[0], pkg, app: row[3], title: row[4], text: row[5], messaging: row[6], time: row[7] });
        }
        for (const m of ms) {
          if (str(m.id, 64)) q('INSERT OR IGNORE INTO sms (id, device_id, number, name, text, sent, time) VALUES (?, ?, ?, ?, ?, ?, ?)').run(did(d.id, str(m.id, 64)), d.id, str(m.number, 100), str(m.name, 200), str(m.text, 4000), m.sent ? 1 : 0, time(m.time));
        }
        for (const c of cs) {
          if (str(c.id, 64)) q('INSERT OR IGNORE INTO calls (id, device_id, number, name, kind, seconds, time) VALUES (?, ?, ?, ?, ?, ?, ?)').run(did(d.id, str(c.id, 64)), d.id, str(c.number, 100), str(c.name, 200),
            CALL_KINDS.includes(c.kind) ? c.kind : 'missed', Math.min(time(c.seconds || 0), 604800), time(c.time));
        }
        for (const l of locs) {
          const lat = Number(l.lat), lng = Number(l.lng);
          if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
          const bearing = Number.isFinite(Number(l.bearing)) ? Math.round(Number(l.bearing)) % 360 : null;
          q('INSERT OR IGNORE INTO locations (id, device_id, lat, lng, accuracy, bearing, time) VALUES (?, ?, ?, ?, ?, ?, ?)').run(did(d.id, str(l.id, 64) || (time(l.time) + ':' + lat.toFixed(5))), d.id, lat, lng, Math.max(0, Number(l.accuracy) || 0), bearing, time(l.time));
        }
        for (const u of us) {
          const start = time(u.start), end = time(u.end), pkg = str(u.pkg, 200);
          if (!pkg || end <= start) continue;
          q(`INSERT INTO usage (id, device_id, pkg, app, messaging, start_at, end_at) VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (id) DO UPDATE SET end_at = max(end_at, excluded.end_at)`)
            .run(did(d.id, pkg + ':' + start), d.id, pkg, str(u.app, 100), u.messaging ? 1 : 0, start, end);
        }
      });
      seen(d.id);
      const ownerId = d.user_id;
      if (added.length && ownerId) sendToUser(ownerId, 'notifications', { deviceId: d.id, items: added.slice(-50) });
      if (us.length && ownerId) sendToUser(ownerId, 'usage', { deviceId: d.id });
      if (ms.length && ownerId) sendToUser(ownerId, 'sms', { deviceId: d.id });
      if (cs.length && ownerId) sendToUser(ownerId, 'calls', { deviceId: d.id });
      if (locs.length) { live(d.id).locateWanted = false; if (ownerId) sendToUser(ownerId, 'location', { deviceId: d.id }); changed(d.id); }
      reply(res, 200, { ok: true });
    },

    async 'POST /device/screen'(req, res) {
      const d = requireDevice(req);
      const b = await json(req);
      seen(d.id);
      // The child declined the one-time Android dialog, or stopped sharing from the phone.
      if (b.event === 'declined') setDesired(d.id, 'off', 'declined');
      else if (b.event === 'stopped' || b.event === 'ended') setDesired(d.id, 'off', 'stopped');
      reply(res, 200, phoneState(d.id));
    },

    async 'POST /device/frame'(req, res, url) {
      const d = requireDevice(req);
      const L = live(d.id);
      if (L.screen.desired !== 'on') throw new HttpError(409, 'Sharing is over');
      const b = await jpeg(req, 2 * 1024 * 1024);
      if (L.screen.desired !== 'on') throw new HttpError(409, 'Sharing is over');
      L.frame = b; L.frameSeq++;
      seen(d.id);
      for (const w of [...L.frameWaiters]) w();
      reply(res, 200, { ok: true });
    },

    async 'POST /device/shot'(req, res, url) {
      const d = requireDevice(req);
      const L = live(d.id);
      const id = url.searchParams.get('id');
      if (L.screen.desired !== 'on' || !L.shot || id !== L.shot) throw new HttpError(409, 'No screenshot was requested');
      const b = await jpeg(req, 15 * 1024 * 1024);
      if (id !== L.shot) throw new HttpError(409, 'No screenshot was requested');
      shots.save(id, b);
      q('INSERT INTO screenshots (id, device_id, taken_at) VALUES (?, ?, ?)').run(id, d.id, Date.now());
      L.shot = null;
      changed(d.id);
      if (d.user_id) sendToUser(d.user_id, 'screenshot', { deviceId: d.id, id });
      reply(res, 200, { ok: true });
    },

    // The child stopped listening from the phone's notice.
    async 'POST /device/listen'(req, res) {
      const d = requireDevice(req);
      const b = await json(req);
      seen(d.id);
      if (b.event === 'stopped') setListen(d.id, false);
      reply(res, 200, phoneState(d.id));
    },

    // The phone streams short microphone chunks here while listening is on. Nothing is written to disk;
    // chunks live in a small in-memory ring and are handed to the dashboard, then dropped.
    async 'POST /device/audio'(req, res) {
      const d = requireDevice(req);
      const L = live(d.id);
      if (L.listen !== 'on') throw new HttpError(409, 'Listening is off');
      const b = await readBody(req, 512 * 1024);
      L.audioSeq++;
      L.audio.push({ seq: L.audioSeq, buf: b });
      while (L.audio.length > 24) L.audio.shift();   // keep only the last few seconds
      seen(d.id);
      wakeAudio(L);
      reply(res, 200, { ok: true });
    },
  };

  // ---------- dashboard API ----------
  const range = (url) => [time(url.searchParams.get('from') || 0), time(url.searchParams.get('to') || Date.now() + 86400000)];
  // Which phone the dashboard is asking about. Scoped to the signed-in user's devices.
  function pick(url, user) {
    const devs = userDevices(user.id);
    const id = Number(url.searchParams.get('device')) || 0;
    const d = id ? devs.find((x) => x.id === id) : devs[0];
    if (!d) throw new HttpError(409, 'No phone is paired yet.');
    return d;
  }
  // Newest first, by date and search words, 50 at a time. Table and column names come only from the two calls below.
  function logRows(res, url, table, columns, user) {
    const d = pick(url, user), p = url.searchParams, [from, to] = range(url);
    const where = ['device_id = ?', 'time >= ?', 'time < ?'], args = [d.id, from, to];
    for (const word of (p.get('q') || '').trim().slice(0, 200).split(/\s+/).filter(Boolean)) {
      where.push('(' + columns.map((c) => `instr(lower(${c}), lower(?))`).join(' OR ') + ')');
      args.push(...columns.map(() => word));
    }
    const cur = /^(\d+)_(.+)$/.exec(p.get('before') || '');
    if (cur) { where.push('(time < ? OR (time = ? AND id < ?))'); args.push(+cur[1], +cur[1], cur[2]); }
    const rows = db.prepare(`SELECT * FROM ${table} WHERE ${where.join(' AND ')} ORDER BY time DESC, id DESC LIMIT 51`).all(...args);
    const more = rows.length > 50;
    if (more) rows.pop();
    reply(res, 200, { items: rows, next: more ? rows.at(-1).time + '_' + rows.at(-1).id : null });
  }

  const openApi = {
    async 'GET /api/me'(req, res) {
      const user = getUser(req);
      reply(res, 200, { needsSetup: !hasAdmin(), signedIn: !!user, ...(user ? { id: user.id, username: user.username, role: user.role } : {}) });
    },

    async 'POST /api/setup'(req, res) {
      guard(req, 'setup');
      const b = await json(req);
      if (hasAdmin() || !setupCode) throw new HttpError(409, 'An admin account already exists. Sign in instead.');
      if (!safeEq(cleanCode(b.code), setupCode)) throw new HttpError(403, 'That setup code is wrong. It was printed when you set up the server.');
      const username = str(b.username, 60).trim(), pw = typeof b.password === 'string' ? b.password : '';
      if (!username) throw new HttpError(400, 'Choose a user name.');
      if (pw.length < 10 || pw.length > 200) throw new HttpError(400, 'Use a password of at least 10 characters.');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await scrypt(pw, salt);
      if (hasAdmin()) throw new HttpError(409, 'An admin account already exists. Sign in instead.');
      q('INSERT INTO users (username, salt, hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(username, salt, hash, 'admin', Date.now());
      const userId = q('SELECT id FROM users WHERE username = ? COLLATE NOCASE').get(username).id;
      setupCode = null;
      startSession(req, res, userId);
    },

    async 'POST /api/login'(req, res) {
      guard(req, 'login');
      const b = await json(req);
      const u = q('SELECT * FROM users WHERE username = ? COLLATE NOCASE').get(str(b.username, 60).trim());
      const pw = typeof b.password === 'string' ? b.password.slice(0, 200) : '';
      const hash = await scrypt(pw, u ? u.salt : 'none');
      if (!u || !safeEq(hash, u.hash)) throw new HttpError(401, 'Wrong user name or password.');
      hits.delete('login:' + clientIp(req));
      startSession(req, res, u.id);
    },
  };

  const parentApi = {
    async 'POST /api/logout'(req, res, url, user) {
      q('DELETE FROM sessions WHERE token_hash = ?').run(sha(cookie(req)));
      for (const r of viewers) if (r.session === cookie(req)) r.end();
      reply(res, 200, { ok: true }, { 'Set-Cookie': 'fm_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0' });
    },
    async 'GET /api/events'(req, res, url, user) {
      res.writeHead(200, { ...HEADERS, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no', 'Cache-Control': 'no-store, no-transform' });
      res.session = cookie(req);
      res.userId = user.id;
      viewers.add(res);
      res.on('close', () => viewers.delete(res));
      res.write(`event: devices\ndata: ${JSON.stringify(devicesPayload(user.id))}\n\n`);
    },
    // List phones paired to this user.
    async 'GET /api/devices'(req, res, url, user) { reply(res, 200, devicesPayload(user.id)); },
    // Make a pairing code for the next phone to join. Devices are owned by the signed-in user.
    async 'POST /api/pair-code'(req, res, url, user) {
      const b = await json(req).catch(() => ({}));
      const pairing = { code: code(8), userId: user.id, name: str(b.name, 40).trim() || null, number: str(b.number, 24).trim() || null, expires: Date.now() + 10 * 60000 };
      setPairing(pairing);
      reply(res, 200, { ...pairing, lan: lanAddresses() });
    },
    // Edit a phone's label. Only the owner can edit.
    async 'POST /api/device/name'(req, res, url, user) {
      const b = await json(req);
      const d = deviceRow(Number(b.id) || 0);
      if (!d || d.user_id !== user.id) throw new HttpError(404, 'No such phone.');
      const name = 'name' in b ? (str(b.name, 40).trim() || null) : d.name;
      const number = 'number' in b ? (str(b.number, 24).trim() || null) : d.number;
      q('UPDATE device SET name = ?, number = ? WHERE id = ?').run(name, number, d.id);
      sendToUser(user.id, 'devices', devicesPayload(user.id));
      reply(res, 200, { ok: true });
    },
    // Set or toggle the app-open PIN for a phone. Only the owner can set it.
    async 'POST /api/device/pin'(req, res, url, user) {
      const b = await json(req);
      const d = deviceRow(Number(b.id) || 0);
      if (!d || d.user_id !== user.id) throw new HttpError(404, 'No such phone.');
      const enabled = !!b.enabled;
      const pinVal = str(b.pin, 20).replace(/\D/g, '').slice(0, 10);
      if (enabled && pinVal.length < 4) throw new HttpError(400, 'PIN must be at least 4 digits.');
      metaSet('pinEnabled:' + d.id, enabled ? '1' : '0');
      if (pinVal) metaSet('pin:' + d.id, pinVal);
      changed(d.id);  // wake the phone poll so it picks up the new PIN
      sendToUser(user.id, 'devices', devicesPayload(user.id));
      reply(res, 200, { ok: true });
    },
    // Remove one phone and permanently delete everything it sent.
    async 'DELETE /api/device'(req, res, url, user) {
      const d = pick(url, user);
      resetScreen(d.id);
      for (const s of q('SELECT id FROM screenshots WHERE device_id = ?').all(d.id)) removeShot(s.id);
      for (const t of ['notifications', 'usage', 'sms', 'calls', 'locations']) q(`DELETE FROM ${t} WHERE device_id = ?`).run(d.id);
      q('DELETE FROM device WHERE id = ?').run(d.id);
      q('DELETE FROM meta WHERE key = ?').run('screenDesired:' + d.id);
      q('DELETE FROM meta WHERE key = ?').run('listenDesired:' + d.id);
      q('DELETE FROM meta WHERE key = ?').run('pinEnabled:' + d.id);
      q('DELETE FROM meta WHERE key = ?').run('pin:' + d.id);
      lives.delete(d.id);
      sendToUser(user.id, 'devices', devicesPayload(user.id));
      reply(res, 200, { ok: true });
    },

    async 'GET /api/notifications'(req, res, url, user) {
      const d = pick(url, user), p = url.searchParams, [from, to] = range(url);
      const where = ['device_id = ?', 'posted_at >= ?', 'posted_at < ?'], args = [d.id, from, to];
      for (const word of (p.get('q') || '').trim().slice(0, 200).split(/\s+/).filter(Boolean)) {
        where.push('(instr(lower(title), lower(?)) OR instr(lower(text), lower(?)) OR instr(lower(app), lower(?)))');
        args.push(word, word, word);
      }
      if (p.get('pkg')) { where.push('pkg = ?'); args.push(p.get('pkg')); }
      if (p.get('messaging') === '1') where.push('messaging = 1');
      const cur = /^(\d+)_(.+)$/.exec(p.get('before') || '');
      if (cur) { where.push('(posted_at < ? OR (posted_at = ? AND id < ?))'); args.push(+cur[1], +cur[1], cur[2]); }
      const rows = db.prepare(`SELECT id, pkg, app, title, text, messaging, posted_at AS time FROM notifications
        WHERE ${where.join(' AND ')} ORDER BY posted_at DESC, id DESC LIMIT 51`).all(...args);
      const more = rows.length > 50;
      if (more) rows.pop();
      reply(res, 200, { items: rows, next: more ? rows.at(-1).time + '_' + rows.at(-1).id : null });
    },

    // One entry per app for the period: time in the foreground, opens, notifications, and the raw marks for the day strip.
    async 'GET /api/activity'(req, res, url, user) {
      const d = pick(url, user), [from, to] = range(url);
      const apps = new Map();
      const get = (r) => {
        if (!apps.has(r.pkg)) apps.set(r.pkg, { pkg: r.pkg, app: r.app, messaging: r.messaging, ms: 0, sessions: [], notes: [] });
        return apps.get(r.pkg);
      };
      for (const r of q('SELECT * FROM usage WHERE device_id = ? AND end_at > ? AND start_at < ? ORDER BY start_at').all(d.id, from, to)) {
        const a = get(r), s = Math.max(r.start_at, from), e = Math.min(r.end_at, to);
        a.ms += e - s; a.sessions.push([s, e]);
      }
      for (const r of q('SELECT pkg, app, messaging, posted_at FROM notifications WHERE device_id = ? AND posted_at >= ? AND posted_at < ? ORDER BY posted_at').all(d.id, from, to))
        get(r).notes.push(r.posted_at);
      reply(res, 200, { apps: [...apps.values()].sort((a, b) => b.ms - a.ms || b.notes.length - a.notes.length) });
    },
    async 'GET /api/sms'(req, res, url, user) { logRows(res, url, 'sms', ['number', 'name', 'text'], user); },
    async 'GET /api/calls'(req, res, url, user) { logRows(res, url, 'calls', ['number', 'name', 'kind'], user); },

    // Messages from chat notifications, grouped by contact or group.
    async 'GET /api/chats'(req, res, url, user) {
      const d = pick(url, user);
      reply(res, 200, { chats: q(`SELECT n.pkg, n.app, c.chat, c.count, n.title, n.text, n.posted_at AS time FROM
        (SELECT pkg, ${CHAT} AS chat, count(*) AS count, max(posted_at) AS latest FROM notifications
          WHERE messaging = 1 AND title <> '' AND device_id = ? GROUP BY 1, 2) c
        JOIN notifications n ON n.id = (SELECT id FROM notifications WHERE messaging = 1 AND device_id = ? AND pkg = c.pkg AND posted_at = c.latest AND ${CHAT} = c.chat LIMIT 1)
        ORDER BY c.latest DESC LIMIT 200`).all(d.id, d.id) });
    },
    async 'GET /api/chat'(req, res, url, user) {
      const d = pick(url, user), p = url.searchParams, args = [d.id, p.get('pkg') || '', p.get('chat') || ''];
      const cur = /^(\d+)_(.+)$/.exec(p.get('before') || '');
      if (cur) args.push(+cur[1], +cur[1], cur[2]);
      const rows = q(`SELECT id, title, text, posted_at AS time FROM notifications
        WHERE messaging = 1 AND device_id = ? AND pkg = ? AND ${CHAT} = ? ${cur ? 'AND (posted_at < ? OR (posted_at = ? AND id < ?))' : ''}
        ORDER BY posted_at DESC, id DESC LIMIT 51`).all(...args);
      const more = rows.length > 50;
      if (more) rows.pop();
      reply(res, 200, { items: rows.reverse(), older: more ? rows[0].time + '_' + rows[0].id : null });
    },
    async 'GET /api/apps'(req, res, url, user) {
      const d = pick(url, user);
      reply(res, 200, { apps: q('SELECT pkg, max(app) AS app FROM notifications WHERE device_id = ? GROUP BY pkg ORDER BY app COLLATE NOCASE').all(d.id) });
    },

    async 'GET /api/locations'(req, res, url, user) {
      const d = pick(url, user), [from, to] = range(url);
      reply(res, 200, { items: q('SELECT id, lat, lng, accuracy, bearing, time FROM locations WHERE device_id = ? AND time >= ? AND time < ? ORDER BY time DESC LIMIT 500').all(d.id, from, to) });
    },
    async 'POST /api/locate'(req, res, url, user) {
      const d = pick(url, user), L = live(d.id);
      if (!isOnline(deviceRow(d.id))) throw new HttpError(409, 'The phone is offline, so it cannot be located right now.');
      if (!L.locateWanted) { L.locateWanted = true; changed(d.id); }
      reply(res, 200, { ok: true });
    },

    // Listen: hear the child live.
    async 'POST /api/listen/on'(req, res, url, user) { const d = pick(url, user); setListen(d.id, true); reply(res, 200, deviceStatus(deviceRow(d.id))); },
    async 'POST /api/listen/off'(req, res, url, user) { const d = pick(url, user); setListen(d.id, false); reply(res, 200, deviceStatus(deviceRow(d.id))); },
    async 'GET /api/audio'(req, res, url, user) {
      const d = pick(url, user), L = live(d.id);
      if (L.listen !== 'on') throw new HttpError(409, 'Listening is off');
      const after = Number(url.searchParams.get('after') || 0);
      const give = () => {
        if (L.listen !== 'on') return reply(res, 409, { error: 'Listening is off' });
        const chunk = L.audio.find((c) => c.seq > after);
        if (!chunk) return reply(res, 204);
        reply(res, 200, chunk.buf, { 'Content-Type': 'application/octet-stream', 'X-Audio-Seq': String(chunk.seq) });
      };
      if (L.audio.some((c) => c.seq > after)) return give();
      const done = () => { clearTimeout(timer); L.audioWaiters.delete(done); give(); };
      const timer = setTimeout(() => { L.audioWaiters.delete(done); reply(res, 204); }, 20000);
      L.audioWaiters.add(done);
      res.on('close', () => { clearTimeout(timer); L.audioWaiters.delete(done); });
    },

    async 'POST /api/screen/enable'(req, res, url, user) {
      const d = pick(url, user);
      if (live(d.id).screen.desired !== 'on') setDesired(d.id, 'on', null);
      reply(res, 200, deviceStatus(deviceRow(d.id)));
    },
    async 'POST /api/screen/disable'(req, res, url, user) { const d = pick(url, user); setDesired(d.id, 'off', 'disabled'); reply(res, 200, deviceStatus(deviceRow(d.id))); },
    async 'POST /api/screen/watch'(req, res, url, user) {
      const d = pick(url, user), L = live(d.id);
      if (L.screen.desired !== 'on' || !L.phoneReady) throw new HttpError(409, 'Screen viewing is not set up on the phone yet.');
      L.screen.watching = true; L.screen.lastView = Date.now();
      if (!L.screen.startedAt) L.screen.startedAt = Date.now();
      changed(d.id);
      reply(res, 200, deviceStatus(deviceRow(d.id)));
    },
    async 'POST /api/screen/unwatch'(req, res, url, user) { const L = live(pick(url, user).id); if (L.screen.watching) { L.screen.watching = false; changed(L.id); } reply(res, 200, { ok: true }); },
    async 'POST /api/screen/shot'(req, res, url, user) {
      const d = pick(url, user), L = live(d.id);
      if (L.screen.desired !== 'on' || !L.phoneReady) throw new HttpError(409, 'Turn on screen viewing first.');
      if (!L.shot) { L.shot = crypto.randomUUID(); changed(d.id); }
      reply(res, 200, { id: L.shot });
    },
    async 'GET /api/screen/frame'(req, res, url, user) {
      const d = pick(url, user), L = live(d.id);
      if (L.screen.desired !== 'on') throw new HttpError(409, 'Not sharing');
      L.screen.watching = true; L.screen.lastView = Date.now();
      const after = Number(url.searchParams.get('after') || 0);
      const give = () => {
        if (L.screen.desired !== 'on') return reply(res, 409, { error: 'Not sharing' });
        reply(res, 200, L.frame, { 'Content-Type': 'image/jpeg', 'X-Frame-Seq': String(L.frameSeq) });
      };
      if (L.frame && L.frameSeq !== after) return give();
      const done = () => { clearTimeout(timer); L.frameWaiters.delete(done); give(); };
      const timer = setTimeout(() => { L.frameWaiters.delete(done); reply(res, 204); }, 20000);
      L.frameWaiters.add(done);
      res.on('close', () => { clearTimeout(timer); L.frameWaiters.delete(done); });
    },
    async 'GET /api/screenshots'(req, res, url, user) {
      const d = pick(url, user), [from, to] = range(url);
      reply(res, 200, { items: q('SELECT id, taken_at AS time FROM screenshots WHERE device_id = ? AND taken_at >= ? AND taken_at < ? ORDER BY taken_at DESC LIMIT 200').all(d.id, from, to) });
    },
  };

  // ---------- admin-only API (user management) ----------
  const adminApi = {
    async 'GET /api/users'(req, res, url, user) {
      const users = q('SELECT id, username, role, created_at FROM users ORDER BY id').all();
      const counts = {};
      for (const d of allDevices()) counts[d.user_id] = (counts[d.user_id] || 0) + 1;
      reply(res, 200, { users: users.map((u) => ({ ...u, deviceCount: counts[u.id] || 0 })) });
    },
    async 'POST /api/users'(req, res, url, user) {
      const b = await json(req);
      const username = str(b.username, 60).trim(), pw = typeof b.password === 'string' ? b.password : '';
      if (!username) throw new HttpError(400, 'Choose a user name.');
      if (pw.length < 8 || pw.length > 200) throw new HttpError(400, 'Use a password of at least 8 characters.');
      if (q('SELECT 1 FROM users WHERE username = ? COLLATE NOCASE').get(username)) throw new HttpError(409, 'That user name is already taken.');
      const role = b.role === 'admin' ? 'admin' : 'user';
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await scrypt(pw, salt);
      q('INSERT INTO users (username, salt, hash, role, created_at) VALUES (?, ?, ?, ?, ?)').run(username, salt, hash, role, Date.now());
      reply(res, 200, { ok: true });
    },
    async 'DELETE /api/users'(req, res, url, user) {
      const id = Number(url.searchParams.get('id'));
      if (!id) throw new HttpError(400, 'Missing user id.');
      if (id === user.id) throw new HttpError(400, 'You cannot delete your own account.');
      const target = q('SELECT id, username, role FROM users WHERE id = ?').get(id);
      if (!target) throw new HttpError(404, 'No such user.');
      // Delete user's devices and all their data
      for (const d of userDevices(id)) {
        resetScreen(d.id);
        for (const s of q('SELECT id FROM screenshots WHERE device_id = ?').all(d.id)) removeShot(s.id);
        for (const t of ['notifications', 'usage', 'sms', 'calls', 'locations']) q(`DELETE FROM ${t} WHERE device_id = ?`).run(d.id);
        q('DELETE FROM device WHERE id = ?').run(d.id);
        q('DELETE FROM meta WHERE key = ?').run('screenDesired:' + d.id);
        q('DELETE FROM meta WHERE key = ?').run('listenDesired:' + d.id);
        q('DELETE FROM meta WHERE key = ?').run('pinEnabled:' + d.id);
        q('DELETE FROM meta WHERE key = ?').run('pin:' + d.id);
        lives.delete(d.id);
      }
      q('DELETE FROM sessions WHERE user_id = ?').run(id);
      q('DELETE FROM users WHERE id = ?').run(id);
      reply(res, 200, { ok: true });
    },
    async 'POST /api/users/password'(req, res, url, user) {
      const b = await json(req);
      const id = Number(b.id);
      if (!id) throw new HttpError(400, 'Missing user id.');
      const target = q('SELECT id FROM users WHERE id = ?').get(id);
      if (!target) throw new HttpError(404, 'No such user.');
      const pw = typeof b.password === 'string' ? b.password : '';
      if (pw.length < 8 || pw.length > 200) throw new HttpError(400, 'Use a password of at least 8 characters.');
      const salt = crypto.randomBytes(16).toString('hex');
      const hash = await scrypt(pw, salt);
      q('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, hash, id);
      // Invalidate that user's sessions so they must sign in again.
      if (id !== user.id) q('DELETE FROM sessions WHERE user_id = ?').run(id);
      reply(res, 200, { ok: true });
    },
  };

  async function handle(req, res) {
    const url = new URL(req.url, 'http://x');
    const key = req.method + ' ' + url.pathname;
    if (key === 'GET /healthz') return reply(res, 200, { ok: true });
    if (Object.hasOwn(phoneApi, key)) return phoneApi[key](req, res, url);
    if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');

    // Browsers will not let another site add this header, which blocks forged requests.
    if (req.method !== 'GET' && req.headers['x-requested-with'] !== 'dashboard') throw new HttpError(403, 'Forbidden');
    if (Object.hasOwn(openApi, key)) return openApi[key](req, res, url);
    const user = getUser(req);
    if (!user) throw new HttpError(401, 'Sign in first.');
    if (Object.hasOwn(parentApi, key)) return parentApi[key](req, res, url, user);
    if (Object.hasOwn(adminApi, key)) {
      if (user.role !== 'admin') throw new HttpError(403, 'Admin access required.');
      return adminApi[key](req, res, url, user);
    }

    const m = /^\/api\/screenshots\/([0-9a-f-]{36})$/.exec(url.pathname);
    if (m) {
      // Verify the screenshot belongs to one of the user's devices
      const shot = q('SELECT s.id, s.device_id FROM screenshots s JOIN device d ON s.device_id = d.id WHERE s.id = ? AND d.user_id = ?').get(m[1], user.id);
      if (shot) {
        if (req.method === 'GET') return reply(res, 200, shots.read(m[1]), { 'Content-Type': 'image/jpeg' });
        if (req.method === 'DELETE') { removeShot(m[1]); return reply(res, 200, { ok: true }); }
      }
    }
    throw new HttpError(404, 'Not found');
  }

  const listener = (req, res) => {
    handle(req, res).catch((e) => {
      if (!(e instanceof HttpError)) console.error(e);
      if (res.headersSent) return res.destroy();
      const extra = e.status === 413 ? { Connection: 'close' } : {};
      reply(res, e.status || 500, { error: e instanceof HttpError ? e.message : 'Server error' }, extra);
    });
  };
  return { listener, setupCode: () => setupCode };
}

module.exports = { createApp, HEADERS_FOR_PAGES, isPrivateIp };
