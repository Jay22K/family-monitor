'use strict';
// Runs the real server on a temporary folder and drives it as both the phone and the dashboard.
// With CLOUDFLARE=1 it does the same inside Cloudflare's runtime (run `npm install` in cloudflare/ first).
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-'));
const PORT = 18080, B = `http://127.0.0.1:${PORT}`;
const SERVER = path.join(__dirname, '../server/server.js');
const ENV = { ...process.env, PORT, DATA_DIR: dir, SETUP_CODE: 'SETUPCODE1', POLL_MS: 1500, REQUEST_MS: 3000, STALL_MS: 5000, NOVIEW_MS: 4000 };
let child, cookie = '', token = '';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CF = !!process.env.CLOUDFLARE;
async function boot() {
  if (CF) {
    const cwd = path.join(__dirname, '../cloudflare');
    const vars = ['SETUP_CODE', 'POLL_MS', 'REQUEST_MS', 'STALL_MS', 'NOVIEW_MS'].flatMap((k) => ['--var', `${k}:${ENV[k]}`]);
    child = spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--ip', '127.0.0.1', '--port', PORT, '--persist-to', dir, '--log-level', 'error', ...vars], { cwd, env: process.env, stdio: ['ignore', 'inherit', 'inherit'] });
  } else child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env: ENV, stdio: 'inherit' });
  for (let i = 0; i < 600; i++) { try { if ((await fetch(B + '/healthz')).ok) return; } catch { /* not up yet */ } await sleep(50); }
  throw new Error('The server did not start');
}
const web = async (method, url, body, extra = {}) => {
  const r = await fetch(B + url, { method, headers: { 'X-Requested-With': 'dashboard', cookie, ...extra }, body: body && JSON.stringify(body) });
  return { status: r.status, headers: r.headers, body: await r.json().catch(() => null) };
};
const phone = async (url, body, t = token) => {
  const raw = Buffer.isBuffer(body);
  const r = await fetch(B + url, { method: 'POST', headers: { Authorization: 'Bearer ' + t }, body: raw ? body : JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const STATUS = { battery: 80, notificationAccess: true, usageAccess: true, showNotices: true, batteryUnrestricted: true, sharingReady: false };
test.before(boot);
test.after(async () => { child.kill(); await sleep(CF ? 1500 : 200); fs.rmSync(dir, { recursive: true, force: true }); });

test('setup needs the code and a long password, and works once', async () => {
  assert.equal((await web('POST', '/api/setup', { code: 'WRONG', username: 'mum', password: 'long enough pw' })).status, 403);
  assert.equal((await web('POST', '/api/setup', { code: 'setup-code1', username: 'mum', password: 'short' })).status, 400);
  const r = await web('POST', '/api/setup', { code: 'setup-code1', username: 'mum', password: 'long enough pw' });
  assert.equal(r.status, 200);
  const c = r.headers.get('set-cookie');
  assert.match(c, /HttpOnly; SameSite=Strict/);
  cookie = c.split(';')[0];
  assert.equal((await web('POST', '/api/setup', { code: 'setup-code1', username: 'x', password: 'long enough pw' })).status, 409);
});
test('cookie is Secure on a public host name', { skip: CF }, async () => {
  const out = execFileSync('curl', ['-s', '-i', '--noproxy', '*', '-H', 'Host: family.example.com', '-H', 'X-Requested-With: dashboard', '--data-raw', '{"username":"MUM","password":"long enough pw"}', B + '/api/login']).toString();
  assert.match(out, /set-cookie: .*; Secure/i);
});
test('everything private refuses strangers and forged requests', async () => {
  for (const u of ['/api/notifications', '/api/activity', '/api/apps', '/api/events', '/api/screen/frame', '/api/screenshots'])
    assert.equal((await fetch(B + u)).status, 401, u);
  assert.equal((await fetch(B + '/api/pair-code', { method: 'POST', headers: { cookie } })).status, 403);
  for (const u of ['/device/poll', '/device/events', '/device/frame', '/device/shot', '/device/screen'])
    assert.equal((await phone(u, {}, 'x'.repeat(43))).status, 401, u);
  assert.equal((await fetch(B + '/../server.js')).status, 404);
  assert.equal((await fetch(B + '/data/monitor.db')).status, 404);
});
test('the app can be downloaded without signing in', async () => {
  const r = await fetch(B + '/app');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /android\.package-archive/);
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(fs.readFileSync(path.join(__dirname, '../server/public/FamilyMonitor.apk'))));
});
test('pairing code works once', async () => {
  const code = (await web('POST', '/api/pair-code')).body.code;
  assert.equal((await phone('/device/pair', { code: 'AAAAAAAA', model: 'x' }, 'none')).status, 403);
  const r = await phone('/device/pair', { code: code.toLowerCase().slice(0, 4) + '-' + code.slice(4), model: 'samsung SM-S921B' }, 'none');
  assert.equal(r.status, 200); token = r.body.token;
  assert.equal((await phone('/device/pair', { code, model: 'x' }, 'none')).status, 403);
});
const noon = new Date().setHours(12, 0, 0, 0) - 86400000;
test('notifications: stored once, searchable by text and date, paged', async () => {
  const mk = (i, over) => ({ id: 'n' + i, pkg: 'com.whatsapp', app: 'WhatsApp', title: 'Asha', text: 'message ' + i, time: noon + i * 1000, messaging: true, ...over });
  const list = Array.from({ length: 120 }, (_, i) => mk(i));
  list.push(mk(500, { pkg: 'com.game', app: 'Game', title: '100% off', text: '<img src=x onerror=alert(1)> नमस्ते', messaging: false, time: noon - 5 * 86400000 }));
  assert.equal((await phone('/device/events', { notifications: list, usage: [] })).status, 200);
  await phone('/device/events', { notifications: list, usage: [] });
  let seen = 0, before = '';
  do { const r = (await web('GET', '/api/notifications?before=' + before)).body; seen += r.items.length; before = r.next; } while (before);
  assert.equal(seen, 121);
  const find = async (p) => (await web('GET', '/api/notifications?' + new URLSearchParams(p))).body.items.length;
  assert.equal(await find({ q: 'asha 77' }), 1);
  assert.equal(await find({ q: '100%' }), 1);
  assert.equal(await find({ q: '%' }), 1);
  assert.equal(await find({ q: 'नमस्ते' }), 1);
  assert.equal(await find({ pkg: 'com.game' }), 1);
  assert.equal(await find({ from: noon - 5 * 86400000 - 1, to: noon - 5 * 86400000 + 1 }), 1);
  assert.equal(await find({ from: noon + 200000 }), 0);
});
test('chats: grouped by contact and group, in order, paged', async () => {
  const m = (i, title, text) => ({ id: 'c' + i, pkg: 'chat.app', app: 'Chat', title, text, time: noon + i, messaging: true });
  await phone('/device/events', { notifications: [m(1, 'Class 3B: Riya', 'one'), m(2, 'Class 3B: Dev', 'two'), m(3, 'Nani', 'three')] });
  const mine = (await web('GET', '/api/chats')).body.chats.filter((c) => c.pkg === 'chat.app');
  assert.deepEqual(mine.map((c) => [c.chat, c.count, c.text]), [['Nani', 1, 'three'], ['Class 3B', 2, 'two']]);
  const get = async (o) => (await web('GET', '/api/chat?' + new URLSearchParams(o))).body;
  assert.deepEqual((await get({ pkg: 'chat.app', chat: 'Class 3B' })).items.map((x) => x.text), ['one', 'two']);
  const a = await get({ pkg: 'com.whatsapp', chat: 'Asha' }), b = await get({ pkg: 'com.whatsapp', chat: 'Asha', before: a.older });
  assert.equal(a.items.at(-1).text, 'message 119'); assert.equal(a.items[0].text, 'message 70'); assert.equal(b.items.at(-1).text, 'message 69');
  assert.equal((await fetch(B + '/api/chats')).status, 401);
});
test('locations: stored, validated, searchable by date; locate request reaches the phone', async () => {
  const locs = [
    { id: 'g1', lat: 19.076, lng: 72.8777, accuracy: 25, time: noon },
    { id: 'g2', lat: 19.08, lng: 72.88, accuracy: 10, time: noon + 60000 },
    { id: 'bad', lat: 999, lng: 0, accuracy: 5, time: noon },
  ];
  for (let i = 0; i < 2; i++) assert.equal((await phone('/device/events', { locations: locs })).status, 200);
  const items = (await web('GET', '/api/locations')).body.items;
  assert.equal(items.length, 2, 'the out-of-range point is rejected, duplicates ignored');
  assert.equal(items[0].id, '1:g2', 'ids are namespaced per phone');
  assert.equal((await web('GET', `/api/locations?from=${noon + 30000}&to=${noon + 90000}`)).body.items.length, 1);
  // locate request is passed to the phone and cleared once a fix arrives
  const r = await web('POST', '/api/locate');
  assert.equal(r.status, 200);
  assert.equal((await phone('/device/poll', { v: 0, status: STATUS })).body.locate, true);
  await phone('/device/events', { locations: [{ id: 'g3', lat: 19.081, lng: 72.881, accuracy: 8, time: noon + 120000 }] });
  assert.equal((await phone('/device/poll', { v: 0, status: STATUS })).body.locate, false, 'cleared after the fix');
  assert.equal((await fetch(B + '/api/locations')).status, 401);
});
test('sms and calls: stored once, searchable, by date', async () => {
  const sms = [{ id: 's1', number: '+919800000001', name: 'Papa', text: 'Reached?', sent: false, time: noon }, { id: 's2', number: '+919800000001', name: 'Papa', text: 'Yes', sent: true, time: noon + 1 }];
  const calls = [{ id: 'k1', number: '+919800000002', name: '', kind: 'missed', seconds: 0, time: noon }, { id: 'k2', number: '', name: '', kind: 'odd', seconds: 5, time: noon + 86400000 }];
  for (let i = 0; i < 2; i++) assert.equal((await phone('/device/events', { sms, calls })).status, 200);
  const get = async (u, o = {}) => (await web('GET', u + '?' + new URLSearchParams(o))).body.items;
  assert.deepEqual((await get('/api/sms')).map((x) => [x.text, x.sent]), [['Yes', 1], ['Reached?', 0]]);
  assert.equal((await get('/api/sms', { q: 'papa reached' })).length, 1);
  assert.equal((await get('/api/calls')).length, 2);
  assert.equal((await get('/api/calls', { q: '0002' }))[0].kind, 'missed');
  assert.equal((await get('/api/calls', { from: noon, to: noon + 1 })).length, 1);
  for (const u of ['/api/sms', '/api/calls']) assert.equal((await fetch(B + u)).status, 401);
});
test('activity: an open session grows, and days are cut at midnight', async () => {
  const day = new Date(noon).setHours(0, 0, 0, 0);
  const s = { pkg: 'com.whatsapp', app: 'WhatsApp', messaging: true, start: day - 600000 };
  await phone('/device/events', { usage: [{ ...s, end: day + 60000 }] });
  await phone('/device/events', { usage: [{ ...s, end: day + 300000 }] });
  await phone('/device/events', { usage: [{ ...s, end: day + 60000 }] });
  const a = (await web('GET', `/api/activity?from=${day}&to=${day + 86400000}`)).body.apps.find((x) => x.pkg === 'com.whatsapp');
  assert.equal(a.ms, 300000); assert.equal(a.sessions.length, 1); assert.equal(a.notes.length, 120);
});
async function sync(ready = false) { return (await phone('/device/poll', { v: 0, status: { ...STATUS, sharingReady: ready } })).body; }
test('enabling screen viewing asks the phone for one tap', async () => {
  await sync(false);
  const t = Date.now(), waiting = phone('/device/poll', { v: (await sync(false)).v, status: { ...STATUS, sharingReady: false } });
  await sleep(100);
  await web('POST', '/api/screen/enable');
  assert.equal((await waiting).body.screen.want, 'on');
  assert.ok(Date.now() - t < 1500);
});
test('nothing streams until the phone reports it is ready', async () => {
  // phone not ready yet: frames and screenshots are refused
  assert.equal((await phone('/device/frame', JPG)).status, 200, 'desired is on, so a frame is accepted'); // desired on
  assert.equal((await web('POST', '/api/screen/watch')).status, 409, 'cannot watch until ready');
  assert.equal((await web('POST', '/api/screen/shot')).status, 409, 'cannot screenshot until ready');
  // child declines the Android dialog
  await phone('/device/screen', { event: 'declined' });
  let st = await sync(false);
  assert.equal(st.screen.want, 'off');
});
test('one tap, then view and screenshot with no more asking', async () => {
  await web('POST', '/api/screen/enable');
  // the child taps Allow: the phone now reports it holds the permission
  let st = await sync(true);
  assert.equal(st.screen.want, 'on');
  // parent can take a screenshot straight away, no per-time request
  const big = Buffer.concat([JPG, crypto.randomBytes(2500000)]);
  assert.equal((await web('POST', '/api/screen/shot')).status, 200);
  const shot = (await sync(true)).shot;
  assert.equal((await phone('/device/shot?id=..%2Fevil', JPG)).status, 409);
  assert.equal((await phone('/device/shot?id=' + shot, big)).status, 200);
  const saved = await fetch(B + '/api/screenshots/' + shot, { headers: { cookie } });
  assert.ok(Buffer.from(await saved.arrayBuffer()).equals(big));
  // parent views live
  await web('POST', '/api/screen/watch');
  assert.equal((await sync(true)).screen.stream, true, 'phone is told to stream');
  assert.equal((await phone('/device/frame', Buffer.from('nope'))).status, 400);
  assert.equal((await phone('/device/frame', JPG)).status, 200);
  const f = await fetch(B + '/api/screen/frame', { headers: { cookie } });
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), JPG);
  // stop viewing, but the permission stays: another screenshot still works with no new tap
  await web('POST', '/api/screen/unwatch');
  assert.equal((await sync(true)).screen.stream, false, 'streaming stops');
  assert.equal((await web('POST', '/api/screen/shot')).status, 200, 'still ready without asking again');
  await web('DELETE', '/api/screenshots/' + shot);
});
test('viewing stops by itself when nobody watches, but stays ready', async () => {
  await web('POST', '/api/screen/watch');
  assert.equal((await sync(true)).screen.stream, true);
  await sleep(7000); // NOVIEW_MS is 4000 in the test env
  const st = await sync(true);
  assert.equal(st.screen.stream, false, 'stopped streaming');
  assert.equal(st.screen.want, 'on', 'but still ready, no new tap needed');
});
test('turning it off gives up the permission on the phone', async () => {
  await web('POST', '/api/screen/disable');
  assert.equal((await sync(true)).screen.want, 'off');
  assert.equal((await phone('/device/frame', JPG)).status, 409);
});
test('listen: streams audio only while on, and the phone is told', async () => {
  const PCM = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
  // Off by default: the phone is not asked to listen, and uploads/polls are refused.
  assert.equal((await sync(false)).listen, false);
  assert.equal((await phone('/device/audio', PCM)).status, 409);
  assert.equal((await fetch(B + '/api/audio', { headers: { cookie } })).status, 409);
  // Turn it on.
  const on = await web('POST', '/api/listen/on');
  assert.equal(on.status, 200);
  assert.equal(on.body.listen.on, true);
  assert.equal((await sync(false)).listen, true, 'the phone is told to start the microphone');
  // The phone streams a chunk; the dashboard long-poll returns it in order with a sequence number.
  assert.equal((await phone('/device/audio', PCM)).status, 200);
  const f = await fetch(B + '/api/audio?after=0', { headers: { cookie } });
  assert.equal(f.status, 200);
  assert.deepEqual(Buffer.from(await f.arrayBuffer()), PCM);
  assert.equal(f.headers.get('x-audio-seq'), '1');
  // Turn it off: the phone is told to stop, and uploads are refused again.
  assert.equal((await web('POST', '/api/listen/off')).body.listen.on, false);
  assert.equal((await sync(false)).listen, false);
  assert.equal((await phone('/device/audio', PCM)).status, 409);
});
test('a fresh server adopts a phone that still holds the permission', async () => {
  // simulate server restart: in-memory screen state is lost, DB (login) survives
  child.kill(); await new Promise((r) => child.on('exit', r)); await boot();
  await web('POST', '/api/login', { username: 'mum', password: 'long enough pw' });
  // phone reports it is still ready -> server should adopt it as 'on'
  const st = await sync(true);
  assert.equal(st.screen.want, 'on');
  await web('POST', '/api/screen/disable');
});
test('data and login survive a restart', async () => {
  child.kill(); await new Promise((r) => child.on('exit', r)); await boot();
  assert.equal((await web('GET', '/api/me')).body.signedIn, true);
  assert.equal((await sync(false)).screen.want, 'off');
});
test('sign out ends the session; repeated wrong passwords are blocked', async () => {
  const old = cookie;
  await web('POST', '/api/logout');
  cookie = old; assert.equal((await web('GET', '/api/apps')).status, 401);
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push((await web('POST', '/api/login', { username: 'mum', password: 'bad' + i })).status);
  assert.deepEqual([codes[0], codes[9], codes[10]], [401, 401, 429]);
  child.kill(); await new Promise((r) => child.on('exit', r)); await boot();
  const r = await web('POST', '/api/login', { username: 'mum', password: 'long enough pw' });
  assert.equal(r.status, 200); cookie = r.headers.get('set-cookie').split(';')[0];
});
test('removing the phone deletes everything and locks it out', async () => {
  assert.equal((await web('DELETE', '/api/device')).status, 200);
  assert.equal((await phone('/device/poll', { v: 0 })).status, 401);
  assert.equal((await web('GET', '/api/devices')).body.devices.length, 0);
  // With no phone paired, data endpoints report there is nothing to show.
  for (const u of ['notifications', 'sms', 'calls']) assert.equal((await web('GET', '/api/' + u)).status, 409);
});

test('multiple phones: each keeps its own data, status and screen state', async () => {
  const pair = async (model, number) => {
    const code = (await web('POST', '/api/pair-code', { name: model, number })).body.code;
    const r = await phone('/device/pair', { code, model }, 'none');
    assert.equal(r.status, 200);
    return r.body.token;
  };
  const tA = await pair('Phone A', '+91 90000 11111');
  const tB = await pair('Phone B', '+91 90000 22222');
  let devices = (await web('GET', '/api/devices')).body.devices;
  assert.equal(devices.length, 2);
  const A = devices.find((d) => d.model === 'Phone A'), Bd = devices.find((d) => d.model === 'Phone B');
  assert.ok(A && Bd);
  assert.equal(A.name, 'Phone A', 'name from the pairing code sticks');
  assert.equal(A.number, '+91 90000 11111', 'number from the pairing code sticks');

  // The same raw id from two phones must not collide or overwrite.
  await phone('/device/events', { notifications: [{ id: 'n1', pkg: 'com.whatsapp', app: 'WhatsApp', title: 'Asha', text: 'from A', messaging: true, time: noon }] }, tA);
  await phone('/device/events', { notifications: [{ id: 'n1', pkg: 'com.whatsapp', app: 'WhatsApp', title: 'Ravi', text: 'from B', messaging: true, time: noon }] }, tB);
  const nA = (await web('GET', '/api/notifications?device=' + A.id)).body.items;
  const nB = (await web('GET', '/api/notifications?device=' + Bd.id)).body.items;
  assert.deepEqual([nA.length, nA[0].text], [1, 'from A']);
  assert.deepEqual([nB.length, nB[0].text], [1, 'from B']);
  assert.deepEqual((await web('GET', '/api/chats?device=' + Bd.id)).body.chats.map((c) => c.chat), ['Ravi']);

  // Edit one phone's name and number; the other field is left out and must be kept.
  assert.equal((await web('POST', '/api/device/name', { id: Bd.id, name: 'Kid 2', number: '+91 98888 00000' })).status, 200);
  let b2 = (await web('GET', '/api/devices')).body.devices.find((d) => d.id === Bd.id);
  assert.deepEqual([b2.name, b2.number], ['Kid 2', '+91 98888 00000']);
  assert.equal((await web('POST', '/api/device/name', { id: Bd.id, name: 'Kid Two' })).status, 200);
  b2 = (await web('GET', '/api/devices')).body.devices.find((d) => d.id === Bd.id);
  assert.deepEqual([b2.name, b2.number], ['Kid Two', '+91 98888 00000'], 'omitted number is kept');

  // Screen state is independent per phone.
  await web('POST', '/api/screen/enable?device=' + A.id);
  devices = (await web('GET', '/api/devices')).body.devices;
  assert.equal(devices.find((d) => d.id === A.id).screen.desired, 'on');
  assert.equal(devices.find((d) => d.id === Bd.id).screen.desired, 'off');

  // Removing one leaves the other and its data untouched, and locks out the removed phone.
  assert.equal((await web('DELETE', '/api/device?device=' + A.id)).status, 200);
  const left = (await web('GET', '/api/devices')).body.devices;
  assert.deepEqual([left.length, left[0].id], [1, Bd.id]);
  assert.equal((await web('GET', '/api/notifications?device=' + Bd.id)).body.items.length, 1);
  assert.equal((await phone('/device/poll', { v: 0 }, tA)).status, 401);
});
