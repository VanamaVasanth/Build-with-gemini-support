import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/app.js';
import { createApiKey } from '../src/apikeys.js';
import { hashPassword } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { MIGRATIONS, openDb } from '../src/db.js';

const SYSTEM_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PASSWORD = 'correct-horse-battery';
const NODE_FLAGS = ['--disable-warning=ExperimentalWarning'];

let app;
let base;
let plainKey;
let costKey;
let revokedKey;

function addItem(db, o) {
  db.prepare(
    `INSERT INTO items (sku, name, category, unit, location, reorder_level, unit_cost, notes, quantity, archived, public_listing)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(o.sku, o.name, o.category, o.unit, o.location ?? '', o.reorder ?? 0, o.cost ?? null, o.notes ?? '', o.qty, o.archived ? 1 : 0, o.listed ? 1 : 0);
}

function seed(db) {
  addItem(db, { sku: 'LIST-IN', name: 'Listed in stock', category: 'Yarn', unit: 'kg', location: 'Shed A', reorder: 10, cost: 50, notes: 'SECRET-NOTE', qty: 100, listed: true });
  addItem(db, { sku: 'LIST-LOW', name: 'Listed low', category: 'Yarn', unit: 'kg', location: 'Shed B', reorder: 10, cost: 20, qty: 5, listed: true });
  addItem(db, { sku: 'LIST-OUT', name: 'Listed out', category: 'Fabric', unit: 'm', location: 'Shed C', reorder: 10, qty: 0, listed: true });
  addItem(db, { sku: 'HIDDEN', name: 'Hidden item', category: 'Raw cotton', unit: 'bale', location: 'Shed D', reorder: 50, cost: 150, notes: 'HIDDEN-NOTE', qty: 500 });
  addItem(db, { sku: 'ARCH', name: 'Archived listed', category: 'Other', unit: 'pcs', qty: 7, archived: true, listed: true });
}

async function connect(key) {
  const opts = key ? { requestInit: { headers: { Authorization: `Bearer ${key}` } } } : {};
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), opts));
  return client;
}

async function withClient(key, fn) {
  const client = await connect(key);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

/** Calls a tool and returns { isError, data, text } whether the server reports the problem as a result or as a protocol error. */
async function call(client, name, args = {}) {
  try {
    const res = await client.callTool({ name, arguments: args });
    const text = res.content?.[0]?.text ?? '';
    let data = res.structuredContent;
    if (!data && !res.isError) data = JSON.parse(text);
    return { isError: !!res.isError, data, text };
  } catch (err) {
    return { isError: true, data: undefined, text: String(err.message) };
  }
}

function rpc(method, params, { headers = {}, id = 1 } = {}) {
  return fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
}

/** Minimal staff-session client for the REST API. */
class Session {
  cookie = '';
  async request(method, p, body) {
    const headers = { cookie: this.cookie };
    const init = { method, headers };
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }
    const res = await fetch(base + p, init);
    for (const c of res.headers.getSetCookie?.() ?? []) this.cookie = c.split(';')[0];
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* not JSON */
    }
    return { status: res.status, json, text };
  }
  get = (p) => this.request('GET', p);
  post = (p, b) => this.request('POST', p, b);
  put = (p, b) => this.request('PUT', p, b);
}

async function signedIn(username) {
  const s = new Session();
  const res = await s.post('/api/login', { username, password: PASSWORD });
  assert.equal(res.status, 200, res.text);
  return s;
}

before(async () => {
  app = createApp(loadConfig({ dbPath: ':memory:' }));
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  seed(app.db);
  const hash = await hashPassword(PASSWORD);
  for (const [username, role] of [['boss', 'admin'], ['sam', 'staff']]) {
    app.db.prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)').run(username, username, hash, role);
  }
  plainKey = createApiKey(app.db, { name: 'Plain app', canSeeCosts: false });
  costKey = createApiKey(app.db, { name: 'Costs app', canSeeCosts: true });
  revokedKey = createApiKey(app.db, { name: 'Old app' });
  app.db.prepare(`UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(revokedKey.id);
});

after(() => app.close());

describe('public access (no key)', () => {
  it('offers only the two catalogue tools and the catalogue resource', () =>
    withClient(null, async (c) => {
      const tools = (await c.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(tools, ['get_catalogue_item', 'get_certificate_file', 'list_certificates', 'search_catalogue']);
      const resources = (await c.listResources()).resources.map((r) => r.uri);
      assert.deepEqual(resources, ['cotton://catalogue']);
    }));

  it('marks every tool read-only', () =>
    withClient(plainKey.key, async (c) => {
      for (const tool of (await c.listTools()).tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, tool.name);
        assert.equal(tool.annotations?.destructiveHint, false, tool.name);
      }
    }));

  it('lists only listed, active items, with only the public fields', () =>
    withClient(null, async (c) => {
      const { data, text } = await call(c, 'search_catalogue', {});
      assert.deepEqual(data.items.map((i) => i.sku), ['LIST-IN', 'LIST-LOW', 'LIST-OUT']);
      assert.deepEqual(data.items.map((i) => i.availability), ['in_stock', 'low_stock', 'out_of_stock']);
      for (const item of data.items) assert.deepEqual(Object.keys(item).sort(), ['availability', 'category', 'name', 'sku', 'unit']);
      for (const secret of ['SECRET-NOTE', 'Shed', 'quantity', 'unit_cost', 'reorder', 'location', 'HIDDEN', 'ARCH', '500']) {
        assert.ok(!text.includes(secret), `public output leaked "${secret}"`);
      }
    }));

  it('filters by text, category and availability', () =>
    withClient(null, async (c) => {
      assert.deepEqual((await call(c, 'search_catalogue', { category: 'Fabric' })).data.items.map((i) => i.sku), ['LIST-OUT']);
      assert.deepEqual((await call(c, 'search_catalogue', { availability: 'low_stock' })).data.items.map((i) => i.sku), ['LIST-LOW']);
      assert.deepEqual((await call(c, 'search_catalogue', { query: 'in stock' })).data.items.map((i) => i.sku), ['LIST-IN']);
      assert.equal((await call(c, 'search_catalogue', { limit: 1 })).data.returned, 1);
    }));

  it('cannot be used to find hidden items through search text, location or wildcards', () =>
    withClient(null, async (c) => {
      for (const query of ['HIDDEN', 'Hidden item', 'Shed D', 'ARCH', 'Archived', '%', "'; DROP TABLE items; --"]) {
        assert.equal((await call(c, 'search_catalogue', { query })).data.items.length, 0, query);
      }
    }));

  it('answers the same for an unlisted SKU and a SKU that does not exist', () =>
    withClient(null, async (c) => {
      const hidden = await call(c, 'get_catalogue_item', { sku: 'HIDDEN' });
      const missing = await call(c, 'get_catalogue_item', { sku: 'NOPE' });
      const archived = await call(c, 'get_catalogue_item', { sku: 'ARCH' });
      assert.ok(hidden.isError && missing.isError && archived.isError);
      assert.equal(hidden.text.replace('HIDDEN', 'X'), missing.text.replace('NOPE', 'X'));
      assert.equal(archived.text.replace('ARCH', 'X'), missing.text.replace('NOPE', 'X'));
      assert.equal((await call(c, 'get_catalogue_item', { sku: 'list-in' })).data.item.sku, 'LIST-IN');
    }));

  it('refuses private tools and the private resource', () =>
    withClient(null, async (c) => {
      for (const name of ['search_inventory', 'get_inventory_item', 'check_availability', 'list_low_stock', 'inventory_summary']) {
        const res = await call(c, name, { sku: 'HIDDEN', lines: [{ sku: 'HIDDEN', quantity: 1 }], query: 'HIDDEN' });
        assert.ok(res.isError, name);
        assert.ok(!res.text.includes('500'), name);
      }
      await assert.rejects(() => c.readResource({ uri: 'cotton://inventory' }));
    }));

  it('serves the catalogue resource without private data', () =>
    withClient(null, async (c) => {
      const res = await c.readResource({ uri: 'cotton://catalogue' });
      const data = JSON.parse(res.contents[0].text);
      assert.equal(data.count, 3);
      assert.ok(!res.contents[0].text.includes('Shed'));
    }));
});

describe('private access (API key)', () => {
  it('adds the private tools and keeps the public ones', () =>
    withClient(plainKey.key, async (c) => {
      const tools = (await c.listTools()).tools.map((t) => t.name).sort();
      assert.deepEqual(tools, ['check_availability', 'get_catalogue_item', 'get_certificate_file', 'get_inventory_item', 'inventory_summary', 'list_certificates', 'list_low_stock', 'search_catalogue', 'search_inventory']);
      assert.deepEqual((await c.listResources()).resources.map((r) => r.uri).sort(), ['cotton://catalogue', 'cotton://inventory']);
    }));

  it('shows exact quantities, including unlisted items, but no costs without cost access', () =>
    withClient(plainKey.key, async (c) => {
      const { data, text } = await call(c, 'search_inventory', {});
      assert.deepEqual(data.items.map((i) => i.sku), ['HIDDEN', 'LIST-IN', 'LIST-LOW', 'LIST-OUT']);
      const hidden = data.items[0];
      assert.equal(hidden.quantity_on_hand, 500);
      assert.equal(hidden.location, 'Shed D');
      assert.equal(hidden.listed_in_public_catalogue, false);
      assert.ok(!text.includes('unit_cost') && !text.includes('stock_value'), 'costs leaked to a key without cost access');
      assert.ok(!text.includes('SECRET-NOTE') && !text.includes('HIDDEN-NOTE'), 'internal notes must never be exposed');
      const summary = await call(c, 'inventory_summary');
      assert.ok(!summary.text.includes('value'), 'summary leaked value');
      assert.equal((await call(c, 'get_inventory_item', { sku: 'HIDDEN' })).data.item.quantity_on_hand, 500);
    }));

  it('shows costs only to keys created with cost access', () =>
    withClient(costKey.key, async (c) => {
      const item = (await call(c, 'get_inventory_item', { sku: 'LIST-IN' })).data.item;
      assert.equal(item.unit_cost, 50);
      assert.equal(item.stock_value, 5000);
      const summary = (await call(c, 'inventory_summary')).data;
      assert.equal(summary.total_stock_value, 80100);
      assert.equal(summary.by_category.find((x) => x.category === 'Raw cotton').stock_value, 75000);
    }));

  it('filters inventory by status, location and archived flag', () =>
    withClient(plainKey.key, async (c) => {
      assert.deepEqual((await call(c, 'search_inventory', { status: 'out_of_stock' })).data.items.map((i) => i.sku), ['LIST-OUT']);
      assert.deepEqual((await call(c, 'search_inventory', { query: 'Shed D' })).data.items.map((i) => i.sku), ['HIDDEN']);
      assert.deepEqual((await call(c, 'search_inventory', { include_archived: true, query: 'Archived' })).data.items.map((i) => i.sku), ['ARCH']);
      assert.equal((await call(c, 'search_inventory', { query: '%' })).data.items.length, 0);
    }));

  it('checks order lines and reports shortfalls', () =>
    withClient(plainKey.key, async (c) => {
      const res = (await call(c, 'check_availability', {
        lines: [
          { sku: 'LIST-IN', quantity: 60 },
          { sku: 'LIST-LOW', quantity: 8 },
          { sku: 'NOPE', quantity: 1 },
          { sku: 'ARCH', quantity: 1 },
          { sku: 'hidden', quantity: 500 },
        ],
      })).data;
      assert.equal(res.all_available, false);
      const by = Object.fromEntries(res.lines.map((l) => [l.sku, l]));
      assert.deepEqual([by['LIST-IN'].available, by['LIST-IN'].status, by['LIST-IN'].shortfall], [true, 'ok', 0]);
      assert.deepEqual([by['LIST-LOW'].available, by['LIST-LOW'].status, by['LIST-LOW'].shortfall, by['LIST-LOW'].on_hand], [false, 'insufficient', 3, 5]);
      assert.equal(by.NOPE.status, 'not_found');
      assert.deepEqual([by.ARCH.available, by.ARCH.status], [false, 'archived']);
      assert.equal(by.HIDDEN.available, true); // exact match of 500 on hand, SKU matched case-insensitively
      const allGood = (await call(c, 'check_availability', { lines: [{ sku: 'LIST-IN', quantity: 100 }] })).data;
      assert.equal(allGood.all_available, true);
    }));

  it('rejects malformed availability requests', () =>
    withClient(plainKey.key, async (c) => {
      const bad = [
        { lines: [] },
        { lines: [{ sku: 'LIST-IN', quantity: 0 }] },
        { lines: [{ sku: 'LIST-IN', quantity: -5 }] },
        { lines: [{ sku: 'LIST-IN', quantity: 'lots' }] },
        { lines: [{ sku: 'LIST-IN', quantity: 1 }, { sku: 'list-in', quantity: 2 }] },
        { lines: Array.from({ length: 51 }, (_, i) => ({ sku: `S${i}`, quantity: 1 })) },
        {},
      ];
      for (const args of bad) assert.ok((await call(c, 'check_availability', args)).isError, JSON.stringify(args).slice(0, 60));
    }));

  it('lists low stock, most urgent first, without healthy or archived items', () =>
    withClient(plainKey.key, async (c) => {
      const { data } = await call(c, 'list_low_stock');
      assert.deepEqual(data.items.map((i) => i.sku), ['LIST-OUT', 'LIST-LOW']);
    }));

  it('summarises stock by status', () =>
    withClient(plainKey.key, async (c) => {
      const s = (await call(c, 'inventory_summary')).data;
      assert.deepEqual([s.active_items, s.in_stock, s.low_stock, s.out_of_stock], [4, 2, 1, 1]);
    }));

  it('serves the full inventory as a resource', () =>
    withClient(plainKey.key, async (c) => {
      const res = await c.readResource({ uri: 'cotton://inventory' });
      const data = JSON.parse(res.contents[0].text);
      assert.equal(data.count, 4);
      assert.ok(!res.contents[0].text.includes('unit_cost'));
    }));

  it('limits result sizes', () =>
    withClient(plainKey.key, async (c) => {
      assert.ok((await call(c, 'search_inventory', { limit: 500 })).isError);
      assert.ok((await call(c, 'search_inventory', { limit: 0 })).isError);
      assert.equal((await call(c, 'search_inventory', { limit: 2 })).data.items.length, 2);
    }));

  it('reflects stock changes immediately', async () => {
    const staff = await signedIn('sam');
    const id = (await staff.get('/api/items?q=LIST-LOW')).json.items[0].id;
    await staff.post(`/api/items/${id}/movements`, { type: 'receipt', quantity: 50 });
    await withClient(plainKey.key, async (c) => {
      assert.equal((await call(c, 'get_inventory_item', { sku: 'LIST-LOW' })).data.item.quantity_on_hand, 55);
    });
    await withClient(null, async (c) => {
      assert.equal((await call(c, 'get_catalogue_item', { sku: 'LIST-LOW' })).data.item.availability, 'in_stock');
    });
    await staff.post(`/api/items/${id}/movements`, { type: 'issue', quantity: 50 });
  });
});

describe('keys and HTTP safety', () => {
  const post = (headers) => rpc('tools/list', {}, { headers });

  it('rejects invalid, revoked and malformed credentials instead of falling back to public access', async () => {
    const cases = [
      { Authorization: `Bearer ${revokedKey.key}` },
      { Authorization: 'Bearer cmk_' + 'A'.repeat(43) },
      { Authorization: 'Bearer nonsense' },
      { Authorization: plainKey.key },
      { Authorization: `Basic ${plainKey.key}` },
      { Authorization: 'Bearer ' },
    ];
    for (const headers of cases) {
      const res = await post(headers);
      assert.equal(res.status, 401, JSON.stringify(headers).slice(0, 50));
      assert.match(res.headers.get('www-authenticate'), /Bearer/);
      assert.ok(!(await res.text()).includes('tools'));
    }
  });

  it('does not accept the key in the URL', async () => {
    const res = await fetch(`${base}/mcp?key=${plainKey.key}&api_key=${plainKey.key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const names = (await res.json()).result.tools.map((t) => t.name);
    assert.ok(!names.includes('search_inventory') && names.includes('search_catalogue')); // still public
  });

  it('stores only a hash of each key and never returns the key from the list', () => {
    const rows = app.db.prepare('SELECT key_prefix, key_hash FROM api_keys').all();
    for (const [name, { key }] of Object.entries({ plainKey, costKey, revokedKey })) {
      assert.ok(!rows.some((r) => r.key_hash === key || r.key_hash.includes(key.slice(4))), `${name} stored in plaintext`);
    }
    assert.ok(rows.every((r) => /^cmk_/.test(r.key_prefix) && r.key_prefix.length === 12));
    assert.ok(rows.every((r) => /^[0-9a-f]{64}$/.test(r.key_hash)));
  });

  it('refuses browser requests from other sites', async () => {
    const res = await post({ Origin: 'http://evil.example' });
    assert.equal(res.status, 403);
    const same = await post({ Origin: base });
    assert.equal(same.status, 200);
  });

  it('only accepts POST, JSON and sane bodies', async () => {
    for (const method of ['GET', 'DELETE', 'PUT']) {
      const res = await fetch(`${base}/mcp`, { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get('allow'), 'POST');
    }
    const text = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(text.status, 415);
    const broken = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
    assert.equal(broken.status, 400);
    assert.equal((await broken.json()).error.code, -32700);
    const huge = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pad: 'a'.repeat(100 * 1024) }) });
    assert.equal(huge.status, 413);
  });

  it('does not expose a private tool by name to an unauthenticated raw request', async () => {
    const res = await rpc('tools/call', { name: 'inventory_summary', arguments: {} });
    const body = await res.json();
    assert.ok(body.error || body.result?.isError);
    assert.ok(!JSON.stringify(body).includes('active_items'));
  });

  it('stops a key the moment an admin revokes it', async () => {
    const admin = await signedIn('boss');
    const made = await admin.post('/api/keys', { name: 'Temp app' });
    assert.equal(made.status, 201);
    const key = made.json.secret;
    assert.equal((await rpc('tools/list', {}, { headers: { Authorization: `Bearer ${key}` } })).status, 200);
    assert.equal((await admin.post(`/api/keys/${made.json.key.id}/revoke`)).status, 200);
    assert.equal((await rpc('tools/list', {}, { headers: { Authorization: `Bearer ${key}` } })).status, 401);
  });

  it('migrates a version 1 database without losing data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotton-mig-'));
    try {
      const file = path.join(dir, 'old.db');
      const old = new DatabaseSync(file);
      old.exec(MIGRATIONS[0]);
      old.exec('PRAGMA user_version = 1');
      old.prepare(`INSERT INTO items (sku, name, category, unit, quantity) VALUES ('OLD-1', 'Old item', 'Yarn', 'kg', 42)`).run();
      old.close();
      const db = openDb(file);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
      const item = db.prepare('SELECT quantity, public_listing FROM items WHERE sku = ?').get('OLD-1');
      assert.deepEqual({ ...item }, { quantity: 42, public_listing: 0 }); // existing items stay private
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM api_keys').get().n, 0);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('managing keys and listings from the staff system', () => {
  it('lets only admins manage keys, and shows the key once', async () => {
    const staff = await signedIn('sam');
    assert.equal((await staff.get('/api/keys')).status, 403);
    assert.equal((await staff.post('/api/keys', { name: 'x' })).status, 403);
    assert.equal((await new Session().get('/api/keys')).status, 401);

    const admin = await signedIn('boss');
    assert.equal((await admin.post('/api/keys', { name: '' })).status, 422);
    const made = await admin.post('/api/keys', { name: 'Sales finder', can_see_costs: true });
    assert.equal(made.status, 201);
    assert.match(made.json.secret, /^cmk_[A-Za-z0-9_-]{43}$/);
    assert.equal(made.json.key.can_see_costs, true);
    const list = await admin.get('/api/keys');
    assert.ok(!list.text.includes(made.json.secret), 'the full key must not appear in the list');
    assert.ok(list.json.keys.some((k) => k.name === 'Sales finder' && k.key_prefix === made.json.secret.slice(0, 12)));
    const actions = (await admin.get('/api/audit')).json.entries.map((e) => e.action);
    assert.ok(actions.includes('apikey.create'));
  });

  it('records when a key was last used', async () => {
    const admin = await signedIn('boss');
    const made = await admin.post('/api/keys', { name: 'Usage test' });
    assert.equal((await admin.get('/api/keys')).json.keys.find((k) => k.id === made.json.key.id).last_used_at, null);
    await rpc('tools/list', {}, { headers: { Authorization: `Bearer ${made.json.secret}` } });
    assert.ok((await admin.get('/api/keys')).json.keys.find((k) => k.id === made.json.key.id).last_used_at);
  });

  it('keeps public catalogue listing an admin decision', async () => {
    const staff = await signedIn('sam');
    const admin = await signedIn('boss');
    const base_ = { sku: 'LISTME', name: 'List me', category: 'Yarn', unit: 'kg' };

    assert.equal((await staff.post('/api/items', { ...base_, public_listing: true })).status, 403);
    const made = await staff.post('/api/items', base_);
    assert.equal(made.status, 201);
    assert.equal(made.json.item.public_listing, false); // private by default
    const id = made.json.item.id;

    assert.equal((await staff.put(`/api/items/${id}`, { ...base_, public_listing: true })).status, 403);
    assert.equal((await staff.put(`/api/items/${id}`, { ...base_, name: 'Renamed', public_listing: false })).status, 200);

    await withClient(null, async (c) => assert.equal((await call(c, 'search_catalogue', { query: 'Renamed' })).data.items.length, 0));
    assert.equal((await admin.put(`/api/items/${id}`, { ...base_, name: 'Renamed', public_listing: true })).status, 200);
    await withClient(null, async (c) => assert.equal((await call(c, 'search_catalogue', { query: 'Renamed' })).data.items.length, 1));

    // Staff can still edit a listed item as long as they do not change the listing itself.
    assert.equal((await staff.put(`/api/items/${id}`, { ...base_, name: 'Renamed again', public_listing: true })).status, 200);
    assert.equal((await staff.put(`/api/items/${id}`, { ...base_, name: 'Renamed again', public_listing: false })).status, 403);

    assert.equal((await admin.put(`/api/items/${id}`, { ...base_, name: 'Renamed again', public_listing: false })).status, 200);
    await withClient(null, async (c) => assert.equal((await call(c, 'search_catalogue', { query: 'Renamed' })).data.items.length, 0));
    assert.equal((await admin.put(`/api/items/${id}`, { ...base_, public_listing: 'yes' })).status, 422);

    const actions = (await admin.get('/api/audit')).json.entries.map((e) => e.action);
    assert.ok(actions.includes('item.list') && actions.includes('item.unlist'));
  });
});

describe('stdio server', () => {
  let dir;
  let file;
  let stdioKey;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotton-stdio-'));
    file = path.join(dir, 'stdio.db');
    const db = openDb(file);
    seed(db);
    stdioKey = createApiKey(db, { name: 'Local app', canSeeCosts: false });
    db.close();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const launch = (key) => {
    const env = { COTTON_DB: file };
    if (key) env.COTTON_MCP_KEY = key;
    const transport = new StdioClientTransport({ command: process.execPath, args: [...NODE_FLAGS, 'src/mcp-stdio.js'], cwd: SYSTEM_DIR, env, stderr: 'pipe' });
    const errors = [];
    transport.onerror = (e) => errors.push(e);
    return { transport, errors, client: new Client({ name: 'stdio-test', version: '1.0.0' }) };
  };

  it('serves the public catalogue when no key is set, with a clean protocol stream', async () => {
    const { client, transport, errors } = launch(null);
    await client.connect(transport);
    try {
      assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(), ['get_catalogue_item', 'get_certificate_file', 'list_certificates', 'search_catalogue']);
      assert.equal((await call(client, 'search_catalogue', {})).data.items.length, 3);
      assert.deepEqual(errors, []);
    } finally {
      await client.close();
    }
  });

  it('applies a scoped key over stdio too', async () => {
    const db = openDb(file);
    const id = db.prepare('SELECT id FROM items WHERE sku = ?').get('LIST-LOW').id;
    const narrow = createApiKey(db, { name: 'Local scoped', itemIds: [id] });
    db.close();
    const { client, transport, errors } = launch(narrow.key);
    await client.connect(transport);
    try {
      assert.deepEqual((await call(client, 'search_inventory', {})).data.items.map((i) => i.sku), ['LIST-LOW']);
      assert.ok((await call(client, 'get_inventory_item', { sku: 'HIDDEN' })).isError);
      assert.deepEqual(errors, []);
    } finally {
      await client.close();
    }
  });
  it('serves private tools with a valid key, and stops when the key is revoked', async () => {
    const { client, transport, errors } = launch(stdioKey.key);
    await client.connect(transport);
    try {
      assert.equal((await call(client, 'get_inventory_item', { sku: 'HIDDEN' })).data.item.quantity_on_hand, 500);
      const db = openDb(file);
      db.prepare(`UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(stdioKey.id);
      db.close();
      const after = await call(client, 'get_inventory_item', { sku: 'HIDDEN' });
      assert.ok(after.isError);
      assert.ok(!after.text.includes('500'));
      assert.deepEqual(errors, []);
    } finally {
      await client.close();
    }
  });

  it('refuses to start with an invalid key instead of silently going public', async () => {
    const child = spawn(process.execPath, [...NODE_FLAGS, 'src/mcp-stdio.js'], {
      cwd: SYSTEM_DIR,
      env: { ...process.env, COTTON_DB: file, COTTON_MCP_KEY: 'cmk_' + 'B'.repeat(43) },
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.stdout.on('data', (d) => (stdout += d));
    const code = await new Promise((resolve) => child.on('close', resolve));
    assert.equal(code, 1);
    assert.match(stderr, /not a valid, active API key/);
    assert.equal(stdout, '');
  });
});

describe('keys limited to selected items', () => {
  let scoped;
  const itemId = (sku) => app.db.prepare('SELECT id FROM items WHERE sku = ?').get(sku).id;
  const skusOf = (data) => data.items.map((i) => i.sku);

  before(() => {
    scoped = createApiKey(app.db, { name: 'Marketplace', itemIds: [itemId('HIDDEN'), itemId('LIST-LOW')] });
    const cert = app.db.prepare(
      `INSERT INTO certificates (title, issuer, visibility, mime_type, size_bytes, sha256, data) VALUES (?, 'Issuer', ?, 'application/pdf', 4, 'x', X'25504446')`,
    );
    cert.run('Public cert', 'public');
    cert.run('Private cert', 'private');
  });

  it('reads only its items in every inventory tool and the resource', () =>
    withClient(scoped.key, async (c) => {
      assert.deepEqual(skusOf((await call(c, 'search_inventory', {})).data), ['HIDDEN', 'LIST-LOW']);
      assert.deepEqual(skusOf((await call(c, 'search_inventory', { query: 'Shed' })).data), ['HIDDEN', 'LIST-LOW']);
      assert.deepEqual(skusOf((await call(c, 'list_low_stock')).data), ['LIST-LOW']);
      assert.equal((await call(c, 'inventory_summary')).data.active_items, 2);
      const resource = JSON.parse((await c.readResource({ uri: 'cotton://inventory' })).contents[0].text);
      assert.deepEqual(resource.items.map((i) => i.sku), ['HIDDEN', 'LIST-LOW']);
      assert.equal((await call(c, 'get_inventory_item', { sku: 'hidden' })).data.item.quantity_on_hand, 500);
    }));

  it('answers for an out-of-scope item exactly as for a missing one', () =>
    withClient(scoped.key, async (c) => {
      const outside = await call(c, 'get_inventory_item', { sku: 'LIST-IN' });
      const missing = await call(c, 'get_inventory_item', { sku: 'NOPE' });
      assert.ok(outside.isError && missing.isError);
      assert.equal(outside.text.replace('LIST-IN', 'X'), missing.text.replace('NOPE', 'X'));
      const lines = (await call(c, 'check_availability', { lines: [{ sku: 'LIST-IN', quantity: 1 }, { sku: 'HIDDEN', quantity: 1 }] })).data.lines;
      assert.deepEqual(lines.map((l) => l.status), ['not_found', 'ok']);
      assert.ok(!JSON.stringify(lines[0]).includes('100'), 'out-of-scope quantity leaked');
    }));

  it('still sees the public catalogue, and only public certificates', async () => {
    await withClient(scoped.key, async (c) => {
      assert.deepEqual(skusOf((await call(c, 'search_catalogue', {})).data), ['LIST-IN', 'LIST-LOW', 'LIST-OUT']);
      assert.deepEqual((await call(c, 'list_certificates')).data.certificates.map((x) => x.title), ['Public cert']);
    });
    await withClient(plainKey.key, async (c) => {
      assert.deepEqual((await call(c, 'list_certificates')).data.certificates.map((x) => x.title).sort(), ['Private cert', 'Public cert']);
    });
  });

  it('fails closed when a scoped key has no items', () => {
    const empty = createApiKey(app.db, { name: 'Empty', itemIds: [] });
    return withClient(empty.key, async (c) => {
      assert.equal((await call(c, 'search_inventory', {})).data.items.length, 0);
      assert.equal((await call(c, 'inventory_summary')).data.active_items, 0);
    });
  });

  it('lets an admin create and change a scoped key, with the change applied on the next request', async () => {
    const admin = await signedIn('boss');
    const staff = await signedIn('sam');
    assert.equal((await staff.post('/api/keys', { name: 'x', item_scope: 'selected', skus: 'LIST-IN' })).status, 403);
    for (const skus of ['', '  , ', 'LIST-IN, NOPE', 'ARCH', 42]) {
      const res = await admin.post('/api/keys', { name: 'Bad scope', item_scope: 'selected', skus });
      assert.equal(res.status, 422, String(skus));
      assert.ok(res.json.fields.skus, String(skus));
    }
    assert.equal((await admin.post('/api/keys', { name: 'Bad scope', item_scope: 'some' })).status, 422);

    const made = await admin.post('/api/keys', { name: 'Samanvaya', item_scope: 'selected', skus: 'list-in,\nLIST-IN  LIST-OUT' });
    assert.equal(made.status, 201, made.text);
    assert.equal(made.json.key.item_scope, 'selected');
    assert.deepEqual(made.json.key.item_skus, ['LIST-IN', 'LIST-OUT']);
    const key = made.json.secret;
    await withClient(key, async (c) => assert.deepEqual(skusOf((await call(c, 'search_inventory', {})).data), ['LIST-IN', 'LIST-OUT']));

    const changed = await admin.put(`/api/keys/${made.json.key.id}/items`, { skus: 'HIDDEN' });
    assert.equal(changed.status, 200, changed.text);
    assert.deepEqual(changed.json.key.item_skus, ['HIDDEN']);
    await withClient(key, async (c) => assert.deepEqual(skusOf((await call(c, 'search_inventory', {})).data), ['HIDDEN']));
    assert.equal((await staff.put(`/api/keys/${made.json.key.id}/items`, { skus: 'LIST-IN' })).status, 403);
    assert.equal((await admin.put(`/api/keys/${made.json.key.id}/items`, { skus: '' })).status, 422);

    const all = await admin.post('/api/keys', { name: 'Everything' });
    assert.equal(all.json.key.item_scope, 'all');
    assert.equal(all.json.key.item_skus, null);
    assert.equal((await admin.put(`/api/keys/${all.json.key.id}/items`, { skus: 'HIDDEN' })).status, 409);
    await admin.post(`/api/keys/${made.json.key.id}/revoke`);
    assert.equal((await admin.put(`/api/keys/${made.json.key.id}/items`, { skus: 'HIDDEN' })).status, 409);

    const listed = (await admin.get('/api/keys')).json.keys.find((k) => k.id === made.json.key.id);
    assert.deepEqual([listed.item_scope, listed.item_skus], ['selected', ['HIDDEN']]);
    const actions = (await admin.get('/api/audit')).json.entries.map((e) => e.action);
    assert.ok(actions.includes('apikey.scope'));
  });

  it('keeps keys from a version 3 database reading every item', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotton-mig4-'));
    try {
      const file = path.join(dir, 'v3.db');
      const old = new DatabaseSync(file);
      for (const sql of MIGRATIONS.slice(0, 3)) old.exec(sql);
      old.exec('PRAGMA user_version = 3');
      old.prepare(`INSERT INTO api_keys (name, key_prefix, key_hash) VALUES ('Old', 'cmk_xxxxxxxx', 'h')`).run();
      old.close();
      const db = openDb(file);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
      assert.equal(db.prepare('SELECT item_scope FROM api_keys').get().item_scope, 0);
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('abuse protection', () => {
  it('slows down repeated invalid keys, and runs last because it blocks this address', async () => {
    let last = 0;
    for (let i = 0; i < 12; i += 1) {
      const res = await rpc('tools/list', {}, { headers: { Authorization: `Bearer cmk_${String(i).padStart(43, 'x')}` } });
      last = res.status;
    }
    assert.equal(last, 429);
    // Even a valid key is paused from the same address, so guessing can not be sped up by interleaving.
    assert.equal((await rpc('tools/list', {}, { headers: { Authorization: `Bearer ${plainKey.key}` } })).status, 429);
    // Public access is unaffected.
    assert.equal((await rpc('tools/list', {})).status, 200);
  });
});
