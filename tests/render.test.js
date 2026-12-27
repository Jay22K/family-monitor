'use strict';
// Render wipes the disk on restart. Run `npm install` in render/ first.
const test = require('node:test'), assert = require('node:assert/strict');
const { spawn } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fmr-')), store = path.join(tmp, 'store'); fs.mkdirSync(store);
const B = 'http://127.0.0.1:18081', env = { ...process.env, PORT: 18081, DATA_DIR: path.join(tmp, 'data'), FAKE_BLOB: store, SETUP_CODE: 'ab+/12Cd==', BLOB_READ_WRITE_TOKEN: 'x', BACKUP_KEY: 'k'.repeat(40), CHECK_MS: 200 };
let child, cookie; const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function boot(over = {}) {
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '-r', path.join(__dirname, 'fake-blob.js'), path.join(__dirname, '../render/start.js')], { env: { ...env, ...over }, stdio: 'ignore' });
  let code = null; child.on('exit', (c) => { code = c; });
  for (let i = 0; i < 100; i++) { if (code !== null) return code; try { await fetch(B + '/healthz'); return 'up'; } catch { await sleep(50); } }
}
async function stop(sig) { const x = new Promise((r) => child.on('exit', r)); child.kill(sig); await x; fs.rmSync(env.DATA_DIR, { recursive: true, force: true }); }
const call = async (m, u, b, h = {}) => { const r = await fetch(B + u, { method: m, headers: { 'X-Requested-With': 'dashboard', cookie, ...h }, body: Buffer.isBuffer(b) ? b : b && JSON.stringify(b) }); return { s: r.status, c: r.headers.get('set-cookie'), b: Buffer.from(await r.arrayBuffer()), get j() { return JSON.parse(this.b); } }; };
test.after(() => { child.kill('SIGKILL'); fs.rmSync(tmp, { recursive: true, force: true }); });

test('login, pairing, history and screenshots survive a wiped disk', async () => {
  assert.equal(await boot(), 'up');
  const r = await call('POST', '/api/setup', { code: 'ab+/12Cd==', username: 'p', password: 'long enough pw' });
  assert.equal(r.s, 200); cookie = r.c.split(';')[0];
  const phone = { Authorization: 'Bearer ' + (await call('POST', '/device/pair', { code: (await call('POST', '/api/pair-code')).j.code, model: 'S24' })).j.token };
  await sleep(700); await stop('SIGKILL'); // a crash, with no chance to save
  assert.equal(await boot(), 'up');
  assert.equal((await call('POST', '/device/poll', { v: 0, status: {} }, phone)).s, 200, 'phone is still paired');
  cookie = (await call('POST', '/api/login', { username: 'p', password: 'long enough pw' })).c.split(';')[0];
  await call('POST', '/device/events', { notifications: [{ id: 'a', pkg: 'w', app: 'W', title: 'SECRETNAME', text: 'hi', time: Date.now() }] }, phone);
  await call('POST', '/api/screen/enable');
  const ready = { ...phone }; // the phone reports it holds the screen permission
  await call('POST', '/device/poll', { v: 0, status: { sharingReady: true } }, ready);
  await call('POST', '/api/screen/shot');
  const shot = (await call('POST', '/device/poll', { v: 0, status: { sharingReady: true } }, ready)).j.shot, jpg = Buffer.from([0xff, 0xd8, 1, 2, 3]);
  assert.equal((await call('POST', '/device/shot?id=' + shot, jpg, ready)).s, 200);
  await stop('SIGTERM');
  for (const n of fs.readdirSync(store)) assert.ok(!fs.readFileSync(path.join(store, n)).includes('SECRETNAME') && !fs.readFileSync(path.join(store, n)).includes('SQLite'), 'stored copy is encrypted');
  assert.equal(await boot(), 'up');
  assert.equal((await call('GET', '/api/notifications')).j.items[0].title, 'SECRETNAME');
  assert.deepEqual((await call('GET', '/api/screenshots/' + shot)).b, jpg);
  await call('DELETE', '/api/device'); await sleep(700);
  assert.equal(fs.readdirSync(store).length, 1, 'removed screenshots are removed from storage');
  await stop('SIGTERM');
});
test('refuses to start, and keeps the good copy, if storage is down or the key is wrong', async () => {
  const file = path.join(store, fs.readdirSync(store)[0]), before = fs.readFileSync(file);
  fs.writeFileSync(path.join(store, 'DOWN'), ''); assert.equal(await boot(), 1); fs.rmSync(path.join(store, 'DOWN'));
  assert.equal(await boot({ BACKUP_KEY: 'z'.repeat(40) }), 1);
  assert.equal(await boot({ BLOB_READ_WRITE_TOKEN: '' }), 1);
  assert.ok(fs.readFileSync(file).equals(before));
});
