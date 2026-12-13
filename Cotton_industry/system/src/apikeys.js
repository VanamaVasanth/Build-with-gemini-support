import crypto from 'node:crypto';
import { audit } from './db.js';
import { HttpError, idParam } from './http.js';
import { Check } from './validate.js';

const KEY_PREFIX = 'cmk_';
// "cmk_" + 43 base64url characters (256 bits of randomness)
const KEY_FORMAT = /^cmk_[A-Za-z0-9_-]{43}$/;

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

/** Create a key. The returned `key` is the only time the full value exists outside the client's hands. */
export function createApiKey(db, { name, canSeeCosts = false, userId = null }) {
  const key = `${KEY_PREFIX}${crypto.randomBytes(32).toString('base64url')}`;
  const info = db
    .prepare('INSERT INTO api_keys (name, key_prefix, key_hash, can_see_costs, created_by) VALUES (?, ?, ?, ?, ?)')
    .run(name, key.slice(0, 12), sha256(key), canSeeCosts ? 1 : 0, userId);
  return { id: Number(info.lastInsertRowid), key };
}

/**
 * Check a presented key. Returns { id, name, canSeeCosts } or null.
 * Keys are 256-bit random values, so a plain hash lookup is appropriate (no slow hash needed).
 */
export function verifyApiKey(db, token) {
  if (typeof token !== 'string' || !KEY_FORMAT.test(token)) return null;
  const row = db.prepare('SELECT id, name, can_see_costs FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL').get(sha256(token));
  if (!row) return null;
  // Record use, at most once a minute, so reads do not turn into a write every time.
  db.prepare(
    `UPDATE api_keys SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ','now')
      WHERE id = ? AND (last_used_at IS NULL OR last_used_at < strftime('%Y-%m-%dT%H:%M:%SZ','now','-60 seconds'))`,
  ).run(row.id);
  return { id: row.id, name: row.name, canSeeCosts: row.can_see_costs === 1 };
}

const listRow = (r) => ({
  id: r.id,
  name: r.name,
  key_prefix: r.key_prefix,
  can_see_costs: r.can_see_costs === 1,
  created_at: r.created_at,
  created_by: r.created_by_name ?? null,
  last_used_at: r.last_used_at,
  revoked_at: r.revoked_at,
});

export function registerApiKeyRoutes(router, { db }) {
  router.add('GET', '/api/keys', { min: 'admin' }, (ctx) => {
    const rows = db
      .prepare(
        `SELECT k.*, u.display_name AS created_by_name
           FROM api_keys k LEFT JOIN users u ON u.id = k.created_by
          ORDER BY k.id DESC`,
      )
      .all();
    ctx.json({ keys: rows.map(listRow) });
  });

  router.add('POST', '/api/keys', { min: 'admin' }, (ctx) => {
    const v = new Check(ctx.body).text('name', 'Name', { required: true, max: 60 }).bool('can_see_costs', 'Cost access').done();
    const { id, key } = createApiKey(db, { name: v.name, canSeeCosts: v.can_see_costs, userId: ctx.user.id });
    audit(db, ctx.user, 'apikey.create', `#${id} ${v.name}${v.can_see_costs ? ' (can see costs)' : ''}`);
    const row = db.prepare('SELECT k.*, u.display_name AS created_by_name FROM api_keys k LEFT JOIN users u ON u.id = k.created_by WHERE k.id = ?').get(id);
    ctx.json({ key: listRow(row), secret: key }, 201);
  });

  router.add('POST', '/api/keys/:id/revoke', { min: 'admin' }, (ctx) => {
    const id = idParam(ctx.params.id);
    const row = db.prepare('SELECT id, name, revoked_at FROM api_keys WHERE id = ?').get(id);
    if (!row) throw new HttpError(404, 'Key not found.');
    if (!row.revoked_at) {
      db.prepare(`UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ','now') WHERE id = ?`).run(id);
      audit(db, ctx.user, 'apikey.revoke', `#${id} ${row.name}`);
    }
    ctx.json({ ok: true });
  });
}
