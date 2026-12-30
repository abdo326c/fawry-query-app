// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { describe, test, expect, beforeAll, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';

vi.mock('../supabase.js', () => ({ supabase: {} }));

const { setDbClient } = await import('../api/_lib/db.js');
const { hashPassword } = await import('../api/_lib/auth.js');
const authHandler = (await import('../api/auth.js')).default;
const rpcHandler = (await import('../api/rpc.js')).default;

const {
  buildCsvContent,
  downloadExportFile,
  excelColLetter,
  formatRowsForTemplate,
  getBuiltInTemplates,
  getRequiredSelectCols
} = await import('../export-templates.js');

function createMockRes() {
  let body = '';
  const headers = {};
  return {
    statusCode: 200,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(chunk) { body = chunk || ''; },
    json() { return JSON.parse(body || '{}'); },
    headers
  };
}

async function callApi(handler, body, token = null, ip = '10.20.0.1') {
  const headers = { 'x-forwarded-for': ip };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = createMockRes();
  await handler({ method: 'POST', headers, body }, res);
  return { status: res.statusCode, body: res.json() };
}

describe('Export Templates pure helpers', () => {
  test('excelColLetter handles single and multi-letter columns', () => {
    expect(excelColLetter(0)).toBe('A');
    expect(excelColLetter(1)).toBe('B');
    expect(excelColLetter(25)).toBe('Z');
    expect(excelColLetter(26)).toBe('AA');
    expect(excelColLetter(27)).toBe('AB');
  });

  test('getRequiredSelectCols requests only SQL columns needed for the template', () => {
    const cols = getRequiredSelectCols('transactions', ['reference_number', 'item_price', 'bank']);
    expect(cols.split(',').map(s => s.trim()).sort()).toEqual([
      'bank', 'id', 'item_price', 'payment_date', 'reference_number'
    ]);

    const withLevel = getRequiredSelectCols('transactions', ['student_level']);
    expect(withLevel.split(',').map(s => s.trim())).toContain('student_id');
    expect(withLevel.split(',').map(s => s.trim())).toContain('student_level');
  });

  test('formatRowsForTemplate respects exact column order, omits unchecked columns, and sanitizes formulas', () => {
    const { headers, rows } = formatRowsForTemplate(
      'transactions',
      ['bank', 'item_price', 'item_name'],
      [{
        reference_number: '999',
        bank: 'NUADIB64',
        item_price: 1500,
        item_name: '=SUM(A1:A5)',
        customer_email: 'secret@nu.edu.eg'
      }]
    );
    expect(headers).toEqual(['Bank', 'Item Price', 'Item Name']);
    expect(Object.keys(rows[0])).toEqual(['Bank', 'Item Price', 'Item Name']);
    expect(rows[0]['Item Name']).toBe("'=SUM(A1:A5)");
    expect(rows[0]['Customer Email']).toBeUndefined();
  });

  test('buildCsvContent adds UTF-8 BOM, quotes commas/quotes, and neutralizes formulas', () => {
    const csv = buildCsvContent(
      ['Student ID', 'Item Name'],
      [{ 'Student ID': '241000001', 'Item Name': '=EVIL, "test"' }]
    );
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('Student ID,Item Name');
    expect(csv).toContain('241000001,"\'=EVIL, ""test"""');
  });

  test('downloadExportFile writes Excel date serials at the reordered column position', async () => {
    const capturedSheets = [];
    const origXlsx = globalThis.XLSX;
    globalThis.XLSX = {
      utils: {
        json_to_sheet: (rows, opts) => ({ _rows: rows, _header: opts?.header }),
        book_new: () => ({ SheetNames: [], Sheets: {} }),
        book_append_sheet: (wb, ws, name) => {
          wb.SheetNames.push(name);
          wb.Sheets[name] = ws;
          capturedSheets.push(ws);
        }
      },
      write: () => new Uint8Array([80, 75, 3, 4]),
      writeFile: () => {}
    };
    const origDoc = globalThis.document;
    globalThis.document = {
      createElement: () => ({ click() {}, set href(v) { this._href = v; }, set download(v) { this._dl = v; } })
    };
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = () => 'blob:test';
    URL.revokeObjectURL = () => {};

    try {
      const res = await downloadExportFile({
        scope: 'transactions',
        template: {
          format: 'xlsx',
          columns: ['reference_number', 'item_price', 'payment_date'] // payment_date is column C!
        },
        rowRecords: [{ reference_number: 'R1', item_price: 500, payment_date: '2026-10-15' }],
        rawDateGetter: () => '2026-10-15'
      });
      expect(res).toEqual({ format: 'xlsx', count: 1, columnCount: 3 });
      expect(capturedSheets).toHaveLength(1);
      expect(capturedSheets[0].C2).toMatchObject({ t: 'n', z: 'yyyy-mm-dd' });
      expect(capturedSheets[0].B2).toBeUndefined();
    } finally {
      globalThis.XLSX = origXlsx;
      globalThis.document = origDoc;
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  test('built-in templates exist for all 7 export scopes', () => {
    for (const scope of ['transactions', 'foreign_transactions', 'students', 'automatch', 'mappings', 'fixes', 'payment_links']) {
      expect(getBuiltInTemplates(scope).length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe('Export Templates RPCs (Turso DB)', () => {
  let db;
  let adminToken;
  let viewerToken;
  let viewer2Token;

  beforeAll(async () => {
    db = createClient({ url: ':memory:' });
    setDbClient(db);
    const schemaPath = path.resolve(import.meta.dirname, '..', 'turso', 'schema.sql');
    await db.executeMultiple(fs.readFileSync(schemaPath, 'utf8'));

    await db.execute({
      sql: 'INSERT INTO app_users (id, email, password_hash) VALUES (?, ?, ?)',
      args: [crypto.randomUUID(), 'ammahmoud@nu.edu.eg', hashPassword('AdminPass123!')]
    });
    adminToken = (await callApi(authHandler, {
      action: 'login', email: 'ammahmoud@nu.edu.eg', password: 'AdminPass123!'
    }, null, '10.20.0.10')).body.session.access_token;

    await callApi(authHandler, {
      action: 'admin_create_user', email: 'v1@nu.edu.eg', password: 'Viewer1Pass!', role: 'viewer'
    }, adminToken, '10.20.0.11');
    await callApi(authHandler, {
      action: 'admin_create_user', email: 'v2@nu.edu.eg', password: 'Viewer2Pass!', role: 'viewer'
    }, adminToken, '10.20.0.12');

    viewerToken = (await callApi(authHandler, {
      action: 'login', email: 'v1@nu.edu.eg', password: 'Viewer1Pass!'
    }, null, '10.20.0.13')).body.session.access_token;
    viewer2Token = (await callApi(authHandler, {
      action: 'login', email: 'v2@nu.edu.eg', password: 'Viewer2Pass!'
    }, null, '10.20.0.14')).body.session.access_token;
  });

  beforeEach(async () => {
    await db.execute('DELETE FROM export_template_defaults');
    await db.execute('DELETE FROM export_templates');
  });

  test('viewer can save, update, set default (including built-in), and delete their own template', async () => {
    const saveRes = await callApi(rpcHandler, {
      fn: 'save_export_template',
      args: {
        p_scope: 'transactions',
        p_name: 'My Compact Sheet',
        p_format: 'csv',
        p_columns: ['reference_number', 'student_id', 'item_price'],
        p_set_as_default: true
      }
    }, viewerToken);
    expect(saveRes.status).toBe(200);
    const tpl = saveRes.body.data.template;
    expect(tpl.is_owner).toBe(true);
    expect(tpl.can_edit).toBe(true);
    expect(tpl.is_shared).toBe(false);
    expect(tpl.format).toBe('csv');

    const list1 = await callApi(rpcHandler, { fn: 'list_export_templates', args: {} }, viewerToken);
    expect(list1.status).toBe(200);
    expect(list1.body.data.templates).toHaveLength(1);
    expect(list1.body.data.defaults.transactions).toBe(tpl.id);

    // Other viewer cannot see, edit, or delete it
    const listOther = await callApi(rpcHandler, { fn: 'list_export_templates', args: {} }, viewer2Token);
    expect(listOther.body.data.templates).toHaveLength(0);
    const editOther = await callApi(rpcHandler, {
      fn: 'save_export_template',
      args: { p_id: tpl.id, p_scope: 'transactions', p_name: 'Hijack', p_format: 'xlsx', p_columns: ['bank'] }
    }, viewer2Token);
    expect(editOther.status).toBe(403);
    const delOther = await callApi(rpcHandler, { fn: 'delete_export_template', args: { p_id: tpl.id } }, viewer2Token);
    expect(delOther.status).toBe(403);

    // Viewer can switch default to a built-in template
    const defRes = await callApi(rpcHandler, {
      fn: 'set_default_export_template',
      args: { p_scope: 'transactions', p_template_id: 'builtin:transactions:compact' }
    }, viewerToken);
    expect(defRes.status).toBe(200);
    expect(defRes.body.data.template_id).toBe('builtin:transactions:compact');

    // Viewer can delete own template
    const delRes = await callApi(rpcHandler, { fn: 'delete_export_template', args: { p_id: tpl.id } }, viewerToken);
    expect(delRes.status).toBe(200);
  });

  test('only admins can share templates; deleting a shared template clears defaults pointing to it', async () => {
    const denied = await callApi(rpcHandler, {
      fn: 'save_export_template',
      args: {
        p_scope: 'students',
        p_name: 'Attempted Shared',
        p_format: 'xlsx',
        p_columns: ['student_id', 'full_name'],
        p_is_shared: true
      }
    }, viewerToken);
    expect(denied.status).toBe(403);

    const sharedSave = await callApi(rpcHandler, {
      fn: 'save_export_template',
      args: {
        p_scope: 'students',
        p_name: 'Team Roster',
        p_format: 'xlsx',
        p_columns: ['student_id', 'full_name', 'college'],
        p_is_shared: true
      }
    }, adminToken);
    expect(sharedSave.status).toBe(200);
    const sharedId = sharedSave.body.data.template.id;

    // Viewer sees the shared template with can_edit: false, can set it as their own default
    const vList = await callApi(rpcHandler, { fn: 'list_export_templates', args: { p_scope: 'students' } }, viewerToken);
    expect(vList.body.data.templates).toHaveLength(1);
    expect(vList.body.data.templates[0].can_edit).toBe(false);

    const vDef = await callApi(rpcHandler, {
      fn: 'set_default_export_template',
      args: { p_scope: 'students', p_template_id: sharedId }
    }, viewerToken);
    expect(vDef.status).toBe(200);

    // Viewer cannot delete shared template
    const vDel = await callApi(rpcHandler, { fn: 'delete_export_template', args: { p_id: sharedId } }, viewerToken);
    expect(vDel.status).toBe(403);

    // Admin deletes shared template -> viewer's default is cleared automatically
    const aDel = await callApi(rpcHandler, { fn: 'delete_export_template', args: { p_id: sharedId } }, adminToken);
    expect(aDel.status).toBe(200);

    const vListAfter = await callApi(rpcHandler, { fn: 'list_export_templates', args: { p_scope: 'students' } }, viewerToken);
    expect(vListAfter.body.data.templates).toHaveLength(0);
    expect(vListAfter.body.data.defaults.students).toBeUndefined();
  });
});
