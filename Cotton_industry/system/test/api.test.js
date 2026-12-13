import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth.js';
import { loadConfig } from '../src/config.js';

let app;
let base;
const PASSWORD = 'correct-horse-battery';

/** Minimal client with a cookie jar. */
class Client {
  cookie = '';

  async request(method, path, body, headers = {}) {
    const init = { method, headers: { ...headers }, redirect: 'manual' };
    if (this.cookie) init.headers.cookie = this.cookie;
    if (body !== undefined) {
      init.headers['content-type'] ??= 'application/json';
      init.body = JSON.stringify(body);
    } else if (method !== 'GET') {
      init.headers['content-type'] ??= 'application/json';
      init.body = '{}';
    }
    const res = await fetch(base + path, init);
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const pair = c.split(';')[0];
      this.cookie = pair.endsWith('=') ? '' : pair;
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, text, headers: res.headers };
  }

  get(path, headers) {
    return this.request('GET', path, undefined, headers);
  }

  post(path, body, headers) {
    return this.request('POST', path, body, headers);
  }

  put(path, body) {
    return this.request('PUT', path, body);
  }

  delete(path) {
    return this.request('DELETE', path);
  }

  async login(username, password = PASSWORD) {
    const res = await this.post('/api/login', { username, password });
    assert.equal(res.status, 200, `login as ${username} failed: ${res.text}`);
    return this;
  }
}

async function addUser(username, role) {
  const hash = await hashPassword(PASSWORD);
  app.db
    .prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)')
    .run(username, `${username} person`, hash, role);
}

const as = (username) => new Client().login(username);

/** Raw request so the path is sent exactly as written (fetch would normalise "..").*/
function rawGet(path) {
  return new Promise((resolve, reject) => {
    const { port } = app.server.address();
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      })
      .on('error', reject);
  });
}

before(async () => {
  app = createApp(loadConfig({ dbPath: ':memory:' }));
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  await addUser('boss', 'admin');
  await addUser('sam', 'staff');
  await addUser('vera', 'viewer');
});

after(() => app.close());

describe('authentication', () => {
  it('rejects anonymous access to internal data', async () => {
    const c = new Client();
    for (const path of ['/api/items', '/api/cookbook', '/api/dashboard', '/api/movements', '/api/users', '/api/export/items.csv']) {
      assert.equal((await c.get(path)).status, 401, path);
    }
  });

  it('signs in, reports the user, and signs out', async () => {
    const c = await as('sam');
    const me = await c.get('/api/me');
    assert.equal(me.json.user.role, 'staff');
    assert.equal(me.json.user.password_hash, undefined);
    await c.post('/api/logout', {});
    assert.equal((await c.get('/api/me')).status, 401);
  });

  it('gives the same error for a wrong password and an unknown user', async () => {
    const c = new Client();
    const wrong = await c.post('/api/login', { username: 'sam', password: 'nope-nope-nope' });
    const unknown = await c.post('/api/login', { username: 'ghost', password: 'nope-nope-nope' });
    assert.equal(wrong.status, 401);
    assert.equal(unknown.status, 401);
    assert.equal(wrong.json.error, unknown.json.error);
  });

  it('sets a hardened session cookie', async () => {
    const res = await new Client().post('/api/login', { username: 'sam', password: PASSWORD });
    const cookie = res.headers.getSetCookie()[0];
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
  });

  it('locks out repeated failed sign-ins, even with the right password', async () => {
    await addUser('locky', 'viewer');
    const c = new Client();
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await c.post('/api/login', { username: 'locky', password: 'wrong-password-1' })).status, 401);
    }
    const blocked = await c.post('/api/login', { username: 'locky', password: PASSWORD });
    assert.equal(blocked.status, 429);
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  });

  it('signs out a deactivated user immediately', async () => {
    await addUser('temp', 'staff');
    const c = await as('temp');
    assert.equal((await c.get('/api/me')).status, 200);
    app.db.prepare("UPDATE users SET active = 0 WHERE username = 'temp'").run();
    assert.equal((await c.get('/api/me')).status, 401);
  });
});

describe('request safety', () => {
  it('rejects cross-site and non-JSON writes', async () => {
    const c = await as('sam');
    const evil = await c.post('/api/items', {}, { origin: 'http://evil.example' });
    assert.equal(evil.status, 403);
    const form = await c.request('POST', '/api/items', undefined, { 'content-type': 'text/plain' });
    assert.equal(form.status, 415);
    const siteHeader = await c.post('/api/items', {}, { 'sec-fetch-site': 'cross-site' });
    assert.equal(siteHeader.status, 403);
  });

  it('sends security headers', async () => {
    const res = await new Client().get('/index.html');
    assert.match(res.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
  });

  it('rejects oversized bodies', async () => {
    const c = await as('sam');
    const res = await c.post('/api/cookbook', { title: 'x', body: 'a'.repeat(400 * 1024) });
    assert.equal(res.status, 413);
  });
});

describe('static files', () => {
  it('serves the public site and the staff app', async () => {
    const c = new Client();
    for (const path of ['/', '/index.html', '/cookbook.html', '/css/styles.css', '/js/main.js', '/app/', '/app/app.js']) {
      assert.equal((await c.get(path)).status, 200, path);
    }
  });

  it('never serves server code, the database or traversal paths', async () => {
    for (const path of [
      '/system/src/app.js',
      '/system/data/cotton.db',
      '/system/package.json',
      '/system/node_modules/zod/package.json',
      '/node_modules/zod/package.json',
      '/system/package-lock.json',
      '/src/app.js',
      '/data/cotton.db',
      '/app/../src/app.js',
      '/app/%2e%2e/src/app.js',
      '/app/..%2fsrc/app.js',
      '/css/..%2f..%2fsystem%2fsrc%2fapp.js',
      '/%2e%2e/system/package.json',
      '/js/..\\..\\system\\package.json',
      '/.git/config',
      '/app/.env',
    ]) {
      assert.equal(await rawGet(path), 404, path);
    }
  });
});

describe('roles', () => {
  it('lets viewers read but not write', async () => {
    const c = await as('vera');
    assert.equal((await c.get('/api/items')).status, 200);
    assert.equal((await c.post('/api/items', { sku: 'X-1', name: 'x', category: 'Yarn', unit: 'kg' })).status, 403);
    assert.equal((await c.post('/api/cookbook', { title: 't', category: 'Other' })).status, 403);
    assert.equal((await c.get('/api/users')).status, 403);
    assert.equal((await c.get('/api/audit')).status, 403);
  });

  it('keeps user management admin-only', async () => {
    const staff = await as('sam');
    assert.equal((await staff.post('/api/users', { username: 'newbie', display_name: 'N', role: 'viewer', password: PASSWORD })).status, 403);
    const admin = await as('boss');
    const created = await admin.post('/api/users', { username: 'newbie', display_name: 'New Person', role: 'viewer', password: PASSWORD });
    assert.equal(created.status, 201);
    assert.equal((await admin.post('/api/users', { username: 'NEWBIE', display_name: 'Dup', role: 'viewer', password: PASSWORD })).status, 409);
    assert.equal((await admin.post('/api/users', { username: 'weak', display_name: 'W', role: 'viewer', password: 'short' })).status, 422);
    await as('newbie');
  });

  it('refuses to demote or disable the last admin', async () => {
    const admin = await as('boss');
    const { users } = (await admin.get('/api/users')).json;
    const boss = users.find((u) => u.username === 'boss');
    const demote = await admin.put(`/api/users/${boss.id}`, { display_name: 'boss', role: 'staff', active: true });
    assert.equal(demote.status, 409);
    const disable = await admin.put(`/api/users/${boss.id}`, { display_name: 'boss', role: 'admin', active: false });
    assert.equal(disable.status, 409);
  });

  it('signs a user out when an admin resets their password', async () => {
    await addUser('rita', 'staff');
    const rita = await as('rita');
    const admin = await as('boss');
    const { users } = (await admin.get('/api/users')).json;
    const id = users.find((u) => u.username === 'rita').id;
    const res = await admin.put(`/api/users/${id}`, { display_name: 'Rita', role: 'staff', active: true, password: 'a-brand-new-password' });
    assert.equal(res.status, 200);
    assert.equal((await rita.get('/api/me')).status, 401);
    const fresh = new Client();
    assert.equal((await fresh.post('/api/login', { username: 'rita', password: 'a-brand-new-password' })).status, 200);
  });
});

describe('inventory', () => {
  const item = { sku: 'T-LINT', name: 'Test lint', category: 'Raw cotton', unit: 'bale', location: 'A1', reorder_level: 10, unit_cost: 100, opening_quantity: 50 };
  let c;
  let id;

  before(async () => {
    c = await as('sam');
    const res = await c.post('/api/items', item);
    assert.equal(res.status, 201, res.text);
    id = res.json.item.id;
  });

  it('creates an item with an opening balance recorded in the ledger', async () => {
    const detail = (await c.get(`/api/items/${id}`)).json;
    assert.equal(detail.item.quantity, 50);
    assert.equal(detail.movements.length, 1);
    assert.equal(detail.movements[0].note, 'Opening balance');
  });

  it('rejects duplicate SKUs (case-insensitive) and invalid input', async () => {
    const dup = await c.post('/api/items', { ...item, sku: 't-lint' });
    assert.equal(dup.status, 409);
    assert.ok(dup.json.fields.sku);
    const bad = await c.post('/api/items', { sku: 'bad sku!', name: '', category: 'Nope', unit: 'kg', reorder_level: -1 });
    assert.equal(bad.status, 422);
    assert.ok(bad.json.fields.sku && bad.json.fields.name && bad.json.fields.category && bad.json.fields.reorder_level);
  });

  it('applies receipts and issues and keeps the ledger consistent', async () => {
    assert.equal((await c.post(`/api/items/${id}/movements`, { type: 'receipt', quantity: 25.5, lot: 'L1' })).json.item.quantity, 75.5);
    assert.equal((await c.post(`/api/items/${id}/movements`, { type: 'issue', quantity: 15.5, reference: 'SO-1' })).json.item.quantity, 60);
    const sum = app.db.prepare('SELECT SUM(quantity_change) AS s FROM movements WHERE item_id = ?').get(id).s;
    assert.equal(sum, 60);
  });

  it('refuses to issue more than is on hand and leaves stock unchanged', async () => {
    const res = await c.post(`/api/items/${id}/movements`, { type: 'issue', quantity: 1000 });
    assert.equal(res.status, 409);
    assert.equal((await c.get(`/api/items/${id}`)).json.item.quantity, 60);
  });

  it('rejects zero, negative, tiny and non-numeric quantities', async () => {
    for (const quantity of [0, -5, 0.0001, 'abc', null]) {
      const res = await c.post(`/api/items/${id}/movements`, { type: 'receipt', quantity });
      assert.equal(res.status, 422, String(quantity));
    }
    assert.equal((await c.get(`/api/items/${id}`)).json.item.quantity, 60);
  });

  it('handles stock-take adjustments, which need a reason', async () => {
    assert.equal((await c.post(`/api/items/${id}/movements`, { type: 'adjustment', counted: 58 })).status, 422);
    const ok = await c.post(`/api/items/${id}/movements`, { type: 'adjustment', counted: 58, note: 'Recount found 2 short' });
    assert.equal(ok.json.item.quantity, 58);
    const same = await c.post(`/api/items/${id}/movements`, { type: 'adjustment', counted: 58, note: 'again' });
    assert.equal(same.status, 422);
  });

  it('reports low and out-of-stock status', async () => {
    await c.post(`/api/items/${id}/movements`, { type: 'issue', quantity: 50 });
    assert.equal((await c.get(`/api/items/${id}`)).json.item.stock_status, 'low');
    await c.post(`/api/items/${id}/movements`, { type: 'issue', quantity: 8 });
    assert.equal((await c.get(`/api/items/${id}`)).json.item.stock_status, 'out');
    const low = (await c.get('/api/items?low=1')).json.items;
    assert.ok(low.some((i) => i.id === id));
    const dash = (await c.get('/api/dashboard')).json;
    assert.ok(dash.totals.out_of_stock >= 1);
    assert.ok(dash.attention.some((i) => i.id === id));
  });

  it('blocks stock changes on archived items and lets them be restored', async () => {
    await c.post(`/api/items/${id}/archive`, { archived: true });
    assert.equal((await c.post(`/api/items/${id}/movements`, { type: 'receipt', quantity: 1 })).status, 409);
    assert.ok(!(await c.get('/api/items')).json.items.some((i) => i.id === id));
    assert.ok((await c.get('/api/items?status=archived')).json.items.some((i) => i.id === id));
    await c.post(`/api/items/${id}/archive`, { archived: false });
    assert.equal((await c.post(`/api/items/${id}/movements`, { type: 'receipt', quantity: 1 })).status, 201);
  });

  it('does not let an edit change the quantity', async () => {
    const res = await c.put(`/api/items/${id}`, { ...item, quantity: 99999, name: 'Renamed lint' });
    assert.equal(res.status, 200);
    assert.equal(res.json.item.name, 'Renamed lint');
    assert.equal(res.json.item.quantity, 1);
  });

  it('survives concurrent issues without going negative', async () => {
    const made = await c.post('/api/items', { sku: 'T-RACE', name: 'Race', category: 'Yarn', unit: 'kg', opening_quantity: 10 });
    const rid = made.json.item.id;
    const results = await Promise.all(
      Array.from({ length: 8 }, () => c.post(`/api/items/${rid}/movements`, { type: 'issue', quantity: 3 })),
    );
    const ok = results.filter((r) => r.status === 201).length;
    assert.equal(ok, 3);
    assert.equal((await c.get(`/api/items/${rid}`)).json.item.quantity, 1);
  });

  it('escapes spreadsheet formulas in CSV exports', async () => {
    await c.post('/api/items', { sku: 'T-CSV', name: '=HYPERLINK("http://x")', category: 'Other', unit: 'pcs', opening_quantity: 5 });
    const csv = (await c.get('/api/export/items.csv')).text;
    assert.ok(csv.includes(`"'=HYPERLINK(""http://x"")"`), csv.slice(0, 400));
    await c.post(`/api/items/${(await c.get('/api/items?q=T-CSV')).json.items[0].id}/movements`, { type: 'issue', quantity: 2 });
    const moves = (await c.get('/api/export/movements.csv')).text;
    assert.match(moves, /,-2,/); // negative numbers stay numbers
  });

  it('treats search text as text, not SQL', async () => {
    const res = await c.get(`/api/items?q=${encodeURIComponent("'; DROP TABLE items; --")}`);
    assert.equal(res.status, 200);
    assert.equal(res.json.items.length, 0);
    assert.equal((await c.get('/api/items')).status, 200);
    const wild = await c.get('/api/items?q=%25');
    assert.equal(wild.json.items.length, 0); // "%" is matched literally
  });
});

describe('cookbook public/private boundary', () => {
  const SECRET_BODY = 'SECRET-BODY-supplier-price-4.20';
  const SECRET_NOTE = 'SECRET-NOTE-margin-30pct';
  let staff;
  let admin;
  let id;

  before(async () => {
    staff = await as('sam');
    admin = await as('boss');
    const res = await staff.post('/api/cookbook', {
      title: 'Boundary test recipe',
      category: 'Blend recipe',
      summary: 'A summary',
      body: SECRET_BODY,
      internal_notes: SECRET_NOTE,
      tags: 'one, Two ,one',
    });
    assert.equal(res.status, 201, res.text);
    id = res.json.entry.id;
  });

  it('defaults to private and hides private entries from the public API', async () => {
    const anon = new Client();
    const entry = (await staff.get(`/api/cookbook/${id}`)).json.entry;
    assert.equal(entry.visibility, 'private');
    assert.deepEqual(entry.tags, ['one', 'two']);
    const list = await anon.get('/api/public/cookbook');
    assert.equal(list.status, 200);
    assert.ok(!list.text.includes('Boundary test recipe'));
    assert.ok(!list.text.includes(SECRET_BODY));
    const detail = await anon.get(`/api/public/cookbook/${id}`);
    assert.equal(detail.status, 404);
  });

  it('does not let staff publish or edit public entries', async () => {
    const publish = await staff.put(`/api/cookbook/${id}`, { title: 'Boundary test recipe', category: 'Blend recipe', summary: 'A summary', body: SECRET_BODY, visibility: 'public' });
    assert.equal(publish.status, 403);
    const create = await staff.post('/api/cookbook', { title: 'Sneaky', category: 'Other', summary: 's', visibility: 'public' });
    assert.equal(create.status, 403);
    assert.equal((await new Client().get(`/api/public/cookbook/${id}`)).status, 404);
  });

  it('requires a summary before publishing', async () => {
    const res = await admin.put(`/api/cookbook/${id}`, { title: 'Boundary test recipe', category: 'Blend recipe', summary: '', body: 'x', visibility: 'public' });
    assert.equal(res.status, 422);
    assert.ok(res.json.fields.summary);
  });

  it('publishes only the public fields, never internal notes or private metadata', async () => {
    const res = await admin.put(`/api/cookbook/${id}`, {
      title: 'Boundary test recipe',
      category: 'Blend recipe',
      summary: 'A summary',
      body: 'Public text only',
      internal_notes: SECRET_NOTE,
      tags: 'one',
      visibility: 'public',
    });
    assert.equal(res.status, 200, res.text);
    const anon = new Client();
    const list = await anon.get('/api/public/cookbook');
    const detail = await anon.get(`/api/public/cookbook/${id}`);
    assert.equal(detail.status, 200);
    for (const out of [list, detail]) {
      assert.ok(!out.text.includes(SECRET_NOTE), 'internal notes leaked');
      assert.ok(!out.text.includes('internal_notes'));
      assert.ok(!out.text.includes('visibility'));
      assert.ok(!out.text.includes('created_by'));
      assert.ok(!out.text.includes('updated_by'));
    }
    assert.deepEqual(Object.keys(detail.json.entry).sort(), ['body', 'category', 'id', 'summary', 'tags', 'title', 'updated_at']);
    assert.equal(detail.json.entry.body, 'Public text only');
  });

  it('stops editing by staff while public, and hides the entry again when unpublished', async () => {
    const edit = await staff.put(`/api/cookbook/${id}`, { title: 'Defaced', category: 'Other', summary: 's', visibility: 'public' });
    assert.equal(edit.status, 403);
    const unpublish = await admin.put(`/api/cookbook/${id}`, { title: 'Boundary test recipe', category: 'Blend recipe', summary: 'A summary', body: 'x', visibility: 'private' });
    assert.equal(unpublish.status, 200);
    assert.equal((await new Client().get(`/api/public/cookbook/${id}`)).status, 404);
    assert.ok(!(await new Client().get('/api/public/cookbook')).text.includes('Boundary test recipe'));
  });

  it('lets only admins delete, and records visibility changes in the activity log', async () => {
    assert.equal((await staff.delete(`/api/cookbook/${id}`)).status, 403);
    assert.equal((await admin.delete(`/api/cookbook/${id}`)).status, 200);
    assert.equal((await admin.get(`/api/cookbook/${id}`)).status, 404);
    const actions = (await admin.get('/api/audit')).json.entries.map((e) => e.action);
    for (const a of ['cookbook.publish', 'cookbook.unpublish', 'cookbook.delete']) assert.ok(actions.includes(a), a);
  });

  it('uses 404 for malformed public ids', async () => {
    const anon = new Client();
    for (const bad of ['abc', '1;DROP', '-1', '99999999999999999999', '1.5']) {
      assert.equal((await anon.get(`/api/public/cookbook/${encodeURIComponent(bad)}`)).status, 404, bad);
    }
  });
});
