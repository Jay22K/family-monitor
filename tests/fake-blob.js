// Stands in for Vercel's storage in tests: same calls, but files in a folder.
const fs = require('node:fs'), path = require('node:path');
const id = require.resolve('../render/node_modules/@vercel/blob');
const f = (n) => path.join(process.env.FAKE_BLOB, encodeURIComponent(n));
const up = () => { if (fs.existsSync(f('DOWN'))) throw new Error('storage is down'); };
require.cache[id] = { id, filename: id, loaded: true, exports: {
  async put(n, b) { up(); fs.writeFileSync(f(n), b); },
  async get(n) { up(); return fs.existsSync(f(n)) ? { stream: new Response(fs.readFileSync(f(n))).body } : null; },
  async del(n) { fs.rmSync(f(n), { force: true }); },
} };
