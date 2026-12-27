/*
 * Family Monitor on Cloudflare. One Durable Object holds the database and all live state;
 * server/core.js is the same application code that runs on a normal computer.
 */
import { DurableObject } from 'cloudflare:workers';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import core from '../server/core.js';

const PART = 1024 * 1024; // screenshots are stored in pieces, because a database row has a size limit

export class Monitor extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    const sql = ctx.storage.sql;
    const db = {
      exec: (s) => { sql.exec(s); },
      prepare: (s) => ({
        get: (...a) => sql.exec(s, ...a).toArray()[0],
        all: (...a) => sql.exec(s, ...a).toArray(),
        run: (...a) => { const c = sql.exec(s, ...a); c.toArray(); return { changes: c.rowsWritten }; },
      }),
      transaction: (fn) => ctx.storage.transactionSync(fn),
    };
    db.exec('CREATE TABLE IF NOT EXISTS shot_parts (id TEXT, part INTEGER, data BLOB, PRIMARY KEY (id, part))');
    const shots = {
      save: (id, b) => ctx.storage.transactionSync(() => {
        for (let i = 0; i * PART < b.length; i++) sql.exec('INSERT INTO shot_parts VALUES (?, ?, ?)', id, i, new Uint8Array(b.subarray(i * PART, (i + 1) * PART)));
      }),
      read: (id) => Buffer.concat(sql.exec('SELECT data FROM shot_parts WHERE id = ? ORDER BY part', id).toArray().map((r) => Buffer.from(r.data))),
      remove: (id) => sql.exec('DELETE FROM shot_parts WHERE id = ?', id),
    };
    if (env.SETUP_CODE) this.applySetupCode(sql, env.SETUP_CODE);
    this.app = core.createApp({ db, shots, env, lanAddresses: () => [] });
  }

  /** A new setup code (from "deploy.mjs reset-password") removes the old login. History stays. */
  applySetupCode(sql, code) {
    const hash = createHash('sha256').update(code).digest('hex');
    sql.exec('CREATE TABLE IF NOT EXISTS setup (hash TEXT)');
    const old = sql.exec('SELECT hash FROM setup').toArray()[0];
    if (old && old.hash === hash) return;
    if (old) sql.exec('DROP TABLE IF EXISTS parent; DROP TABLE IF EXISTS sessions;');
    sql.exec('DELETE FROM setup');
    sql.exec('INSERT INTO setup VALUES (?)', hash);
  }

  fetch(request) {
    return new Promise((resolve) => {
      const url = new URL(request.url);
      const headers = Object.fromEntries(request.headers);
      headers.host ||= url.host;

      const req = new EventEmitter();
      let paused = false;
      Object.assign(req, { method: request.method, url: url.pathname + url.search, headers, socket: { remoteAddress: headers['cf-connecting-ip'] || 'unknown' }, pause() { paused = true; } });
      delete headers['x-forwarded-for'];

      const res = new EventEmitter();
      let out = null;
      const close = () => { if (!res.destroyed) { res.destroyed = true; res.emit('close'); } };
      Object.assign(res, {
        headersSent: false, writableEnded: false, destroyed: false,
        writeHead(status, h) { res.headersSent = true; res.pending = [status, h]; return res; },
        write(chunk) {
          if (res.destroyed) return;
          if (!out) {
            const body = new ReadableStream({ start(c) { out = c; }, cancel: close });
            resolve(new Response(body, { status: res.pending[0], headers: res.pending[1] }));
          }
          out.enqueue(new TextEncoder().encode(chunk));
        },
        end(body) {
          if (res.writableEnded) return;
          res.writableEnded = true;
          if (out) { try { out.close(); } catch { /* the reader has gone */ } }
          else resolve(new Response(body ?? null, { status: res.pending[0], headers: res.pending[1] }));
          close();
        },
        destroy() { if (out) { try { out.error(new Error('closed')); } catch { /* the reader has gone */ } } close(); },
      });

      this.app.listener(req, res);
      this.pump(request, req, () => paused);
    });
  }

  async pump(request, req, isPaused) {
    try {
      if (request.body) for await (const chunk of request.body) { if (isPaused()) return; req.emit('data', Buffer.from(chunk)); }
      req.emit('end');
    } catch (e) { if (req.listenerCount('error')) req.emit('error', e); }
  }
}

export default {
  fetch(request, env) {
    // Created near India; Cloudflare keeps the data there from then on.
    return env.MONITOR.get(env.MONITOR.idFromName('family'), { locationHint: 'apac' }).fetch(request);
  },
};
