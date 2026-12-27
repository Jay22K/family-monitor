/*
 * Puts Family Monitor on your own free Cloudflare account.
 *   node deploy.mjs                  first time, or to update
 *   node deploy.mjs reset-password   also makes a new setup code, which removes the old login
 */
import { spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const file = join(here, 'setup-code.txt');
const run = (cmd, input) => {
  const r = spawnSync(cmd, { cwd: here, shell: true, input, stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'] });
  if (r.status !== 0) { console.error(`\nThis step failed: ${cmd}\nFix the problem shown above and run this again.`); process.exit(1); }
};
const quiet = (cmd) => spawnSync(cmd, { cwd: here, shell: true, encoding: 'utf8' });

if (!existsSync(join(here, 'node_modules', 'wrangler'))) { console.log('Getting the Cloudflare tool…'); run('npm install --no-fund --no-audit'); }
if (/not authenticated/i.test(quiet('npx wrangler whoami').stdout + '')) { console.log('Your browser will open. Sign in to Cloudflare, or create a free account, and press Allow.'); run('npx wrangler login'); }

const fresh = !existsSync(file) || process.argv[2] === 'reset-password';
if (fresh) {
  const abc = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  writeFileSync(file, Array.from({ length: 12 }, () => abc[randomInt(abc.length)]).join(''), { mode: 0o600 });
}
const code = readFileSync(file, 'utf8').trim();
run('npx wrangler deploy');
run('npx wrangler secret put SETUP_CODE', code); // harmless to repeat: the same code changes nothing
console.log(`\nDone. Open the https://…workers.dev address shown above.${fresh ? `\nYour setup code is: ${code}` : ''}\n`);
