// Automatic error reports: personal data is removed, repeats are counted, admins hear once a day.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { setDbClient } from '../api/_lib/db.js';
import { hashPassword } from '../api/_lib/auth.js';
import authHandler from '../api/auth.js';
import errorsHandler from '../api/client-errors.js';
import { CLIENT_ERRORS_SCHEMA_SQL } from '../api/_lib/client-errors.js';
import { cleanErrorReport, scrubErrorText, stackFrames } from '../error-scrub.js';
import { installErrorReporting, reportError, resetErrorReporting } from '../error-reports.js';

const schemaSql = fs.readFileSync(path.resolve('turso/schema.sql'), 'utf8');

describe('scrubbing', () => {
  test('student and staff data is removed, the code clue stays', () => {
    const secrets = ['231000001', 'FJB2600526681048', 'sara@nu.edu.eg', 'سارة', 'Sara Ali Hassan', '01001234567', '1,305.50'];
    const out = scrubErrorText(`Bad row 231000001 FJB2600526681048 for sara@nu.edu.eg سارة علي Sara Ali Hassan tel 01001234567 amount 1,305.50`);
    for (const s of secrets) expect(out).not.toContain(s);
    expect(scrubErrorText("Cannot read properties of undefined (reading 'student_id')")).toBe("Cannot read properties of undefined (reading 'student_id')");
    expect(scrubErrorText('Unexpected token in "Name: Sara"')).toBe('Unexpected token in [text]');
    expect(scrubErrorText('GET https://x.test/api?student=Sara failed')).toBe('GET https://x.test/api failed');
  });
  test('stacks keep only code positions', () => {
    const stack = 'TypeError: secret 231000001\n    at App.save (https://pay.example.test/assets/main-a1.js?v=2:10:5)\n    at async https://pay.example.test/app.js:3:7';
    expect(stackFrames(stack)).toEqual(['App.save assets/main-a1.js:10:5', 'app.js:3:7']);
    expect(cleanErrorReport({ frames: ['Sara Ali 231000001', 'f app.js:1:2'], type: '<b>', view: 'x y' })).toMatchObject({ frames: ['f app.js:1:2'], type: 'b', view: 'xy' });
  });
});

describe('browser side', () => {
  const send = vi.fn();
  let signedIn = true;
  beforeEach(() => {
    resetErrorReporting();
    send.mockReset();
    signedIn = true;
    installErrorReporting({ send, isSignedIn: () => signedIn, getView: () => 'transactions' });
  });
  test('sends each error once, up to 10 per page, only when signed in', () => {
    // Fixed stacks: real ones differ per line, and Windows paths are not read as code positions.
    const boomAt = line => Object.assign(new TypeError('boom'), { stack: `TypeError: boom\n    at save (https://pay.example.test/app.js:${line}:5)` });
    reportError(boomAt(10));
    reportError(boomAt(10));
    expect(send).toHaveBeenCalledTimes(1);
    reportError(boomAt(20)); // same message from another place is another error
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0][0]).toMatchObject({ type: 'TypeError', message: 'boom', view: 'transactions' });
    for (const c of 'abcdefghijklmnop') reportError(new Error(`problem ${c}`));
    expect(send).toHaveBeenCalledTimes(10);
    resetErrorReporting();
    signedIn = false;
    expect(reportError(new Error('x'))).toBe(false);
  });
  test('network drops and browser noise are ignored', () => {
    for (const m of ['Failed to fetch', 'ResizeObserver loop limit exceeded', 'Script error.']) expect(reportError(new Error(m))).toBe(false);
  });
});

describe('api/client-errors', () => {
  let db;
  let token;
  async function call(handler, body, auth) {
    let out = '';
    const res = { statusCode: 200, setHeader() {}, end(c) { out = c || ''; } };
    await handler({ method: 'POST', headers: auth ? { authorization: `Bearer ${auth}` } : {}, body }, res);
    return { status: res.statusCode, body: JSON.parse(out || '{}') };
  }
  beforeAll(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    await db.executeMultiple(schemaSql);
    await db.execute({ sql: "INSERT INTO app_users (id, email, password_hash) VALUES (?, 'v@nu.edu.eg', ?)", args: [crypto.randomUUID(), hashPassword('TestPass123!')] });
    await db.execute("INSERT INTO user_roles (email, role, payments_role, ar_role, is_active) VALUES ('v@nu.edu.eg', 'viewer', 'viewer', 'none', 1)");
    token = (await call(authHandler, { action: 'login', email: 'v@nu.edu.eg', password: 'TestPass123!' })).body.session.access_token;
  });

  test('schema.sql matches', () => {
    const norm = s => s.replace(/\s+/g, ' ');
    expect(norm(schemaSql)).toContain(norm(CLIENT_ERRORS_SCHEMA_SQL));
  });

  test('needs a login, scrubs again, counts repeats and notifies admins once a day', async () => {
    const report = { type: 'TypeError', message: 'bad 231000001', frames: ['save app.js:1:2'], view: 'fixes', user: 'v@nu.edu.eg' };
    expect((await call(errorsHandler, report)).status).toBe(401);
    for (let i = 0; i < 3; i++) expect((await call(errorsHandler, report, token)).body.stored).toBe(true);
    const rows = (await db.execute('SELECT * FROM client_errors')).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ count: 3, message: 'bad [number]' });
    expect(JSON.stringify(rows)).not.toContain('v@nu.edu.eg');
    const notes = (await db.execute("SELECT * FROM notifications WHERE category = 'app-error'")).rows;
    expect(notes).toHaveLength(1);
    expect(notes[0].audience).toBe('admin');
  });
});
