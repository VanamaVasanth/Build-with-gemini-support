import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), crypto.randomBytes(3000), Buffer.from('\n%%EOF')]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), crypto.randomBytes(800)]);
const JPG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(800)]);
const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isoDay = (offsetDays) => new Date(Date.now() + offsetDays * 86400000).toISOString().slice(0, 10);

let app;
let base;
let key;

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
    const bytes = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(bytes.toString('utf8'));
    } catch {
      /* binary or not JSON */
    }
    return { status: res.status, json, bytes, text: bytes.toString('utf8'), headers: res.headers };
  }
  get = (p) => this.request('GET', p);
  post = (p, b) => this.request('POST', p, b);
  put = (p, b) => this.request('PUT', p, b);
  delete = (p) => this.request('DELETE', p);
}

async function signedIn(username) {
  const s = new Session();
  const res = await s.post('/api/login', { username, password: PASSWORD });
  assert.equal(res.status, 200, res.text);
  return s;
}

const upload = (session, over = {}) =>
  session.post('/api/certificates', {
    title: 'Test certificate',
    issuer: 'Test Certification Body',
    certificate_number: 'TC-001',
    valid_until: '',
    visibility: 'private',
    file_base64: PDF.toString('base64'),
    ...over,
  });

async function connect(withKey) {
  const opts = withKey ? { requestInit: { headers: { Authorization: `Bearer ${withKey}` } } } : {};
  const client = new Client({ name: 'cert-test', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), opts));
  return client;
}

async function withClient(withKey, fn) {
  const client = await connect(withKey);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

const tool = async (client, name, args = {}) => {
  const res = await client.callTool({ name, arguments: args });
  return { ...res, data: res.structuredContent, text: res.content?.[0]?.text ?? '' };
};

const embeddedBytes = (res) => {
  const block = res.content.find((c) => c.type === 'resource');
  return { bytes: Buffer.from(block.resource.blob, 'base64'), mime: block.resource.mimeType, uri: block.resource.uri };
};

before(async () => {
  app = createApp(loadConfig({ dbPath: ':memory:' }));
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${app.server.address().port}`;
  const hash = await hashPassword(PASSWORD);
  for (const [username, role] of [['boss', 'admin'], ['sam', 'staff'], ['vera', 'viewer']]) {
    app.db.prepare('INSERT INTO users (username, display_name, password_hash, role) VALUES (?, ?, ?, ?)').run(username, username, hash, role);
  }
  key = createApiKey(app.db, { name: 'Sales app' });
});

after(() => app.close());

describe('uploading in the staff system', () => {
  it('lets staff upload, defaults to private, and never echoes the document back', async () => {
    const staff = await signedIn('sam');
    const res = await upload(staff, { title: 'Staff upload' });
    assert.equal(res.status, 201, res.text);
    const c = res.json.certificate;
    assert.equal(c.visibility, 'private');
    assert.equal(c.file_type, 'application/pdf');
    assert.equal(c.size_bytes, PDF.length);
    assert.equal(c.sha256, sha(PDF));
    assert.equal(c.expired, false);
    assert.ok(!res.text.includes(PDF.toString('base64').slice(0, 100)), 'response contained the document');
    const list = await staff.get('/api/certificates');
    assert.ok(!list.text.includes(PDF.toString('base64').slice(0, 100)), 'list contained the document');
    assert.ok(!('data' in list.json.certificates[0]));
  });

  it('accepts PDF, PNG and JPEG and identifies them by content', async () => {
    const admin = await signedIn('boss');
    for (const [buf, mime] of [[PDF, 'application/pdf'], [PNG, 'image/png'], [JPG, 'image/jpeg']]) {
      const res = await upload(admin, { title: `Type ${mime}`, file_base64: buf.toString('base64') });
      assert.equal(res.status, 201, res.text);
      assert.equal(res.json.certificate.file_type, mime);
    }
  });

  it('rejects anything that is not really a PDF, PNG or JPEG', async () => {
    const staff = await signedIn('sam');
    const fakes = {
      'plain text named like a pdf': Buffer.from('hello, I am not a pdf'),
      html: Buffer.from('<html><script>alert(1)</script></html>'),
      svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
      'windows program': Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(200)]),
      'zip archive': Buffer.concat([Buffer.from('PK\x03\x04'), crypto.randomBytes(200)]),
      'pdf header too short': Buffer.from('%PDF'),
    };
    for (const [name, buf] of Object.entries(fakes)) {
      const res = await upload(staff, { file_base64: buf.toString('base64') });
      assert.equal(res.status, 422, name);
      assert.match(res.json.fields.file_base64, /Only PDF, PNG and JPEG/, name);
    }
  });

  it('rejects missing, empty, malformed and oversized files', async () => {
    const staff = await signedIn('sam');
    for (const file_base64 of [undefined, '', 'not base64 !!!', '%%%%', 12345, null, ['abc']]) {
      assert.equal((await upload(staff, { file_base64 })).status, 422, String(file_base64));
    }
    const justOver = Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(5 * 1024 * 1024)]);
    const over = await upload(staff, { file_base64: justOver.toString('base64') });
    assert.equal(over.status, 422);
    assert.match(over.json.fields.file_base64, /larger than 5 MB/);
    const huge = await staff.post('/api/certificates', { title: 't', issuer: 'i', file_base64: 'A'.repeat(9 * 1024 * 1024) });
    assert.equal(huge.status, 413);
  });

  it('accepts a file just under the limit', async () => {
    const staff = await signedIn('sam');
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(5 * 1024 * 1024 - 100)]);
    const res = await upload(staff, { title: 'Big one', file_base64: big.toString('base64') });
    assert.equal(res.status, 201, res.text.slice(0, 200));
    assert.equal(res.json.certificate.size_bytes, big.length);
  });

  it('reports every problem at once', async () => {
    const staff = await signedIn('sam');
    const res = await upload(staff, { title: '', issuer: '', valid_until: 'soon', file_base64: Buffer.from('nope').toString('base64') });
    assert.equal(res.status, 422);
    for (const f of ['title', 'issuer', 'valid_until', 'file_base64']) assert.ok(res.json.fields[f], f);
  });

  it('checks the valid-until date', async () => {
    const staff = await signedIn('sam');
    for (const valid_until of ['2026-13-45', '2026-02-30', 'tomorrow', '31/12/2030', '2030-1-5', 20300101, '2030-01-01T00:00:00Z']) {
      assert.equal((await upload(staff, { valid_until })).status, 422, String(valid_until));
    }
    assert.equal((await upload(staff, { title: 'Dated', valid_until: '2099-12-31' })).json.certificate.valid_until, '2099-12-31');
    assert.equal((await upload(staff, { title: 'Undated', valid_until: '' })).json.certificate.valid_until, null);
    assert.equal((await upload(staff, { title: 'Lapsed', valid_until: '2020-01-01' })).json.certificate.expired, true);
  });

  it('keeps the other limits small', async () => {
    const staff = await signedIn('sam');
    const res = await staff.post('/api/items', { sku: 'X', name: 'y'.repeat(400 * 1024) });
    assert.equal(res.status, 413); // the larger limit applies to the certificate upload route only
  });

  it('limits who can upload', async () => {
    assert.equal((await upload(await signedIn('vera'))).status, 403);
    assert.equal((await upload(new Session())).status, 401);
  });
});

describe('downloading in the staff system', () => {
  let id;
  before(async () => {
    const res = await upload(await signedIn('sam'), { title: 'Organic Cotton / "Standard"; ../etc/passwd', file_base64: PDF.toString('base64') });
    id = res.json.certificate.id;
  });

  it('returns exactly the uploaded bytes as a download with a safe name', async () => {
    for (const who of ['sam', 'vera', 'boss']) {
      const res = await (await signedIn(who)).get(`/api/certificates/${id}/file`);
      assert.equal(res.status, 200, who);
      assert.ok(res.bytes.equals(PDF), `${who} got different bytes`);
      assert.equal(res.headers.get('content-type'), 'application/pdf');
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      const disposition = res.headers.get('content-disposition');
      assert.match(disposition, /^attachment; filename="[a-z0-9-]+\.pdf"$/);
      assert.ok(!disposition.includes('..') && !disposition.includes('/'));
    }
  });

  it('needs a sign-in and treats bad ids as not found', async () => {
    assert.equal((await new Session().get(`/api/certificates/${id}/file`)).status, 401);
    const staff = await signedIn('sam');
    for (const bad of ['99999', 'abc', '1;2', '-1']) assert.equal((await staff.get(`/api/certificates/${bad}/file`)).status, 404, bad);
  });
});

describe('who may publish, edit and delete', () => {
  it('keeps publishing an admin decision, like the cookbook', async () => {
    const staff = await signedIn('sam');
    const admin = await signedIn('boss');
    assert.equal((await upload(staff, { title: 'Sneaky', visibility: 'public' })).status, 403);

    const made = await upload(staff, { title: 'Mine', issuer: 'Body' });
    const id = made.json.certificate.id;
    const meta = { title: 'Mine', issuer: 'Body', certificate_number: '', valid_until: '' };
    assert.equal((await staff.put(`/api/certificates/${id}`, { ...meta, title: 'Mine renamed' })).status, 200);
    assert.equal((await staff.put(`/api/certificates/${id}`, { ...meta, visibility: 'public' })).status, 403);

    assert.equal((await admin.put(`/api/certificates/${id}`, { ...meta, visibility: 'public' })).status, 200);
    assert.equal((await staff.put(`/api/certificates/${id}`, { ...meta, title: 'Defaced', visibility: 'public' })).status, 403);
    assert.equal((await staff.put(`/api/certificates/${id}`, { ...meta, title: 'Defaced', visibility: 'private' })).status, 403);
    assert.equal((await admin.put(`/api/certificates/${id}`, { ...meta, visibility: 'private' })).status, 200);

    assert.equal((await staff.delete(`/api/certificates/${id}`)).status, 403);
    assert.equal((await admin.delete(`/api/certificates/${id}`)).status, 200);
    assert.equal((await admin.get(`/api/certificates/${id}/file`)).status, 404);
    assert.equal((await admin.delete(`/api/certificates/${id}`)).status, 404);

    const actions = (await admin.get('/api/audit')).json.entries.map((e) => e.action);
    for (const a of ['certificate.create', 'certificate.update', 'certificate.publish', 'certificate.unpublish', 'certificate.delete']) {
      assert.ok(actions.includes(a), a);
    }
  });

  it('does not let an edit change the document', async () => {
    const admin = await signedIn('boss');
    const made = await upload(admin, { title: 'Fixed file' });
    const id = made.json.certificate.id;
    const res = await admin.put(`/api/certificates/${id}`, { title: 'Fixed file', issuer: 'X', file_base64: PNG.toString('base64'), sha256: 'abc', size_bytes: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.json.certificate.sha256, sha(PDF));
    assert.ok((await admin.get(`/api/certificates/${id}/file`)).bytes.equals(PDF));
  });
});

describe('requested by other applications (MCP)', () => {
  const ids = {};
  const yesterday = isoDay(-1);

  before(async () => {
    app.db.exec('DELETE FROM certificates');
    const admin = await signedIn('boss');
    const make = async (name, over, buf) => {
      const res = await upload(admin, { title: name, issuer: `${name} issuer`, certificate_number: `N-${name}`, file_base64: buf.toString('base64'), ...over });
      assert.equal(res.status, 201, res.text);
      ids[name] = res.json.certificate.id;
    };
    await make('Alpha public pdf', { visibility: 'public' }, PDF);
    await make('Bravo public expired png', { visibility: 'public', valid_until: '2020-01-01' }, PNG);
    await make('Charlie private jpeg', { visibility: 'private' }, JPG);
    await make('Delta public future', { visibility: 'public', valid_until: '2099-12-31' }, PDF);
  });

  it('gives public callers only public, unexpired certificates, with no internal fields', () =>
    withClient(null, async (c) => {
      const res = await tool(c, 'list_certificates');
      assert.equal(res.isError, undefined);
      assert.deepEqual(res.data.certificates.map((x) => x.title), ['Alpha public pdf', 'Delta public future']);
      for (const cert of res.data.certificates) {
        assert.deepEqual(Object.keys(cert).sort(), ['certificate_number', 'expired', 'file_type', 'id', 'issuer', 'resource_uri', 'sha256', 'size_bytes', 'title', 'valid_until']);
        assert.equal(cert.expired, false);
      }
      for (const hidden of ['Bravo', 'Charlie', 'private', 'visibility', 'data', 'created_by', 'updated_by']) {
        assert.ok(!res.text.includes(hidden), `public list leaked "${hidden}"`);
      }
    }));

  it('delivers the exact document, with a matching checksum', () =>
    withClient(null, async (c) => {
      const res = await tool(c, 'get_certificate_file', { id: ids['Alpha public pdf'] });
      assert.ok(!res.isError);
      const { bytes, mime, uri } = embeddedBytes(res);
      assert.ok(bytes.equals(PDF));
      assert.equal(mime, 'application/pdf');
      assert.equal(uri, `cotton://certificates/${ids['Alpha public pdf']}`);
      assert.equal(res.data.sha256, sha(bytes));
      assert.ok(!JSON.stringify(res.data).includes(PDF.toString('base64').slice(0, 60)), 'structured content should hold details only');
    }));

  it('answers identically for private, expired and missing certificates', () =>
    withClient(null, async (c) => {
      const messages = [];
      for (const id of [ids['Charlie private jpeg'], ids['Bravo public expired png'], 99999]) {
        const res = await tool(c, 'get_certificate_file', { id });
        assert.equal(res.isError, true);
        assert.ok(!res.content.some((b) => b.type === 'resource'));
        messages.push(res.text.replace(String(id), 'ID'));
      }
      assert.equal(new Set(messages).size, 1, messages.join(' | '));
    }));

  it('serves public documents as resources and refuses the rest', () =>
    withClient(null, async (c) => {
      const listed = (await c.listResources()).resources.filter((r) => r.uri.startsWith('cotton://certificates/'));
      assert.deepEqual(listed.map((r) => r.name), ['Alpha public pdf', 'Delta public future']);
      const read = await c.readResource({ uri: `cotton://certificates/${ids['Alpha public pdf']}` });
      assert.ok(Buffer.from(read.contents[0].blob, 'base64').equals(PDF));
      assert.equal(read.contents[0].mimeType, 'application/pdf');
      for (const id of [ids['Charlie private jpeg'], ids['Bravo public expired png'], '99999', 'abc', '1%20OR%201', '1;DROP', '-1']) {
        await assert.rejects(() => c.readResource({ uri: `cotton://certificates/${id}` }), String(id));
      }
    }));

  it('gives key holders every certificate, marking the expired one', () =>
    withClient(key.key, async (c) => {
      const res = await tool(c, 'list_certificates');
      const by = Object.fromEntries(res.data.certificates.map((x) => [x.title, x]));
      assert.equal(res.data.count, 4);
      assert.equal(by['Bravo public expired png'].expired, true);
      assert.equal(by['Alpha public pdf'].expired, false);
      assert.equal(by['Charlie private jpeg'].visibility, 'private');
      assert.equal(by['Alpha public pdf'].visibility, 'public');
      const jpg = embeddedBytes(await tool(c, 'get_certificate_file', { id: ids['Charlie private jpeg'] }));
      assert.ok(jpg.bytes.equals(JPG));
      assert.equal(jpg.mime, 'image/jpeg');
      const png = await c.readResource({ uri: `cotton://certificates/${ids['Bravo public expired png']}` });
      assert.ok(Buffer.from(png.contents[0].blob, 'base64').equals(PNG));
      assert.equal((await c.listResources()).resources.filter((r) => r.uri.startsWith('cotton://certificates/')).length, 4);
    }));

  it('carries a document close to the size limit intact', async () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), crypto.randomBytes(4.9 * 1024 * 1024)]);
    const admin = await signedIn('boss');
    const made = await upload(admin, { title: 'Large public', visibility: 'public', file_base64: big.toString('base64') });
    assert.equal(made.status, 201);
    await withClient(null, async (c) => {
      const viaTool = embeddedBytes(await tool(c, 'get_certificate_file', { id: made.json.certificate.id }));
      assert.ok(viaTool.bytes.equals(big));
      const viaResource = await c.readResource({ uri: `cotton://certificates/${made.json.certificate.id}` });
      assert.ok(Buffer.from(viaResource.contents[0].blob, 'base64').equals(big));
    });
    await admin.delete(`/api/certificates/${made.json.certificate.id}`);
  });

  it('stops serving a certificate the moment it expires, is unpublished or is deleted', async () => {
    const admin = await signedIn('boss');
    const id = ids['Alpha public pdf'];
    const publicTitles = () => withClient(null, async (c) => (await tool(c, 'list_certificates')).data.certificates.map((x) => x.title));
    const meta = { title: 'Alpha public pdf', issuer: 'Alpha public pdf issuer', certificate_number: 'N-Alpha public pdf', visibility: 'public' };

    assert.ok((await publicTitles()).includes('Alpha public pdf'));
    // Valid through the whole of its last day, hidden from the next day.
    app.db.prepare('UPDATE certificates SET valid_until = ? WHERE id = ?').run(isoDay(0), id);
    assert.ok((await publicTitles()).includes('Alpha public pdf'), 'must still be served on its last valid day');
    app.db.prepare('UPDATE certificates SET valid_until = ? WHERE id = ?').run(yesterday, id);
    assert.ok(!(await publicTitles()).includes('Alpha public pdf'), 'must be hidden once expired');
    await withClient(null, async (c) => assert.equal((await tool(c, 'get_certificate_file', { id })).isError, true));
    await withClient(key.key, async (c) => assert.equal((await tool(c, 'list_certificates')).data.certificates.find((x) => x.id === id).expired, true));

    await admin.put(`/api/certificates/${id}`, { ...meta, valid_until: '' });
    assert.ok((await publicTitles()).includes('Alpha public pdf'), 'renewing the date brings it back');
    await admin.put(`/api/certificates/${id}`, { ...meta, valid_until: '', visibility: 'private' });
    assert.ok(!(await publicTitles()).includes('Alpha public pdf'));
    await admin.put(`/api/certificates/${id}`, { ...meta, valid_until: '', visibility: 'public' });
    assert.ok((await publicTitles()).includes('Alpha public pdf'));
    await admin.delete(`/api/certificates/${id}`);
    assert.ok(!(await publicTitles()).includes('Alpha public pdf'));
    await withClient(key.key, async (c) => assert.equal((await tool(c, 'get_certificate_file', { id })).isError, true));
  });

  it('refuses a revoked key instead of falling back to public', async () => {
    const dead = createApiKey(app.db, { name: 'Dead' });
    app.db.prepare(`UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(dead.id);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${dead.key}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_certificates', arguments: {} } }),
    });
    assert.equal(res.status, 401);
  });
});

describe('database upgrade', () => {
  it('upgrades a version 2 database to include certificates and keeps existing data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotton-mig3-'));
    try {
      const file = path.join(dir, 'v2.db');
      const old = new DatabaseSync(file);
      old.exec(MIGRATIONS[0]);
      old.exec(MIGRATIONS[1]);
      old.exec('PRAGMA user_version = 2');
      old.prepare(`INSERT INTO items (sku, name, category, unit, quantity, public_listing) VALUES ('V2', 'Version two item', 'Yarn', 'kg', 9, 1)`).run();
      old.close();
      const db = openDb(file);
      assert.equal(db.prepare('PRAGMA user_version').get().user_version, MIGRATIONS.length);
      assert.deepEqual({ ...db.prepare("SELECT quantity, public_listing FROM items WHERE sku = 'V2'").get() }, { quantity: 9, public_listing: 1 });
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM certificates').get().n, 0);
      assert.throws(() => db.prepare(`INSERT INTO certificates (title, issuer, mime_type, size_bytes, sha256, data, valid_until) VALUES ('t','i','application/pdf',1,'x',x'00','not-a-date')`).run());
      assert.throws(() => db.prepare(`INSERT INTO certificates (title, issuer, mime_type, size_bytes, sha256, data) VALUES ('t','i','text/html',1,'x',x'00')`).run());
      db.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('over stdio', () => {
  let dir;
  let file;
  let stdioKey;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotton-cert-stdio-'));
    file = path.join(dir, 'stdio.db');
    const db = openDb(file);
    const add = (title, visibility, buf) =>
      db
        .prepare(`INSERT INTO certificates (title, issuer, mime_type, size_bytes, sha256, data, visibility) VALUES (?, 'Issuer', 'application/pdf', ?, ?, ?, ?)`)
        .run(title, buf.length, sha(buf), buf, visibility);
    add('Stdio public', 'public', PDF);
    add('Stdio private', 'private', PDF);
    stdioKey = createApiKey(db, { name: 'Local app' });
    db.close();
  });

  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const launch = (withKey) => {
    const env = { COTTON_DB: file };
    if (withKey) env.COTTON_MCP_KEY = withKey;
    return new StdioClientTransport({ command: process.execPath, args: ['--disable-warning=ExperimentalWarning', 'src/mcp-stdio.js'], cwd: SYSTEM_DIR, env, stderr: 'pipe' });
  };

  it('serves public certificates without a key', async () => {
    const client = new Client({ name: 'stdio-cert', version: '1.0.0' });
    await client.connect(launch(null));
    try {
      const res = await tool(client, 'list_certificates');
      assert.deepEqual(res.data.certificates.map((x) => x.title), ['Stdio public']);
      const file1 = embeddedBytes(await tool(client, 'get_certificate_file', { id: res.data.certificates[0].id }));
      assert.ok(file1.bytes.equals(PDF));
    } finally {
      await client.close();
    }
  });

  it('serves private certificates with a key, and stops when the key is revoked', async () => {
    const client = new Client({ name: 'stdio-cert', version: '1.0.0' });
    await client.connect(launch(stdioKey.key));
    try {
      assert.equal((await tool(client, 'list_certificates')).data.count, 2);
      const db = openDb(file);
      db.prepare(`UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(stdioKey.id);
      db.close();
      const after = await tool(client, 'list_certificates');
      assert.equal(after.isError, true);
      assert.ok(!after.text.includes('Stdio private'));
      const doc = await tool(client, 'get_certificate_file', { id: 2 });
      assert.equal(doc.isError, true);
      assert.ok(!doc.content.some((b) => b.type === 'resource'));
    } finally {
      await client.close();
    }
  });
});
