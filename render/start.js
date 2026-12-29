'use strict';
/*
 * Family Monitor on Render's free plan. Render wipes the disk on every restart, so an encrypted copy
 * of the data is kept in the parent's own private Vercel Blob store and restored at start.
 *
 * Environment: BLOB_READ_WRITE_TOKEN (from the Vercel Blob store), BACKUP_KEY (random, 32+ characters)
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const blob = require('@vercel/blob');

const { BLOB_READ_WRITE_TOKEN: token, BACKUP_KEY: secret = '' } = process.env;
const DATA = process.env.DATA_DIR ||= path.join(os.tmpdir(), 'family-monitor');
const DB = path.join(DATA, 'monitor.db'), SHOTS = path.join(DATA, 'screenshots');
const BACKUP_MS = Number(process.env.BACKUP_MS || 30 * 60000); // keeps uploads within Vercel's free monthly allowance
const CHECK_MS = Number(process.env.CHECK_MS || 10000);
const DB_NAME = 'family-monitor/history.bin';
const shotName = (id) => `family-monitor/screenshots/${id}.bin`;

if (!token || secret.length < 32) {
  console.error('Set BLOB_READ_WRITE_TOKEN and BACKUP_KEY first. Not starting, because history would be lost.');
  process.exit(1);
}
const key = crypto.createHash('sha256').update(secret).digest();
function lock(name, data) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(name));
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
function unlock(name, b) {
  const d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
  d.setAAD(Buffer.from(name)); d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
const upload = (name, data) => blob.put(name, lock(name, data), {
  access: 'private', token, addRandomSuffix: false, allowOverwrite: true, contentType: 'application/octet-stream',
});
async function download(name) {
  const r = await blob.get(name, { access: 'private', token, useCache: false });
  if (!r) return null; // not there. Any other problem throws.
  return unlock(name, Buffer.from(await new Response(r.stream).arrayBuffer()));
}

async function restore() {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 });
  const packed = await download(DB_NAME);
  if (!packed) return console.log('No saved history yet. Starting fresh.');
  fs.writeFileSync(DB, zlib.gunzipSync(packed), { mode: 0o600 });
  const db = new DatabaseSync(DB);
  const ids = db.prepare('SELECT id FROM screenshots').all().map((r) => r.id);
  db.close();
  for (const id of ids) {
    const b = await download(shotName(id)).catch((e) => console.error('A screenshot could not be restored:', e.message));
    if (b) fs.writeFileSync(path.join(SHOTS, id + '.jpg'), b, { mode: 0o600 });
  }
  console.log('History restored.');
}

async function main() {
  // If restoring fails, stop. Starting empty would replace the good copy with an empty one.
  await restore();
  const { db, hooks } = require('../server/server.js');

  let queue = Promise.resolve();
  const later = (what, fn) => (queue = queue.then(fn).catch((e) => console.error(what, e.message)));
  const important = () => JSON.stringify([db.prepare('SELECT count(*) c FROM users').get(), db.prepare('SELECT token_hash FROM device LIMIT 1').get()]);
  let known = important(), last = Date.now();
  const backup = () => {
    last = Date.now(); known = important();
    return later('Backup failed, will retry:', async () => {
      const tmp = path.join(DATA, 'copy.db');
      fs.rmSync(tmp, { force: true });
      db.exec(`VACUUM INTO '${tmp.replaceAll("'", "''")}'`);
      const packed = zlib.gzipSync(fs.readFileSync(tmp));
      fs.rmSync(tmp, { force: true });
      try { await upload(DB_NAME, packed); } catch (e) { last = Date.now() - BACKUP_MS + 5 * 60000; throw e; }
    });
  };
  hooks.saved = (id, jpeg) => later('Screenshot backup failed:', () => upload(shotName(id), jpeg));
  hooks.removed = (id) => later('Screenshot removal failed:', () => blob.del(shotName(id), { token }));
  hooks.beforeQuit = () => Promise.race([backup(), new Promise((r) => setTimeout(r, 25000))]);
  // A new login or a newly paired phone is saved at once; everything else on the timer.
  setInterval(() => { if (Date.now() - last >= BACKUP_MS || important() !== known) backup(); }, CHECK_MS);
}
main().catch((e) => { console.error('Could not restore the saved history, so not starting:', e.message); process.exit(1); });
