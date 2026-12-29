'use strict';
/*
 * Family Monitor on a normal computer. No npm dependencies; needs Node 22.13 or newer.
 *
 *   node server.js                  start
 *   node server.js reset-password   remove the parent login, so a new one can be made
 *
 * Environment: PORT (8080), HOST (0.0.0.0), DATA_DIR (./data),
 *              RETENTION_DAYS (90), SETUP_CODE (random)
 */
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { createApp, HEADERS_FOR_PAGES, isPrivateIp } = require('./core.js');

const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const DATA = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const SHOTS = path.join(DATA, 'screenshots');

fs.mkdirSync(SHOTS, { recursive: true, mode: 0o700 });
fs.chmodSync(DATA, 0o700);
const db = new DatabaseSync(path.join(DATA, 'monitor.db'));
fs.chmodSync(path.join(DATA, 'monitor.db'), 0o600);
db.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON;');
db.transaction = (fn) => {
  db.exec('BEGIN');
  try { fn(); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
};

if (process.argv[2] === 'reset-password') {
  db.exec('DROP TABLE IF EXISTS parent; DROP TABLE IF EXISTS sessions;');
  console.log('Parent login removed. History is untouched. Start the server to get a new setup code.');
  process.exit(0);
}

const shotFile = (id) => path.join(SHOTS, id + '.jpg');
// Set by render/start.js, which keeps a copy of the data elsewhere. Unused on a normal computer.
const hooks = { saved() {}, removed() {}, async beforeQuit() {} };
const shots = {
  save: (id, jpeg) => { fs.writeFileSync(shotFile(id), jpeg, { mode: 0o600 }); hooks.saved(id, jpeg); },
  read: (id) => fs.readFileSync(shotFile(id)),
  remove: (id) => { fs.rmSync(shotFile(id), { force: true }); hooks.removed(id); },
};
const lanAddresses = () => Object.values(os.networkInterfaces()).flat()
  .filter((a) => a.family === 'IPv4' && !a.internal && isPrivateIp(a.address)).map((a) => `http://${a.address}:${PORT}`);

const app = createApp({ db, shots, env: process.env, lanAddresses });

const PAGES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/FamilyMonitor.apk': ['FamilyMonitor.apk', 'application/vnd.android.package-archive'],
  '/leaflet/leaflet.js': ['leaflet/leaflet.js', 'text/javascript; charset=utf-8'],
  '/leaflet/leaflet.css': ['leaflet/leaflet.css', 'text/css; charset=utf-8'],
  '/install.css': ['install.css', 'text/css; charset=utf-8'],
};
const server = http.createServer((req, res) => {
  // A short address that is easy to type on the phone — shows install guide with download link.
  if (req.method === 'GET' && req.url.split('?')[0] === '/app') {
    res.writeHead(200, { ...HEADERS_FOR_PAGES, 'Content-Type': 'text/html; charset=utf-8' });
    return res.end(fs.readFileSync(path.join(__dirname, 'public', 'install.html')));
  }
  const page = req.method === 'GET' && Object.hasOwn(PAGES, req.url.split('?')[0]) && PAGES[req.url.split('?')[0]];
  if (!page) return app.listener(req, res);
  res.writeHead(200, { ...HEADERS_FOR_PAGES, 'Content-Type': page[1] });
  res.end(fs.readFileSync(path.join(__dirname, 'public', page[0])));
});
server.keepAliveTimeout = 75000;
server.listen(PORT, HOST, () => {
  console.log(`Family Monitor is running on port ${PORT}`);
  console.log(`On this computer: http://localhost:${PORT}`);
  for (const a of lanAddresses()) console.log(`On your home network: ${a}`);
  if (app.setupCode()) console.log(`\n  First-time setup code: ${app.setupCode()}\n  Open the dashboard and enter it to create the parent login.\n`);
});
let quitting = false;
const quit = async () => {
  if (quitting) return;
  quitting = true;
  server.close(); server.closeAllConnections();
  await hooks.beforeQuit();
  db.close(); process.exit(0);
};
process.on('SIGTERM', quit);
process.on('SIGINT', quit);
module.exports = { db, hooks };
