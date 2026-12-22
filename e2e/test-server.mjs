// Serves the built app (dist/) with the real api/ functions on a new, empty local database, for the
// full-workflow browser test. All data is made up. The database address is always set here, whatever
// the environment says, so this can never reach the live database.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { TEST_USER } from './test-data.mjs';

const port = Number(process.env.E2E_API_PORT || 4174);
const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'dist');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fawry-e2e-'));

process.env.TURSO_DATABASE_URL = pathToFileURL(path.join(dir, 'e2e.db')).href;
process.env.JWT_SECRET = crypto.randomBytes(32).toString('hex');
for (const name of ['TURSO_AUTH_TOKEN', 'AR_ORIGIN_SECRET', 'SSO_HANDOFF_SECRET', 'RESEND_API_KEY', 'SMTP_USER', 'SMTP_PASS', 'VERCEL']) delete process.env[name];

const { getDb } = await import('../api/_lib/db.js');
const { hashPassword } = await import('../api/_lib/auth.js');
const db = getDb();
await db.executeMultiple(fs.readFileSync(path.join(root, 'turso', 'schema.sql'), 'utf8'));
await db.batch([
  { sql: "INSERT INTO app_users (id, email, password_hash) VALUES ('e2e-admin', ?, ?)", args: [TEST_USER.email, hashPassword(TEST_USER.password)] },
  { sql: "INSERT INTO user_roles (email, role, payments_role, ar_role, is_active) VALUES (?, 'admin', 'admin', 'none', 1)", args: [TEST_USER.email] },
  { sql: "INSERT INTO student_master (student_id, full_name, program) VALUES ('231000001', 'Test Student One', 'Undergraduate'), ('231000002', 'Test Student Two', 'Undergraduate')", args: [] }
], 'write');

const handlers = new Map();
for (const file of fs.readdirSync(path.join(root, 'api')).filter(f => f.endsWith('.js'))) {
  // Not Finance A/R: it is another system, and the test must not call out to it.
  if (file.startsWith('ar-')) continue;
  handlers.set(`/api/${path.basename(file, '.js')}`, (await import(pathToFileURL(path.join(root, 'api', file)).href)).default);
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon'
};

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://127.0.0.1');
  if (pathname.startsWith('/api/')) {
    const handler = handlers.get(pathname);
    if (!handler) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ available: false, error: 'Not part of this test.' }));
      return;
    }
    try {
      await handler(req, res);
    } catch (err) {
      console.error(err);
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
    return;
  }
  const file = path.join(dist, pathname === '/' ? 'index.html' : decodeURIComponent(pathname));
  if (!file.startsWith(dist + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
server.listen(port, '127.0.0.1', () => console.log(`Workflow test server on http://127.0.0.1:${port}`));

const stop = () => {
  server.close();
  db.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still open on Windows */ }
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
